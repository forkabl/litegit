pub(crate) mod delta;
mod error;
pub(crate) mod limits;
mod resolve;
pub(crate) mod scan;
mod write;
pub use error::{Error, ErrorCode, Result};
pub use limits::Limits;
use limits::Memory;
use serde::Serialize;

const SCRATCH: usize = 32 * 1024;
const RANGE: usize = 64 * 1024;
const NONE: u32 = u32::MAX;
const CODEC_RESERVATION: usize = 1024 * 1024;
type Oid = [u8; 20];

#[derive(Clone, Copy)]
enum Base {
    None,
    Index(usize),
    Id(Oid),
}
#[derive(Clone)]
struct Entry {
    offset: u64,
    data_offset: u64,
    end: u64,
    size: u64,
    result_size: u64,
    base: Base,
    oid: Oid,
    kind: u8,
    depth: usize,
    resolved: bool,
    crc: u32,
    header_crc: u32,
    first_child: u32,
    next_sibling: u32,
    remaining_children: u32,
    cache_offset: u32,
    cached: bool,
    queued: bool,
    processed: bool,
}
#[derive(Debug, Clone, Copy, Serialize)]
pub struct RangeRequest {
    pub offset: u64,
    pub length: usize,
}
#[derive(Debug, Serialize)]
pub struct Summary {
    pub objects: usize,
    pub commits: usize,
    pub trees: usize,
    pub blobs: usize,
    pub tags: usize,
    pub deltas: usize,
    pub pack_bytes: u64,
    pub pack_checksum: String,
    pub expanded_bytes: u64,
    pub peak_tracked_memory: usize,
    pub range_requests: u64,
    pub range_bytes: u64,
    pub compressed_work_bytes: u64,
    pub lookup_probes: u64,
}
pub struct Output {
    /// Pack-order logical kinds (1..4), with bit 7 set for stored deltas.
    pub object_types: Vec<u8>,
    pub idx: Vec<u8>,
    pub summary: Summary,
}

/// Native and Wasm share this state machine. No filesystem, clocks or host calls.
pub struct Indexer {
    limits: Limits,
    memory: Memory,
    entries: Vec<Entry>,
    lookup: Vec<u32>,
    scan: scan::Scan,
    resolution: resolve::Resolution,
    inflater: gix_zlib::Decompress,
    scratch: Vec<u8>,
    expanded: u64,
    checksum: Oid,
    input_ended: bool,
    failed: bool,
    hash_keys: [u64; 2],
    work_steps: u64,
    lookup_probes: u64,
}
impl Indexer {
    pub fn new(limits: Limits, seed: [u8; 16]) -> Result<Self> {
        limits.validate()?;
        let mut memory = Memory::new(limits.max_memory_bytes);
        memory.acquire(CODEC_RESERVATION)?;
        let scratch = memory.bytes(SCRATCH)?;
        let resolution = resolve::Resolution::new(&mut memory)?;
        Ok(Self {
            limits,
            memory,
            entries: Vec::new(),
            lookup: Vec::new(),
            scan: scan::Scan::new(),
            resolution,
            inflater: gix_zlib::Decompress::default(),
            scratch,
            expanded: 0,
            checksum: [0; 20],
            input_ended: false,
            failed: false,
            hash_keys: [
                u64::from_le_bytes(
                    seed[..8]
                        .try_into()
                        .map_err(|_| Error::new(ErrorCode::InvalidLimits, "invalid seed"))?,
                ),
                u64::from_le_bytes(
                    seed[8..]
                        .try_into()
                        .map_err(|_| Error::new(ErrorCode::InvalidLimits, "invalid seed"))?,
                ),
            ],
            work_steps: 0,
            lookup_probes: 0,
        })
    }
    pub fn push(&mut self, chunk: &[u8]) -> Result<()> {
        self.check_state(!self.input_ended)?;
        let result = self.scan_push(chunk);
        self.failed = result.is_err();
        result
    }
    pub fn end_input(&mut self) -> Result<()> {
        self.check_state(!self.input_ended)?;
        let result = self.scan_end();
        self.failed = result.is_err();
        result
    }
    pub fn next_request(&mut self) -> Result<Option<RangeRequest>> {
        self.check_state(self.input_ended)?;
        let result = self.resolve_next();
        self.failed = result.is_err();
        result
    }
    pub fn provide(&mut self, bytes: &[u8]) -> Result<()> {
        self.check_state(self.input_ended)?;
        let result = self.resolve_provide(bytes);
        self.failed = result.is_err();
        result
    }
    pub fn finish(mut self) -> Result<Output> {
        self.check_state(self.input_ended && self.resolution.done)?;
        self.write_index()
    }
    fn check_state(&self, valid: bool) -> Result<()> {
        if self.failed || !valid {
            return Err(Error::new(
                ErrorCode::InvalidState,
                "invalid or failed indexer state",
            ));
        }
        Ok(())
    }
    fn expand(&mut self, bytes: u64) -> Result<()> {
        let total = self
            .expanded
            .checked_add(bytes)
            .ok_or_else(|| Error::new(ErrorCode::ExpandedLimit, "expanded byte overflow"))?;
        if total > self.limits.max_expanded_bytes {
            return Err(Error::new(
                ErrorCode::ExpandedLimit,
                "expanded work limit exceeded",
            ));
        }
        self.expanded = total;
        Ok(())
    }
    fn step(&mut self) -> Result<()> {
        self.work_steps = self
            .work_steps
            .checked_add(1)
            .filter(|n| *n <= self.limits.max_resolution_steps)
            .ok_or_else(|| Error::new(ErrorCode::WorkLimit, "indexer work limit exceeded"))?;
        Ok(())
    }
    fn oid_slot(&self, oid: &Oid) -> usize {
        use std::hash::Hasher;
        let mut hash =
            siphasher::sip::SipHasher24::new_with_keys(self.hash_keys[0], self.hash_keys[1]);
        hash.write(oid);
        hash.finish() as usize
    }
    fn lookup_oid(&mut self, oid: &Oid) -> Result<Option<usize>> {
        if self.lookup.is_empty() {
            return Ok(None);
        }
        let mut slot = self.oid_slot(oid) & (self.lookup.len() - 1);
        for _ in 0..self.lookup.len() {
            self.step()?;
            self.lookup_probes += 1;
            let value = self.lookup[slot];
            if value == 0 {
                return Ok(None);
            }
            let index = value as usize - 1;
            if self.entries[index].oid == *oid {
                return Ok(Some(index));
            }
            slot = (slot + 1) & (self.lookup.len() - 1);
        }
        Err(Error::new(
            ErrorCode::InvalidState,
            "OID table unexpectedly full",
        ))
    }
    fn insert_oid(&mut self, index: usize) -> Result<()> {
        let oid = self.entries[index].oid;
        let mut slot = self.oid_slot(&oid) & (self.lookup.len() - 1);
        for _ in 0..self.lookup.len() {
            self.step()?;
            self.lookup_probes += 1;
            let value = self.lookup[slot];
            if value == 0 {
                self.lookup[slot] = index as u32 + 1;
                return Ok(());
            }
            let previous = value as usize - 1;
            if self.entries[previous].oid == oid {
                return if previous == index {
                    Ok(())
                } else {
                    Err(Error::new(
                        ErrorCode::DuplicateObject,
                        "object appears twice in pack",
                    ))
                };
            }
            slot = (slot + 1) & (self.lookup.len() - 1);
        }
        Err(Error::new(
            ErrorCode::InvalidState,
            "OID table unexpectedly full",
        ))
    }
    fn kind(code: u8) -> Result<gix_object::Kind> {
        match code {
            1 => Ok(gix_object::Kind::Commit),
            2 => Ok(gix_object::Kind::Tree),
            3 => Ok(gix_object::Kind::Blob),
            4 => Ok(gix_object::Kind::Tag),
            _ => Err(Error::new(
                ErrorCode::InvalidHeader,
                "invalid logical object type",
            )),
        }
    }
}
fn digest(hash: gix_hash::Hasher) -> Result<Oid> {
    let id = hash
        .try_finalize()
        .map_err(|_| Error::new(ErrorCode::HashCollision, "SHA-1 collision detected"))?;
    let mut oid = [0; 20];
    oid.copy_from_slice(id.as_slice());
    Ok(oid)
}
fn object_hash(kind: u8, size: u64) -> Result<gix_hash::Hasher> {
    let mut hash = gix_hash::hasher(gix_hash::Kind::Sha1);
    hash.update(&gix_object::encode::loose_header(
        Indexer::kind(kind)?,
        size,
    ));
    Ok(hash)
}
fn hex(oid: &Oid) -> String {
    gix_hash::ObjectId::from(*oid).to_string()
}
