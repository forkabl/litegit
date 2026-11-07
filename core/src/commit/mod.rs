//! Builds a commit from file changes on top of an existing tree, driven by a
//! host that answers requests for existing tree objects. Produces a version 2
//! pack of the new blobs, trees, and commit for the regular ingest path.
mod error;
mod pack;
mod path;
mod tree;
mod wasm;

use error::ErrorCode as C;
pub use error::{Error, ErrorCode, Result};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, VecDeque};
use tree::Entry;

type Oid = [u8; 20];
const MODE_FILE: &[u8] = b"100644";
const MODE_EXECUTABLE: &[u8] = b"100755";
const MODE_TREE: &[u8] = b"40000";
const MAX_TIME: i64 = 253_402_300_799; // 9999-12-31T23:59:59Z

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct Limits {
    pub max_file_bytes: usize,
    pub max_total_bytes: usize,
    pub max_changes: usize,
    pub max_tree_bytes: usize,
    /// Sum of all provided tree objects, which are retained until `finish`.
    pub max_total_tree_bytes: usize,
    pub max_tree_requests: usize,
    pub max_path_depth: usize,
    pub max_message_bytes: usize,
}
impl Default for Limits {
    fn default() -> Self {
        Self {
            max_file_bytes: 8 << 20,
            max_total_bytes: 32 << 20,
            max_changes: 1024,
            max_tree_bytes: 8 << 20,
            max_total_tree_bytes: 32 << 20,
            max_tree_requests: 4096,
            max_path_depth: 256,
            max_message_bytes: 1 << 20,
        }
    }
}
impl Limits {
    fn validate(&self) -> Result<()> {
        let ok = self.max_file_bytes > 0
            && self.max_file_bytes <= self.max_total_bytes
            && self.max_total_bytes <= 64 << 20
            && (1..=100_000).contains(&self.max_changes)
            && (1..=16 << 20).contains(&self.max_tree_bytes)
            && self.max_tree_bytes <= self.max_total_tree_bytes
            && self.max_total_tree_bytes <= 64 << 20
            && (1..=100_000).contains(&self.max_tree_requests)
            && (1..=2048).contains(&self.max_path_depth)
            && (1..=8 << 20).contains(&self.max_message_bytes);
        if ok {
            Ok(())
        } else {
            Err(Error::new(C::InvalidLimits, "limits are out of range"))
        }
    }
}

/// Author or committer identity. `time` is seconds since the Unix epoch and
/// `tz` the offset as `+HHMM` or `-HHMM`.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Person {
    pub name: String,
    pub email: String,
    pub time: i64,
    pub tz: String,
}
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Metadata {
    /// Parent commit, or none for a root commit.
    pub parent: Option<String>,
    /// The parent's root tree; required with a parent, absent without one.
    pub parent_tree: Option<String>,
    pub author: Person,
    /// Defaults to the author.
    pub committer: Option<Person>,
    /// A trailing newline is added if missing.
    pub message: String,
}

#[derive(Debug, Serialize)]
pub struct Summary {
    pub commit: String,
    pub tree: String,
    pub objects: u32,
    pub blobs: u32,
    pub trees: u32,
    pub pack_bytes: usize,
    pub tree_requests: usize,
}
pub struct Output {
    pub commit: String,
    pub tree: String,
    pub pack: Vec<u8>,
    pub summary: Summary,
}

enum Op {
    Put { oid: Oid, executable: bool },
    Delete,
}
enum Base {
    Unknown,
    Empty,
    Tree(Oid),
}
struct Node {
    children: BTreeMap<Vec<u8>, usize>,
    op: Option<Op>,
    base: Base,
    entries: Vec<Entry>,
}
impl Node {
    fn new() -> Self {
        Self {
            children: BTreeMap::new(),
            op: None,
            base: Base::Unknown,
            entries: Vec::new(),
        }
    }
}

/// Host-driven commit builder. Call `put`/`delete` for each change, then
/// answer `next_request` with `provide_tree` until it returns `None`, then
/// `finish`. Any error poisons the builder.
pub struct CommitBuilder {
    limits: Limits,
    parent: Option<Oid>,
    parent_tree: Option<Oid>,
    author: Vec<u8>,
    committer: Vec<u8>,
    message: Vec<u8>,
    nodes: Vec<Node>,
    changes: usize,
    total: usize,
    pack: pack::PackWriter,
    blobs: u32,
    trees: u32,
    sealed: bool,
    done: bool,
    failed: bool,
    queue: VecDeque<usize>,
    pending: Option<usize>,
    cache: HashMap<Oid, Vec<Entry>>,
    requests: usize,
    tree_bytes: usize,
}

impl CommitBuilder {
    pub fn new(limits: Limits, metadata: Metadata) -> Result<Self> {
        limits.validate()?;
        let parent = metadata.parent.as_deref().map(parse_oid).transpose()?;
        let parent_tree = metadata.parent_tree.as_deref().map(parse_oid).transpose()?;
        if parent.is_some() != parent_tree.is_some() {
            return Err(Error::new(
                C::InvalidMetadata,
                "parent and parent_tree must be given together",
            ));
        }
        let author = identity(&metadata.author)?;
        let committer = match &metadata.committer {
            Some(person) => identity(person)?,
            None => author.clone(),
        };
        let mut message = metadata.message.into_bytes();
        if message.len() > limits.max_message_bytes || message.contains(&0) {
            return Err(Error::new(
                C::InvalidMetadata,
                "message is too long or contains NUL",
            ));
        }
        if message.last() != Some(&b'\n') {
            message.push(b'\n');
        }
        Ok(Self {
            limits,
            parent,
            parent_tree,
            author,
            committer,
            message,
            nodes: vec![Node::new()],
            changes: 0,
            total: 0,
            pack: pack::PackWriter::new(),
            blobs: 0,
            trees: 0,
            sealed: false,
            done: false,
            failed: false,
            queue: VecDeque::new(),
            pending: None,
            cache: HashMap::new(),
            requests: 0,
            tree_bytes: 0,
        })
    }

    /// Adds or replaces a file with mode 100644, or 100755 if `executable`.
    pub fn put(&mut self, path: &[u8], content: &[u8], executable: bool) -> Result<()> {
        self.guard(!self.sealed)?;
        let result = self.add_put(path, content, executable);
        self.failed = result.is_err();
        result
    }
    /// Deletes an existing file, symlink, or submodule entry.
    pub fn delete(&mut self, path: &[u8]) -> Result<()> {
        self.guard(!self.sealed)?;
        let result = self.add_change(path, None);
        self.failed = result.is_err();
        result
    }
    /// Returns the hex ID of the next tree the host must provide, or `None`
    /// once every needed tree is known. The first call ends the change list.
    pub fn next_request(&mut self) -> Result<Option<String>> {
        self.guard(true)?;
        let result = self.advance();
        self.failed = result.is_err();
        result
    }
    /// Answers the pending request with the raw tree object bytes.
    pub fn provide_tree(&mut self, bytes: &[u8]) -> Result<()> {
        self.guard(self.sealed)?;
        let result = self.accept_tree(bytes);
        self.failed = result.is_err();
        result
    }
    pub fn finish(mut self) -> Result<Output> {
        self.guard(self.done)?;
        let tree = match self.build(0)? {
            Some(oid) => oid,
            None => self.write_tree(&mut [], None)?,
        };
        let mut commit = Vec::new();
        commit.extend_from_slice(format!("tree {}\n", hex(&tree)).as_bytes());
        if let Some(parent) = self.parent {
            commit.extend_from_slice(format!("parent {}\n", hex(&parent)).as_bytes());
        }
        commit.extend_from_slice(b"author ");
        commit.extend_from_slice(&self.author);
        commit.extend_from_slice(b"\ncommitter ");
        commit.extend_from_slice(&self.committer);
        commit.extend_from_slice(b"\n\n");
        commit.extend_from_slice(&self.message);
        let commit_oid = object_id("commit", &commit)?;
        self.pack.add(pack::COMMIT, commit_oid, &commit)?;
        let objects = self.pack.count();
        let pack = std::mem::replace(&mut self.pack, pack::PackWriter::new()).finish()?;
        let summary = Summary {
            commit: hex(&commit_oid),
            tree: hex(&tree),
            objects,
            blobs: self.blobs,
            trees: self.trees,
            pack_bytes: pack.len(),
            tree_requests: self.requests,
        };
        Ok(Output {
            commit: summary.commit.clone(),
            tree: summary.tree.clone(),
            pack,
            summary,
        })
    }

    fn guard(&self, valid: bool) -> Result<()> {
        if self.failed || !valid {
            return Err(Error::new(
                C::InvalidState,
                "invalid or failed builder state",
            ));
        }
        Ok(())
    }

    fn add_put(&mut self, path: &[u8], content: &[u8], executable: bool) -> Result<()> {
        if content.len() > self.limits.max_file_bytes {
            return Err(Error::new(C::FileTooLarge, "file exceeds the size limit"));
        }
        let total = self.total.saturating_add(content.len());
        if total > self.limits.max_total_bytes {
            return Err(Error::new(
                C::TotalTooLarge,
                "changes exceed the total size limit",
            ));
        }
        let oid = object_id("blob", content)?;
        self.add_change(path, Some(Op::Put { oid, executable }))?;
        self.total = total;
        let before = self.pack.count();
        self.pack.add(pack::BLOB, oid, content)?;
        self.blobs += self.pack.count() - before;
        Ok(())
    }

    // Records a change in the path trie. A put may not sit above or below
    // another put; a delete followed by puts beneath it replaces a file with a
    // directory.
    fn add_change(&mut self, path: &[u8], op: Option<Op>) -> Result<()> {
        let parts = path::segments(path, self.limits.max_path_depth)?;
        if self.changes == self.limits.max_changes {
            return Err(Error::new(C::TooManyChanges, "too many changes"));
        }
        let mut at = 0;
        for part in &parts {
            if matches!(self.nodes[at].op, Some(Op::Put { .. })) {
                return Err(Error::new(
                    C::PathConflict,
                    "a path is inside a file put by the same request",
                ));
            }
            at = match self.nodes[at].children.get(*part) {
                Some(&child) => child,
                None => {
                    self.nodes.push(Node::new());
                    let child = self.nodes.len() - 1;
                    self.nodes[at].children.insert(part.to_vec(), child);
                    child
                }
            };
        }
        let node = &mut self.nodes[at];
        if node.op.is_some() {
            return Err(Error::new(C::DuplicatePath, "path appears twice"));
        }
        let is_put = op.is_some();
        if is_put && !node.children.is_empty() {
            return Err(Error::new(
                C::PathConflict,
                "a file is put where the same request adds paths beneath it",
            ));
        }
        node.op = Some(op.unwrap_or(Op::Delete));
        self.changes += 1;
        Ok(())
    }

    fn advance(&mut self) -> Result<Option<String>> {
        if !self.sealed {
            self.sealed = true;
            match self.parent_tree {
                Some(oid) => {
                    self.nodes[0].base = Base::Tree(oid);
                    self.queue.push_back(0);
                }
                None => {
                    self.nodes[0].base = Base::Empty;
                    self.resolve(0, Vec::new())?;
                }
            }
        }
        loop {
            if let Some(node) = self.pending {
                return Ok(Some(hex(&self.base_oid(node)?)));
            }
            let Some(node) = self.queue.pop_front() else {
                self.done = true;
                return Ok(None);
            };
            let oid = self.base_oid(node)?;
            if let Some(entries) = self.cache.get(&oid) {
                let entries = entries.clone();
                self.resolve(node, entries)?;
                continue;
            }
            if self.requests == self.limits.max_tree_requests {
                return Err(Error::new(C::TooManyTrees, "too many tree requests"));
            }
            self.requests += 1;
            self.pending = Some(node);
        }
    }

    fn base_oid(&self, node: usize) -> Result<Oid> {
        match self.nodes[node].base {
            Base::Tree(oid) => Ok(oid),
            _ => Err(Error::new(C::InvalidState, "node has no base tree")),
        }
    }

    fn accept_tree(&mut self, bytes: &[u8]) -> Result<()> {
        let node = self
            .pending
            .ok_or_else(|| Error::new(C::HostResponse, "no tree is pending"))?;
        let tree_bytes = self.tree_bytes.saturating_add(bytes.len());
        if bytes.len() > self.limits.max_tree_bytes || tree_bytes > self.limits.max_total_tree_bytes
        {
            return Err(Error::new(C::TreeTooLarge, "trees exceed the size limit"));
        }
        self.tree_bytes = tree_bytes;
        let expected = self.base_oid(node)?;
        if object_id("tree", bytes)? != expected {
            return Err(Error::new(
                C::TreeHashMismatch,
                "provided bytes do not match the requested tree",
            ));
        }
        let entries = tree::parse(bytes)?;
        self.cache.insert(expected, entries.clone());
        self.pending = None;
        self.resolve(node, entries)
    }

    // Checks each change in a directory against its existing entries and
    // schedules the subtrees that changes descend into.
    fn resolve(&mut self, node: usize, entries: Vec<Entry>) -> Result<()> {
        let children: Vec<(Vec<u8>, usize)> = self.nodes[node]
            .children
            .iter()
            .map(|(name, child)| (name.clone(), *child))
            .collect();
        for (name, child) in children {
            let existing = entries.iter().find(|e| e.name == name);
            let has_children = !self.nodes[child].children.is_empty();
            let deleted = matches!(self.nodes[child].op, Some(Op::Delete));
            match (&self.nodes[child].op, existing) {
                (Some(Op::Put { .. }), Some(entry)) if entry.is_tree() => {
                    return Err(Error::new(
                        C::PutOverDirectory,
                        "a file is put over a directory",
                    ));
                }
                (Some(Op::Delete), None) => {
                    return Err(Error::new(C::MissingPath, "deleted path does not exist"));
                }
                (Some(Op::Delete), Some(entry)) if entry.is_tree() => {
                    return Err(Error::new(
                        C::DeleteDirectory,
                        "deleted path is a directory",
                    ));
                }
                _ => {}
            }
            if !has_children {
                continue;
            }
            match existing {
                Some(entry) if entry.is_tree() && !deleted => {
                    self.nodes[child].base = Base::Tree(entry.oid);
                    self.queue.push_back(child);
                }
                Some(_) if !deleted => {
                    return Err(if self.has_put(child) {
                        Error::new(C::ParentIsFile, "a parent of the path is a file")
                    } else {
                        Error::new(C::MissingPath, "deleted path does not exist")
                    });
                }
                _ => {
                    self.nodes[child].base = Base::Empty;
                    self.resolve(child, Vec::new())?;
                }
            }
        }
        self.nodes[node].entries = entries;
        Ok(())
    }

    fn has_put(&self, node: usize) -> bool {
        matches!(self.nodes[node].op, Some(Op::Put { .. }))
            || self.nodes[node]
                .children
                .values()
                .any(|child| self.has_put(*child))
    }

    // Returns the new tree for a changed directory, or None if it is empty.
    fn build(&mut self, node: usize) -> Result<Option<Oid>> {
        let mut entries: BTreeMap<Vec<u8>, Entry> = std::mem::take(&mut self.nodes[node].entries)
            .into_iter()
            .map(|entry| (entry.name.clone(), entry))
            .collect();
        let children: Vec<(Vec<u8>, usize)> = self.nodes[node]
            .children
            .iter()
            .map(|(name, child)| (name.clone(), *child))
            .collect();
        for (name, child) in children {
            if !self.nodes[child].children.is_empty() {
                match self.build(child)? {
                    Some(oid) => {
                        entries.insert(
                            name.clone(),
                            Entry {
                                mode: MODE_TREE.to_vec(),
                                name,
                                oid,
                            },
                        );
                    }
                    None => {
                        entries.remove(&name);
                    }
                }
                continue;
            }
            match self.nodes[child].op {
                Some(Op::Put { oid, executable }) => {
                    let mode = if executable {
                        MODE_EXECUTABLE
                    } else {
                        MODE_FILE
                    };
                    entries.insert(
                        name.clone(),
                        Entry {
                            mode: mode.to_vec(),
                            name,
                            oid,
                        },
                    );
                }
                Some(Op::Delete) => {
                    entries.remove(&name);
                }
                None => {}
            }
        }
        if entries.is_empty() {
            return Ok(None);
        }
        let mut list: Vec<Entry> = entries.into_values().collect();
        let original = match self.nodes[node].base {
            Base::Tree(oid) => Some(oid),
            _ => None,
        };
        self.write_tree(&mut list, original).map(Some)
    }

    fn write_tree(&mut self, entries: &mut [Entry], original: Option<Oid>) -> Result<Oid> {
        let bytes = tree::serialize(entries);
        let oid = object_id("tree", &bytes)?;
        if original != Some(oid) {
            let before = self.pack.count();
            self.pack.add(pack::TREE, oid, &bytes)?;
            self.trees += self.pack.count() - before;
        }
        Ok(oid)
    }
}

fn identity(person: &Person) -> Result<Vec<u8>> {
    let bad = |text: &str| text.bytes().any(|b| matches!(b, b'<' | b'>' | b'\n' | 0));
    let tz = person.tz.as_bytes();
    let tz_ok = tz.len() == 5
        && matches!(tz[0], b'+' | b'-')
        && tz[1..].iter().all(u8::is_ascii_digit)
        && (tz[1] - b'0') * 10 + (tz[2] - b'0') <= 23
        && (tz[3] - b'0') * 10 + (tz[4] - b'0') <= 59;
    if person.name.trim().is_empty()
        || bad(&person.name)
        || bad(&person.email)
        || !(0..=MAX_TIME).contains(&person.time)
        || !tz_ok
    {
        return Err(Error::new(
            C::InvalidMetadata,
            "invalid identity: name, email, time, or tz",
        ));
    }
    Ok(format!(
        "{} <{}> {} {}",
        person.name.trim(),
        person.email,
        person.time,
        person.tz
    )
    .into_bytes())
}

fn parse_oid(text: &str) -> Result<Oid> {
    let bytes = text.as_bytes();
    if bytes.len() != 40 || !bytes.iter().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return Err(Error::new(
            C::InvalidOid,
            "object IDs are 40 lowercase hex digits",
        ));
    }
    let mut oid = [0u8; 20];
    for (i, pair) in bytes.chunks(2).enumerate() {
        let digit = |b: u8| {
            if b.is_ascii_digit() {
                b - b'0'
            } else {
                b - b'a' + 10
            }
        };
        oid[i] = digit(pair[0]) << 4 | digit(pair[1]);
    }
    Ok(oid)
}

fn hex(oid: &Oid) -> String {
    oid.iter().map(|b| format!("{b:02x}")).collect()
}

fn digest(hash: gix_hash::Hasher) -> Result<Oid> {
    let id = hash
        .try_finalize()
        .map_err(|_| Error::new(C::HashCollision, "SHA-1 collision detected"))?;
    let mut oid = [0; 20];
    oid.copy_from_slice(id.as_slice());
    Ok(oid)
}

fn object_id(kind: &str, data: &[u8]) -> Result<Oid> {
    let mut hash = gix_hash::hasher(gix_hash::Kind::Sha1);
    hash.update(format!("{kind} {}\0", data.len()).as_bytes());
    hash.update(data);
    digest(hash)
}
