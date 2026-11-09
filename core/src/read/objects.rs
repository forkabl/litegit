use super::protocol::{Driver, DriverEvent};
use super::*;

#[derive(Debug)]
pub struct ReadObject {
    pub oid: String,
    pub kind: Kind,
    pub size: usize,
    pub bytes: Vec<u8>,
}
#[derive(Debug)]
pub enum ObjectEvent {
    Request(Request),
    Object(ReadObject),
    Done(Summary),
}
#[derive(Clone, Debug, Serialize)]
pub struct PathResult {
    pub oid: String,
    pub mode: String,
    pub summary: Summary,
}
#[derive(Debug)]
pub enum PathEvent {
    Request(Request),
    Done(PathResult),
}

pub struct ObjectReader {
    driver: Driver<Summary>,
}
impl ObjectReader {
    pub fn new(oids: &[String], limits: Limits) -> Result<Self> {
        let limits = object_limits(limits, oids.len())?;
        let io = Io::default();
        let engine = Engine::new(oids, &[], limits, io.clone(), false)?;
        Ok(Self {
            driver: Driver::new(io, engine.read_objects()),
        })
    }
    pub fn next_event(&mut self) -> Result<ObjectEvent> {
        match self.driver.next_event()? {
            DriverEvent::Request(request) => Ok(ObjectEvent::Request(request)),
            DriverEvent::Object(object) => Ok(ObjectEvent::Object(object)),
            DriverEvent::Done(summary) => Ok(ObjectEvent::Done(summary)),
            DriverEvent::Chunk(_) => {
                self.driver.fail();
                Err(Error::new(C::InvalidState, "unexpected chunk event"))
            }
        }
    }
    pub fn provide_lookup(&mut self, rows: &[Option<Location>]) -> Result<()> {
        self.driver.provide_lookup(rows)
    }
    pub fn provide_ranges(&mut self, bytes: &[u8]) -> Result<()> {
        self.driver.provide_ranges(bytes)
    }
    pub(crate) fn fail(&mut self) {
        self.driver.fail();
    }
}

pub struct PathLookup {
    driver: Driver<PathResult>,
}
impl PathLookup {
    pub fn new(commit: &str, path: &str, limits: Limits) -> Result<Self> {
        if path.is_empty()
            || path.len() > 4096
            || path.contains('\0')
            || path
                .split('/')
                .any(|part| part.is_empty() || part == "." || part == "..")
        {
            return Err(Error::new(
                C::InvalidPath,
                "expected a relative UTF-8 file path of at most 4096 bytes",
            ));
        }
        let limits = object_limits(limits, path.split('/').count() + 2)?;
        let io = Io::default();
        let engine = Engine::new(&[commit.to_owned()], &[], limits, io.clone(), false)?;
        Ok(Self {
            driver: Driver::new(io, engine.lookup_path(path.to_owned())),
        })
    }
    pub fn next_event(&mut self) -> Result<PathEvent> {
        match self.driver.next_event()? {
            DriverEvent::Request(request) => Ok(PathEvent::Request(request)),
            DriverEvent::Done(result) => Ok(PathEvent::Done(result)),
            _ => {
                self.driver.fail();
                Err(Error::new(C::InvalidState, "unexpected path payload event"))
            }
        }
    }
    pub fn provide_lookup(&mut self, rows: &[Option<Location>]) -> Result<()> {
        self.driver.provide_lookup(rows)
    }
    pub fn provide_ranges(&mut self, bytes: &[u8]) -> Result<()> {
        self.driver.provide_ranges(bytes)
    }
    pub(crate) fn fail(&mut self) {
        self.driver.fail();
    }
}

impl Engine {
    pub(super) async fn object_by_oid(
        &mut self,
        oid: Oid,
        expected: Option<Kind>,
    ) -> Result<Object> {
        self.step()?;
        let id = self.intern(oid)?;
        self.lookup(id).await?;
        let loc = self.nodes[id]
            .loc
            .ok_or_else(|| Error::new(C::MissingObject, "requested object is absent"))?;
        if expected.is_some_and(|kind| loc.kind != Some(kind)) {
            return Err(Error::new(C::InvalidObject, "unexpected object type"));
        }
        self.materialize(loc, Some(oid)).await
    }
    async fn read_objects(mut self) -> Result<Summary> {
        self.walking = false;
        self.queue.extend_from_slice(&self.wants);
        while self.cursor < self.queue.len() {
            let id = self.queue[self.cursor] as usize;
            self.cursor += 1;
            let object = self.object_by_oid(self.nodes[id].oid, None).await?;
            let size = object.bytes.len();
            self.summary.output_bytes = self
                .summary
                .output_bytes
                .checked_add(size as u64)
                .filter(|n| *n <= self.limits.max_expanded_bytes)
                .ok_or_else(|| Error::new(C::OutputLimit, "object output byte limit exceeded"))?;
            let capacity = object.bytes.capacity();
            self.io
                .emit_object(ReadObject {
                    oid: hex(object.oid),
                    kind: object.kind,
                    size,
                    bytes: object.bytes,
                })
                .await;
            self.memory.release(capacity);
            self.summary.objects += 1;
        }
        self.summary.peak_tracked_memory = self.memory.peak;
        Ok(self.summary)
    }
    async fn lookup_path(mut self, path: String) -> Result<PathResult> {
        self.walking = true;
        let id = *self
            .wants
            .first()
            .ok_or_else(|| Error::new(C::InvalidState, "missing commit root"))?
            as usize;
        let commit = self
            .object_by_oid(self.nodes[id].oid, Some(Kind::Commit))
            .await?;
        if commit.kind != Kind::Commit {
            return Err(Error::new(
                C::InvalidObject,
                "path lookup requires a commit OID",
            ));
        }
        let tree = gix_object::CommitRefIter::from_bytes(&commit.bytes, gix_hash::Kind::Sha1)
            .tree_id()
            .map_err(|_| Error::new(C::InvalidObject, "invalid commit tree"))?;
        let mut next: Oid = tree
            .as_slice()
            .try_into()
            .map_err(|_| Error::new(C::InvalidObject, "invalid tree OID"))?;
        self.summary.objects += 1;
        self.cache(commit);
        let mut components = path.split('/').peekable();
        while let Some(component) = components.next() {
            let tree = self.object_by_oid(next, Some(Kind::Tree)).await?;
            if tree.kind != Kind::Tree {
                return Err(Error::new(C::InvalidObject, "path component is not a tree"));
            }
            self.summary.objects += 1;
            let mut matched = None;
            for entry in gix_object::TreeRefIter::from_bytes(&tree.bytes, gix_hash::Kind::Sha1) {
                let entry = entry.map_err(|_| Error::new(C::InvalidObject, "invalid tree"))?;
                let name: &[u8] = entry.filename.as_ref();
                if name == component.as_bytes() {
                    if matched.is_some() {
                        return Err(Error::new(C::InvalidObject, "duplicate tree entry"));
                    }
                    let oid: Oid = entry
                        .oid
                        .as_bytes()
                        .try_into()
                        .map_err(|_| Error::new(C::InvalidObject, "invalid tree entry OID"))?;
                    matched = Some((oid, entry.mode));
                }
            }
            self.cache(tree);
            let (oid, mode) =
                matched.ok_or_else(|| Error::new(C::PathNotFound, "path not found"))?;
            if components.peek().is_some() {
                if !mode.is_tree() {
                    return Err(Error::new(
                        C::PathNotFound,
                        "path component is not a directory",
                    ));
                }
                next = oid;
            } else {
                if !mode.is_blob_or_symlink() {
                    return Err(Error::new(C::NotBlob, "path does not name a blob"));
                }
                let id = self.intern(oid)?;
                self.lookup(id).await?;
                let loc = self.nodes[id]
                    .loc
                    .ok_or_else(|| Error::new(C::MissingObject, "path blob is absent"))?;
                if loc.kind != Some(Kind::Blob) {
                    return Err(Error::new(C::HostLookup, "path blob type mismatch"));
                }
                self.summary.peak_tracked_memory = self.memory.peak;
                return Ok(PathResult {
                    oid: hex(oid),
                    mode: format!("{:06o}", mode.value()),
                    summary: self.summary,
                });
            }
        }
        Err(Error::new(C::InvalidPath, "empty path"))
    }
}

// Each requested object contributes at most one delta chain. Path lookup adds
// the commit, one tree per component, and the final blob's metadata. Tightening
// reservation to this bound avoids reserving a whole repository for one file.
fn object_limits(mut limits: Limits, roots: usize) -> Result<Limits> {
    limits.validate()?;
    let needed = roots.saturating_mul(limits.max_delta_depth + 1);
    limits.max_objects = limits.max_objects.min(needed);
    Ok(limits)
}
