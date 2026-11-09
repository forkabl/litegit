mod bindings;
mod error;
mod objects;
pub(crate) mod protocol;
mod reader;
pub(crate) mod store;
mod writer;
pub use crate::pack::Limits;
use crate::pack::limits::Memory;
use ErrorCode as C;
pub use error::{Error, ErrorCode, Result};
pub use objects::{ObjectEvent, ObjectReader, PathEvent, PathLookup, PathResult, ReadObject};
use protocol::{Answer, Io};
pub use protocol::{Event, Generator, Kind, Location, Range, Request};
use serde::Serialize;
type Oid = [u8; 20];
const CHUNK: usize = 64 * 1024;
const WINDOW: usize = 1024 * 1024;
const WINDOWS: usize = 16;
const LOOKUP_BATCH: usize = 256;
const CACHE_SLOTS: usize = 1024;
const MAX_PACKS: usize = 1024;
const FIXED: usize = 2 * 1024 * 1024;
const HAVE: u8 = 1;
const WANT: u8 = 2;
const REQUIRED: u8 = 4;
#[derive(Clone, Copy, Debug)]
struct Loc {
    pack: usize,
    offset: u64,
    end: u64,
    kind: Option<Kind>,
    exact: bool,
}
#[derive(Clone, Copy, Debug)]
struct Meta {
    stored_kind: u8,
    header_len: usize,
    size: u64,
    base_oid: Oid,
    encoded_hash: Oid,
}
struct Node {
    oid: Oid,
    loc: Option<Loc>,
    meta: Option<Meta>,
    flags: u8,
    missing: bool,
}
struct Pack {
    id: String,
    end: u64,
}
struct Window {
    pack: usize,
    offset: u64,
    bytes: Vec<u8>,
}
struct Object {
    oid: Oid,
    loc: Loc,
    meta: Meta,
    kind: Kind,
    depth: usize,
    bytes: Vec<u8>,
}
#[derive(Clone, Debug, Default, Serialize)]
pub struct Summary {
    pub objects: usize,
    pub excluded: usize,
    pub unknown_haves: usize,
    pub copied_full: usize,
    pub copied_delta: usize,
    pub recompressed: usize,
    pub recompressed_blobs: usize,
    pub walk_objects_materialized: usize,
    pub walk_blobs_skipped: usize,
    pub blob_inflations: usize,
    pub lookup_requests: u64,
    pub lookup_oids: u64,
    pub range_requests: u64,
    pub range_batches: u64,
    pub range_bytes: u64,
    pub output_bytes: u64,
    pub expanded_bytes: u64,
    pub peak_tracked_memory: usize,
    pub pack_checksum: String,
}
struct Engine {
    count_only: bool,
    limits: Limits,
    memory: Memory,
    io: Io,
    nodes: Vec<Node>,
    slots: Vec<u32>,
    packs: Vec<Pack>,
    queue: Vec<u32>,
    cursor: usize,
    wants: Vec<u32>,
    haves: Vec<u32>,
    output: Vec<u32>,
    windows: Vec<Window>,
    cache: Vec<Object>,
    cache_bytes: usize,
    inflater: gix_zlib::Decompress,
    scratch: Vec<u8>,
    steps: u64,
    summary: Summary,
    walking: bool,
}
fn oid(text: &str) -> Result<Oid> {
    let value = gix_hash::ObjectId::from_hex(text.as_bytes())
        .map_err(|_| Error::new(C::InvalidObject, "invalid SHA-1 OID"))?;
    if value.as_slice().len() != 20 {
        return Err(Error::new(C::InvalidObject, "SHA-1 required"));
    }
    value
        .as_slice()
        .try_into()
        .map_err(|_| Error::new(C::InvalidObject, "invalid OID length"))
}
fn hex(oid: Oid) -> String {
    gix_hash::ObjectId::from(oid).to_string()
}
fn hash(kind: Kind, bytes: &[u8]) -> Result<Oid> {
    let mut hash = gix_hash::hasher(gix_hash::Kind::Sha1);
    hash.update(&gix_object::encode::loose_header(
        kind.git(),
        bytes.len() as u64,
    ));
    hash.update(bytes);
    digest(hash)
}
fn digest(hash: gix_hash::Hasher) -> Result<Oid> {
    let id = hash
        .try_finalize()
        .map_err(|_| Error::new(C::HashCollision, "SHA-1 collision detected"))?;
    id.as_slice()
        .try_into()
        .map_err(|_| Error::new(C::InvalidObject, "invalid SHA-1 length"))
}
/// Checked entry-header decoding shared with native inventory hosts.
pub fn entry_header(bytes: &[u8], offset: u64) -> Result<gix_pack::data::Entry> {
    for length in 1..=bytes.len().min(32) {
        if crate::pack::scan::header_complete(&bytes[..length])? {
            return gix_pack::data::Entry::from_bytes(
                &bytes[..length],
                offset,
                gix_hash::Kind::Sha1,
            )
            .map_err(|_| Error::new(C::InvalidHeader, "invalid pack entry header"));
        }
    }
    Err(Error::new(
        C::InvalidHeader,
        "truncated or oversized entry header",
    ))
}
impl Engine {
    fn new(
        wants: &[String],
        haves: &[String],
        limits: Limits,
        io: Io,
        count_only: bool,
    ) -> Result<Self> {
        limits.validate()?;
        if limits.max_compressed_bytes > (1u64 << 53) - 1 {
            return Err(Error::new(
                C::InvalidLimits,
                "pack offsets must fit exact JS integers",
            ));
        }
        if wants.len().saturating_add(haves.len()) > limits.max_objects {
            return Err(Error::new(C::ObjectCountLimit, "too many roots"));
        }
        let count = limits.max_objects;
        let slot_count = count
            .checked_mul(2)
            .and_then(|n| n.max(2).checked_next_power_of_two())
            .ok_or_else(|| Error::new(C::MetadataLimit, "metadata overflow"))?;
        let metadata = count
            .checked_mul(size_of::<Node>() + 4 * size_of::<u32>())
            .and_then(|n| {
                n.checked_add(
                    slot_count * size_of::<u32>()
                        + MAX_PACKS * (size_of::<Pack>() + 64)
                        + CACHE_SLOTS * size_of::<Object>()
                        + WINDOWS * size_of::<Window>()
                        + (limits.max_delta_depth + 1) * 256,
                )
            })
            .ok_or_else(|| Error::new(C::MetadataLimit, "metadata overflow"))?;
        if metadata > limits.max_metadata_bytes {
            return Err(Error::new(
                C::MetadataLimit,
                "reader metadata limit exceeded",
            ));
        }
        let mut memory = Memory::new(limits.max_memory_bytes);
        memory.acquire(FIXED)?;
        let nodes = memory.reserve(count)?;
        let mut slots = memory.reserve(slot_count)?;
        slots.resize(slot_count, 0);
        let packs = memory.reserve(MAX_PACKS)?;
        let queue = memory.reserve(count)?;
        let output = memory.reserve(count)?;
        let want_ids = memory.reserve(count)?;
        let have_ids = memory.reserve(count)?;
        let windows = memory.reserve(WINDOWS)?;
        let cache = memory.reserve(CACHE_SLOTS)?;
        let scratch = memory.bytes(32 * 1024)?;
        let mut engine = Self {
            count_only,
            limits,
            memory,
            io,
            nodes,
            slots,
            packs,
            queue,
            cursor: 0,
            output,
            wants: want_ids,
            haves: have_ids,
            windows,
            cache,
            cache_bytes: 0,
            inflater: gix_zlib::Decompress::default(),
            scratch,
            steps: 0,
            summary: Summary::default(),
            walking: true,
        };
        for root in haves {
            let id = engine.intern(oid(root)?)?;
            engine.haves.push(id as u32);
        }
        for root in wants {
            let id = engine.intern(oid(root)?)?;
            engine.wants.push(id as u32);
        }
        Ok(engine)
    }
    fn step(&mut self) -> Result<()> {
        self.steps = self
            .steps
            .checked_add(1)
            .filter(|v| *v <= self.limits.max_resolution_steps)
            .ok_or_else(|| Error::new(C::WorkLimit, "reader work limit exceeded"))?;
        Ok(())
    }
    fn slot(&mut self, oid: &Oid) -> Result<usize> {
        let mut hash = 2166136261u32;
        for byte in oid {
            hash = (hash ^ u32::from(*byte)).wrapping_mul(16777619);
        }
        let mut slot = hash as usize & (self.slots.len() - 1);
        loop {
            self.step()?;
            let value = self.slots[slot];
            if value == 0 || self.nodes[value as usize - 1].oid == *oid {
                return Ok(slot);
            }
            slot = (slot + 1) & (self.slots.len() - 1);
        }
    }
    fn intern(&mut self, oid: Oid) -> Result<usize> {
        let slot = self.slot(&oid)?;
        if self.slots[slot] != 0 {
            return Ok(self.slots[slot] as usize - 1);
        }
        if self.nodes.len() >= self.limits.max_objects {
            return Err(Error::new(
                C::ObjectCountLimit,
                "visited object limit exceeded",
            ));
        }
        let index = self.nodes.len();
        self.nodes.push(Node {
            oid,
            loc: None,
            meta: None,
            flags: 0,
            missing: false,
        });
        self.slots[slot] = index as u32 + 1;
        Ok(index)
    }
    fn allocate(&mut self, size: usize) -> Result<Vec<u8>> {
        while self.memory.live.saturating_add(size) > self.limits.max_memory_bytes {
            if !self.cache.is_empty() {
                self.evict();
            } else if !self.windows.is_empty() {
                let window = self.windows.remove(0);
                self.memory.drop_vec(window.bytes);
            } else {
                break;
            }
        }
        Ok(self.memory.bytes(size)?)
    }
    fn evict(&mut self) {
        let object = self.cache.remove(0);
        self.cache_bytes -= object.bytes.capacity();
        self.memory.drop_vec(object.bytes);
    }
    fn cache(&mut self, object: Object) {
        let size = object.bytes.capacity();
        if size > self.limits.base_cache_bytes {
            self.memory.drop_vec(object.bytes);
            return;
        }
        while !self.cache.is_empty()
            && (self.cache.len() == CACHE_SLOTS
                || self.cache_bytes + size > self.limits.base_cache_bytes)
        {
            self.evict();
        }
        self.cache_bytes += size;
        self.cache.push(object);
    }
    fn expand(&mut self, size: u64) -> Result<()> {
        self.summary.expanded_bytes = self
            .summary
            .expanded_bytes
            .checked_add(size)
            .filter(|n| *n <= self.limits.max_expanded_bytes)
            .ok_or_else(|| Error::new(C::ExpandedLimit, "expanded work limit exceeded"))?;
        Ok(())
    }
    async fn lookup(&mut self, first: usize) -> Result<()> {
        if self.nodes[first].loc.is_some() || self.nodes[first].missing {
            return Ok(());
        }
        let mut ids = vec![first];
        for id in &self.queue[self.cursor..] {
            let id = *id as usize;
            if ids.len() == LOOKUP_BATCH {
                break;
            }
            if self.nodes[id].loc.is_none() && !self.nodes[id].missing && !ids.contains(&id) {
                ids.push(id);
            }
        }
        let oids = ids.iter().map(|id| hex(self.nodes[*id].oid)).collect();
        let Answer::Lookup(rows) = self.io.request(Request::Lookup { oids }).await else {
            return Err(Error::new(C::InvalidState, "unexpected host response"));
        };
        self.summary.lookup_requests += 1;
        self.summary.lookup_oids += ids.len() as u64;
        for (id, row) in ids.into_iter().zip(rows) {
            if let Some(row) = row {
                if row.offset < 12
                    || row.end_offset <= row.offset
                    || row.end_offset > self.limits.max_compressed_bytes
                {
                    return Err(Error::new(C::HostLookup, "invalid object span"));
                }
                let pack = if let Some(index) =
                    self.packs.iter().position(|pack| pack.id == row.pack_id)
                {
                    index
                } else {
                    if self.packs.len() == MAX_PACKS {
                        return Err(Error::new(C::MetadataLimit, "too many packs"));
                    }
                    self.memory.acquire(row.pack_id.capacity())?;
                    let index = self.packs.len();
                    self.packs.push(Pack {
                        id: row.pack_id,
                        end: 0,
                    });
                    index
                };
                self.packs[pack].end = self.packs[pack].end.max(row.end_offset);
                self.nodes[id].loc = Some(Loc {
                    pack,
                    offset: row.offset,
                    end: row.end_offset,
                    kind: Some(row.kind),
                    exact: true,
                });
            } else {
                self.nodes[id].missing = true;
            }
        }
        Ok(())
    }
    fn enqueue(&mut self, oid: Oid, phase: u8, required: bool) -> Result<()> {
        let id = self.intern(oid)?;
        let node = &mut self.nodes[id];
        if required {
            node.flags |= REQUIRED;
            if node.missing {
                return Err(Error::new(C::MissingObject, "required object is absent"));
            }
        }
        if node.flags & phase == 0 && !(phase == WANT && node.flags & HAVE != 0) {
            node.flags |= phase;
            self.queue.push(id as u32);
        }
        Ok(())
    }
    async fn walk(&mut self, phase: u8) -> Result<()> {
        self.queue.clear();
        self.cursor = 0;
        let roots = if phase == HAVE {
            &self.haves
        } else {
            &self.wants
        };
        let root_ids = roots.clone(); // At most max_objects u32 values; included in FIXED workspace.
        for id in root_ids {
            let oid = self.nodes[id as usize].oid;
            self.enqueue(oid, phase, phase == WANT)?;
        }
        while self.cursor < self.queue.len() {
            self.step()?;
            let first = self.queue[self.cursor] as usize;
            if self.nodes[first].loc.is_none() && !self.nodes[first].missing {
                self.lookup(first).await?;
                let end = (self.cursor + LOOKUP_BATCH).min(self.queue.len());
                self.queue[self.cursor..end].sort_unstable_by_key(|id| {
                    self.nodes[*id as usize]
                        .loc
                        .map(|loc| (loc.pack, loc.offset))
                        .unwrap_or((usize::MAX, u64::MAX))
                });
            }
            let id = self.queue[self.cursor] as usize;
            self.cursor += 1;
            let node = &self.nodes[id];
            if node.missing {
                if node.flags & REQUIRED != 0 {
                    return Err(Error::new(C::MissingObject, "required object is absent"));
                }
                self.summary.unknown_haves += 1;
                continue;
            }
            let loc = node
                .loc
                .ok_or_else(|| Error::new(C::HostLookup, "missing location"))?;
            if loc.kind == Some(Kind::Blob) {
                self.summary.walk_blobs_skipped += 1;
                if phase == WANT {
                    self.output.push(id as u32);
                } else {
                    self.summary.excluded += 1;
                }
                continue;
            }
            self.summary.walk_objects_materialized += 1;
            let object = self.materialize(loc, Some(node.oid)).await?;
            self.nodes[id].meta = Some(object.meta);
            // gitoxide may allocate a continued commit header; budget its growth.
            let parse_budget = if object.kind == Kind::Commit {
                object.bytes.len() * 2
            } else {
                0
            };
            while self.memory.live.saturating_add(parse_budget) > self.limits.max_memory_bytes
                && !self.cache.is_empty()
            {
                self.evict();
            }
            self.memory.acquire(parse_budget)?;
            match object.kind {
                Kind::Commit => {
                    for token in
                        gix_object::CommitRefIter::from_bytes(&object.bytes, gix_hash::Kind::Sha1)
                    {
                        match token.map_err(|_| Error::new(C::InvalidObject, "invalid commit"))? {
                            gix_object::commit::ref_iter::Token::Tree { id }
                            | gix_object::commit::ref_iter::Token::Parent { id } => self.enqueue(
                                id.as_slice()
                                    .try_into()
                                    .map_err(|_| Error::new(C::InvalidObject, "invalid link"))?,
                                phase,
                                true,
                            )?,
                            _ => {}
                        }
                    }
                }
                Kind::Tree => {
                    for entry in
                        gix_object::TreeRefIter::from_bytes(&object.bytes, gix_hash::Kind::Sha1)
                    {
                        let entry =
                            entry.map_err(|_| Error::new(C::InvalidObject, "invalid tree"))?;
                        if !entry.mode.is_commit() {
                            self.enqueue(
                                entry.oid.as_bytes().try_into().map_err(|_| {
                                    Error::new(C::InvalidObject, "invalid tree link")
                                })?,
                                phase,
                                true,
                            )?;
                        }
                    }
                }
                Kind::Tag => {
                    for token in
                        gix_object::TagRefIter::from_bytes(&object.bytes, gix_hash::Kind::Sha1)
                    {
                        if let gix_object::tag::ref_iter::Token::Target { id } =
                            token.map_err(|_| Error::new(C::InvalidObject, "invalid tag"))?
                        {
                            self.enqueue(
                                id.as_slice().try_into().map_err(|_| {
                                    Error::new(C::InvalidObject, "invalid tag link")
                                })?,
                                phase,
                                true,
                            )?;
                        }
                    }
                }
                Kind::Blob => {}
            }
            self.memory.release(parse_budget);
            if phase == WANT {
                self.output.push(id as u32);
            } else {
                self.summary.excluded += 1;
            }
            self.cache(object);
        }
        Ok(())
    }
    async fn run(mut self) -> Result<Summary> {
        self.walk(HAVE).await?;
        self.walk(WANT).await?;
        self.walking = false;
        self.output.sort_unstable_by(|a, b| {
            let left = self.nodes[*a as usize].loc;
            let right = self.nodes[*b as usize].loc;
            match (left, right) {
                (Some(a), Some(b)) => self.packs[a.pack]
                    .id
                    .cmp(&self.packs[b.pack].id)
                    .then(a.offset.cmp(&b.offset)),
                _ => a.cmp(b),
            }
        });
        self.summary.objects = self.output.len();
        if !self.count_only {
            self.write_pack().await?;
        }
        self.summary.peak_tracked_memory = self.memory.peak;
        Ok(self.summary)
    }
}
