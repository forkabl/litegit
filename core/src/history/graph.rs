use super::*;
use std::{
    cmp::Ordering,
    collections::{BTreeSet, BinaryHeap},
};
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize, Eq, PartialEq)]
struct Pending {
    oid: String,
    date: i64,
    order: u64,
}
impl Ord for Pending {
    fn cmp(&self, b: &Self) -> Ordering {
        self.date
            .cmp(&b.date)
            .then_with(|| b.order.cmp(&self.order))
    }
}
impl PartialOrd for Pending {
    fn partial_cmp(&self, b: &Self) -> Option<Ordering> {
        Some(self.cmp(b))
    }
}
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CursorBinding {
    pub repository: String,
    pub rev: String,
    pub path: Option<String>,
    pub resolved: String,
}
struct Cursor {
    binding: CursorBinding,
    queue: BinaryHeap<Pending>,
    seen: BTreeSet<String>,
    order: u64,
}
fn invalid(message: &str) -> Error {
    Error::new(C::InvalidCursor, message)
}
fn parse_person(raw: &[u8]) -> Result<Person> {
    let end = raw
        .iter()
        .rposition(|c| *c == b'>')
        .ok_or_else(|| Error::new(C::InvalidObject, "invalid person"))?;
    let begin = raw[..end]
        .iter()
        .rposition(|c| *c == b'<')
        .ok_or_else(|| Error::new(C::InvalidObject, "invalid person"))?;
    let time = std::str::from_utf8(&raw[end + 1..])
        .map_err(|_| Error::new(C::InvalidObject, "invalid signature time"))?;
    let mut fields = time.split_whitespace();
    let seconds = fields
        .next()
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| Error::new(C::InvalidObject, "invalid signature seconds"))?;
    let tz = fields
        .next()
        .filter(|s| {
            s.len() == 5
                && matches!(s.as_bytes()[0], b'+' | b'-')
                && s.as_bytes()[1..].iter().all(u8::is_ascii_digit)
        })
        .ok_or_else(|| Error::new(C::InvalidObject, "invalid signature timezone"))?;
    Ok(Person {
        name: String::from_utf8_lossy(raw[..begin].trim_ascii()).into_owned(),
        email: String::from_utf8_lossy(&raw[begin + 1..end]).into_owned(),
        time: seconds,
        tz: tz.to_owned(),
    })
}
#[derive(Clone)]
pub(super) struct Meta {
    pub tree: String,
    pub parents: Vec<String>,
    pub date: i64,
}
impl Engine {
    async fn meta(&mut self, oid: &str) -> Result<Rc<Meta>> {
        if let Some(meta) = self.graph.get(oid) {
            return Ok(meta.clone());
        }
        if self.graph.len() >= self.limits.max_commits {
            return Err(Error::new(C::ObjectCountLimit, "max_commits exceeded"));
        }
        self.step(1)?;
        let raw = self.store.read(oid, Some(Kind::Commit)).await?;
        let mut tree = None;
        let mut parents = Vec::new();
        let mut date = None;
        for token in gix_object::CommitRefIter::from_bytes(&raw.bytes, gix_hash::Kind::Sha1) {
            use gix_object::commit::ref_iter::Token;
            match token.map_err(|_| Error::new(C::InvalidObject, "invalid commit graph header"))? {
                Token::Tree { id } => tree = Some(id.to_string()),
                Token::Parent { id } => {
                    if parents.len() >= 1024 {
                        return Err(Error::new(C::WorkLimit, "max_commit_parents exceeded"));
                    }
                    parents.push(id.to_string());
                }
                Token::Committer { signature } => {
                    date = signature
                        .time
                        .split_whitespace()
                        .next()
                        .and_then(|s| s.parse().ok());
                    break;
                }
                _ => {}
            }
        }
        self.store.release(raw.bytes);
        let value = Meta {
            tree: tree.ok_or_else(|| Error::new(C::InvalidObject, "missing commit tree"))?,
            parents,
            date: date.ok_or_else(|| Error::new(C::InvalidObject, "missing commit date"))?,
        };
        self.metadata(256 + value.parents.len() * 64)?;
        let value = Rc::new(value);
        self.graph.insert(oid.to_owned(), value.clone());
        Ok(value)
    }
    pub(super) async fn commit(&mut self, oid: &str) -> Result<Rc<Commit>> {
        if let Some(c) = self.commits.get(oid) {
            return Ok(c.clone());
        }
        if self.commits.len() >= self.limits.max_commits {
            return Err(Error::new(C::ObjectCountLimit, "max_commits exceeded"));
        }
        self.step(1)?;
        let raw = self.store.read(oid, Some(Kind::Commit)).await?;
        let parse_budget = raw.bytes.len().saturating_mul(5).saturating_add(2048);
        self.store.charge(parse_budget)?;
        let c = gix_object::CommitRef::from_bytes(&raw.bytes, gix_hash::Kind::Sha1)
            .map_err(|_| Error::new(C::InvalidObject, "invalid commit"))?;
        let value = Commit {
            oid: raw.oid.clone(),
            tree: c.tree().to_string(),
            parents: c
                .parents
                .iter()
                .map(|p| String::from_utf8_lossy(p.as_ref()).into_owned())
                .collect(),
            author: parse_person(c.author.as_ref())?,
            committer: parse_person(c.committer.as_ref())?,
            message: String::from_utf8_lossy(c.message.as_ref()).into_owned(),
            message_encoding: c
                .encoding
                .map(|v| String::from_utf8_lossy(v.as_ref()).into_owned()),
        };
        let size = 768
            + value.message.len()
            + value.author.name.len()
            + value.author.email.len()
            + value.committer.name.len()
            + value.committer.email.len()
            + value.parents.len() * 96;
        drop(c);
        self.store.release(raw.bytes);
        self.store.uncharge(parse_budget);
        self.metadata(size)?;
        let value = Rc::new(value);
        self.commits.insert(oid.to_owned(), value.clone());
        Ok(value)
    }
    async fn push(
        &mut self,
        oid: String,
        queue: &mut BinaryHeap<Pending>,
        seen: &mut BTreeSet<String>,
        order: &mut u64,
    ) -> Result<()> {
        if seen.contains(&oid) {
            return Ok(());
        }
        if seen.len() >= self.limits.max_commits {
            return Err(Error::new(
                C::ObjectCountLimit,
                "cursor seen-commit limit exceeded",
            ));
        }
        let c = self.meta(&oid).await?;
        self.metadata(160)?;
        seen.insert(oid.clone());
        queue.push(Pending {
            oid,
            date: c.date,
            order: *order,
        });
        *order += 1;
        Ok(())
    }
    pub(super) async fn history(
        &mut self,
        oid: String,
        repo: String,
        rev: String,
        path: Option<String>,
        limit: usize,
        cursor: Option<Vec<u8>>,
    ) -> Result<serde_json::Value> {
        if !(1..=100).contains(&limit)
            || repo.is_empty()
            || repo.len() > 64
            || rev.is_empty()
            || rev.len() > 1024
        {
            return Err(Error::new(
                C::InvalidObject,
                "invalid history binding or page limit",
            ));
        }
        if let Some(p) = &path {
            super::tree::validate_path(p, false)?;
        }
        let binding = CursorBinding {
            repository: repo,
            rev,
            path: path.clone(),
            resolved: oid.clone(),
        };
        let mut state = if let Some(bytes) = cursor {
            if bytes.len() > self.limits.max_cursor_bytes {
                return Err(Error::new(C::MetadataLimit, "max_cursor_bytes exceeded"));
            }
            let state = Cursor::decode(&bytes, self.limits.max_commits)?;
            if serde_json::to_vec(&state.binding).ok() != serde_json::to_vec(&binding).ok() {
                return Err(invalid(
                    "cursor repository/rev/path/resolved binding differs",
                ));
            }
            self.metadata(state.seen.len() * 160 + state.queue.len() * 128)?;
            state
        } else {
            let mut state = Cursor {
                binding,
                queue: BinaryHeap::new(),
                seen: BTreeSet::new(),
                order: 0,
            };
            self.push(
                oid.clone(),
                &mut state.queue,
                &mut state.seen,
                &mut state.order,
            )
            .await?;
            state
        };
        let mut commits = Vec::new();
        let mut visited = 0;
        while commits.len() < limit && visited < self.limits.page_work {
            let Some(next) = state.queue.pop() else { break };
            let prepared = self.walk_commit(&next, path.as_deref()).await;
            let (c, parents, include) = match prepared {
                Ok(value) => value,
                Err(e)
                    if matches!(e.code, C::WorkLimit)
                        && e.message == "read API work limit exceeded"
                        && visited > 0 =>
                {
                    state.queue.push(next);
                    break;
                }
                Err(e) => return Err(e),
            };
            for p in parents {
                self.push(p, &mut state.queue, &mut state.seen, &mut state.order)
                    .await?;
            }
            visited += 1;
            if include {
                commits.push(c);
            }
        }
        if !state.queue.is_empty() {
            let bytes = state.encode(self.limits.max_cursor_bytes)?;
            self.store.charge(bytes.capacity())?;
            self.cursor = Some(bytes);
        }
        #[derive(serde::Serialize)]
        struct Page<'a> {
            resolved: &'a str,
            commits: &'a [Rc<Commit>],
            next_cursor: Option<&'a str>,
        }
        self.value(&Page {
            resolved: &oid,
            commits: &commits,
            next_cursor: None,
        })
    }
    async fn walk_commit(
        &mut self,
        next: &Pending,
        path: Option<&str>,
    ) -> Result<(Rc<Commit>, Vec<String>, bool)> {
        self.step(1)?;
        let c = self.commit(&next.oid).await?;
        if c.committer.time != next.date {
            return Err(invalid("cursor commit date differs"));
        }
        self.store.hint(&c.parents)?;
        let mut parents = c.parents.clone();
        let mut include = true;
        if let Some(path) = path {
            let here = self.path_entry(&c.tree, path).await?;
            if parents.is_empty() {
                include = here.is_some();
            } else {
                for parent in &c.parents {
                    let p = self.meta(parent).await?;
                    let before = self.path_entry(&p.tree, path).await?;
                    if here == before {
                        parents = vec![parent.clone()];
                        include = false;
                        break;
                    }
                }
            }
        }
        for p in &parents {
            self.meta(p).await?;
        }
        Ok((c, parents, include))
    }
    async fn closure(&mut self, root: &str) -> Result<BTreeSet<String>> {
        let mut seen = BTreeSet::new();
        self.store.charge(256)?;
        seen.insert(root.to_owned());
        let mut queue = vec![root.to_owned()];
        while let Some(oid) = queue.pop() {
            self.step(1)?;
            let c = self.meta(&oid).await?;
            for p in &c.parents {
                self.step(1)?;
                if !seen.contains(p) {
                    self.store.charge(256)?;
                    seen.insert(p.clone());
                    queue.push(p.clone());
                }
            }
        }
        Ok(seen)
    }
    pub(super) async fn ahead_behind(&mut self, a: &str, b: &str) -> Result<(usize, usize)> {
        if a == b {
            return Ok((0, 0));
        }
        let head = self.meta(b).await?;
        if head.parents.len() == 1 && head.parents[0] == a {
            return Ok((1, 0));
        }
        let base = self.meta(a).await?;
        if base.parents.len() == 1 && base.parents[0] == b {
            return Ok((0, 1));
        }
        let aa = self.closure(a).await?;
        let bb = self.closure(b).await?;
        let counts = (bb.difference(&aa).count(), aa.difference(&bb).count());
        self.store.uncharge((aa.len() + bb.len()) * 256);
        Ok(counts)
    }
    pub(super) async fn merge_base(&mut self, a: &str, b: &str) -> Result<Option<String>> {
        if a == b {
            self.meta(a).await?;
            return Ok(Some(a.to_owned()));
        }
        let mut flags: BTreeMap<String, u8> = BTreeMap::new();
        let mut queue = BinaryHeap::new();
        let mut order = 0;
        let mut results = Vec::new();
        for (root, flag) in [(a, 1), (b, 2)] {
            let c = self.meta(root).await?;
            if !flags.contains_key(root) {
                self.store.charge(768)?;
            }
            *flags.entry(root.to_owned()).or_default() |= flag;
            queue.push(Pending {
                oid: root.to_owned(),
                date: c.date,
                order,
            });
            order += 1;
        }
        while queue
            .iter()
            .any(|p| flags.get(&p.oid).is_none_or(|f| f & 4 == 0))
        {
            let Some(next) = queue.pop() else { break };
            self.step(1)?;
            let mut value = *flags.get(&next.oid).unwrap_or(&0) & 7;
            if value == 3 {
                let f = flags.entry(next.oid.clone()).or_default();
                if *f & 8 == 0 {
                    *f |= 8;
                    results.push(next.clone());
                }
                value |= 4;
            }
            let c = self.meta(&next.oid).await?;
            self.store.hint(&c.parents)?;
            for p in &c.parents {
                if !flags.contains_key(p) {
                    self.store.charge(768)?;
                }
                let f = flags.entry(p.clone()).or_default();
                if *f & value == value {
                    continue;
                }
                *f |= value;
                let parent = self.meta(p).await?;
                queue.push(Pending {
                    oid: p.clone(),
                    date: parent.date,
                    order,
                });
                order += 1;
            }
        }
        results.sort_by(|a, b| b.date.cmp(&a.date).then(a.order.cmp(&b.order)));
        let candidates: Vec<_> = results
            .into_iter()
            .filter(|r| flags.get(&r.oid).is_some_and(|f| f & 4 == 0))
            .collect();
        // A date-skewed graph can expose a redundant result before its newer
        // descendant is painted. Remove ancestors before choosing Git's first.
        if candidates.len() <= 1 {
            self.store.uncharge(flags.len() * 768);
            return Ok(candidates.into_iter().next().map(|c| c.oid));
        }
        let mut redundant = BTreeSet::new();
        for c in &candidates {
            let ancestors = self.closure(&c.oid).await?;
            for other in &candidates {
                if other.oid != c.oid
                    && ancestors.contains(&other.oid)
                    && !redundant.contains(&other.oid)
                {
                    self.store.charge(128)?;
                    redundant.insert(other.oid.clone());
                }
            }
            self.store.uncharge(ancestors.len() * 256);
        }
        self.store
            .uncharge(flags.len() * 768 + redundant.len() * 128);
        Ok(candidates
            .into_iter()
            .find(|c| !redundant.contains(&c.oid))
            .map(|c| c.oid))
    }
}
struct Decoder<'a> {
    bytes: &'a [u8],
    pos: usize,
}
impl<'a> Decoder<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        let end = self
            .pos
            .checked_add(n)
            .filter(|n| *n <= self.bytes.len())
            .ok_or_else(|| invalid("truncated cursor"))?;
        let out = &self.bytes[self.pos..end];
        self.pos = end;
        Ok(out)
    }
    fn u32(&mut self) -> Result<usize> {
        Ok(u32::from_be_bytes(
            self.take(4)?
                .try_into()
                .map_err(|_| invalid("cursor integer"))?,
        ) as usize)
    }
    fn id(&mut self) -> Result<String> {
        let bytes: [u8; 20] = self
            .take(20)?
            .try_into()
            .map_err(|_| invalid("cursor OID"))?;
        Ok(gix_hash::ObjectId::from(bytes).to_string())
    }
}
impl Cursor {
    fn encode(&self, max: usize) -> Result<Vec<u8>> {
        let head = serde_json::to_vec(&self.binding).map_err(|_| invalid("cursor binding"))?;
        let size = 8 + head.len() + 8 + 4 + self.seen.len() * 20 + 4 + self.queue.len() * 36;
        if size > max {
            return Err(Error::new(C::MetadataLimit, "max_cursor_bytes exceeded"));
        }
        let mut out = Vec::new();
        out.try_reserve_exact(size)
            .map_err(|_| Error::new(C::Allocation, "cursor allocation failed"))?;
        out.extend_from_slice(b"LGC1");
        out.extend_from_slice(&(head.len() as u32).to_be_bytes());
        out.extend_from_slice(&head);
        out.extend_from_slice(&self.order.to_be_bytes());
        out.extend_from_slice(&(self.seen.len() as u32).to_be_bytes());
        for id in &self.seen {
            out.extend_from_slice(
                gix_hash::ObjectId::from_hex(id.as_bytes())
                    .map_err(|_| invalid("invalid cursor OID"))?
                    .as_slice(),
            );
        }
        out.extend_from_slice(&(self.queue.len() as u32).to_be_bytes());
        for p in &self.queue {
            out.extend_from_slice(
                gix_hash::ObjectId::from_hex(p.oid.as_bytes())
                    .map_err(|_| invalid("cursor OID"))?
                    .as_slice(),
            );
            out.extend_from_slice(&p.date.to_be_bytes());
            out.extend_from_slice(&p.order.to_be_bytes());
        }
        Ok(out)
    }
    fn decode(bytes: &[u8], max_seen: usize) -> Result<Self> {
        let mut d = Decoder { bytes, pos: 0 };
        if d.take(4)? != b"LGC1" {
            return Err(invalid("unsupported cursor version"));
        }
        let n = d.u32()?;
        if n > 8192 {
            return Err(invalid("cursor binding too large"));
        }
        let binding: CursorBinding =
            serde_json::from_slice(d.take(n)?).map_err(|_| invalid("invalid cursor binding"))?;
        if binding.repository.is_empty()
            || binding.repository.len() > 64
            || binding.rev.is_empty()
            || binding.rev.len() > 1024
        {
            return Err(invalid("invalid cursor binding length"));
        }
        let root = gix_hash::ObjectId::from_hex(binding.resolved.as_bytes())
            .map_err(|_| invalid("invalid cursor resolved OID"))?;
        if root.as_slice().len() != 20 {
            return Err(invalid("cursor requires SHA-1"));
        }
        if let Some(path) = &binding.path {
            super::tree::validate_path(path, false).map_err(|_| invalid("invalid cursor path"))?;
        }
        let order = u64::from_be_bytes(
            d.take(8)?
                .try_into()
                .map_err(|_| invalid("cursor sequence"))?,
        );
        let n = d.u32()?;
        if n == 0 || n > max_seen || n > bytes.len() / 20 {
            return Err(invalid("cursor seen count"));
        }
        if order != n as u64 {
            return Err(invalid("cursor insertion count differs from seen count"));
        }
        let mut seen = BTreeSet::new();
        for _ in 0..n {
            if !seen.insert(d.id()?) {
                return Err(invalid("duplicate cursor seen OID"));
            }
        }
        let n = d.u32()?;
        if n == 0 || n > max_seen || n > bytes.len() / 36 {
            return Err(invalid("cursor frontier count"));
        }
        if !seen.contains(&root.to_string()) {
            return Err(invalid("cursor root missing from seen set"));
        }
        let mut queue = BinaryHeap::new();
        let mut frontier = BTreeSet::new();
        let mut sequences = BTreeSet::new();
        for _ in 0..n {
            let oid = d.id()?;
            let date =
                i64::from_be_bytes(d.take(8)?.try_into().map_err(|_| invalid("cursor date"))?);
            let sequence =
                u64::from_be_bytes(d.take(8)?.try_into().map_err(|_| invalid("cursor order"))?);
            if sequence >= order
                || !sequences.insert(sequence)
                || !seen.contains(&oid)
                || !frontier.insert(oid.clone())
            {
                return Err(invalid("invalid cursor frontier"));
            }
            queue.push(Pending {
                oid,
                date,
                order: sequence,
            });
        }
        if d.pos != bytes.len() {
            return Err(invalid("trailing cursor bytes"));
        }
        Ok(Self {
            binding,
            queue,
            seen,
            order,
        })
    }
}
pub fn inspect_cursor(bytes: &[u8]) -> Result<CursorBinding> {
    if bytes.len() > 8 << 20 {
        return Err(Error::new(C::MetadataLimit, "max_cursor_bytes exceeded"));
    }
    Ok(Cursor::decode(bytes, 100000)?.binding)
}
