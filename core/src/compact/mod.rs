//! Merges stored packs into one without inflating or recompressing: entry
//! bytes are copied, OFS_DELTA distances rewritten, CRC32s recomputed, and
//! objects present in several packs kept once. A host answers range reads and
//! drains the merged pack as it is produced.
mod error;
mod idx;
mod wasm;

use error::ErrorCode as C;
pub use error::{Error, ErrorCode, Result};
use serde::{Deserialize, Serialize};

type Oid = [u8; 20];
const MAX_HEADER: usize = 32;
const NONE: u32 = u32::MAX;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct Limits {
    pub max_packs: usize,
    pub max_delta_depth: u32,
    pub max_objects: usize,
    pub max_unique_objects: usize,
    /// Largest range the merger requests at once.
    pub read_window_bytes: usize,
    /// Output bytes the host may leave undrained before the next request.
    pub max_pending_output_bytes: usize,
    pub max_output_bytes: u64,
    /// Budget for per-object metadata, sort order, and the output idx.
    pub max_metadata_bytes: usize,
}
impl Default for Limits {
    fn default() -> Self {
        Self {
            max_packs: 1024,
            max_delta_depth: 128,
            max_objects: 500_000,
            max_unique_objects: 100_000,
            read_window_bytes: 4 << 20,
            max_pending_output_bytes: 8 << 20,
            max_output_bytes: (1 << 31) - 1,
            max_metadata_bytes: 40 << 20,
        }
    }
}
impl Limits {
    fn validate(&self) -> Result<()> {
        let ok = (1..=128).contains(&self.max_delta_depth)
            && (1..=4096).contains(&self.max_packs)
            && (1..=2_000_000).contains(&self.max_objects)
            && (1..=2_000_000).contains(&self.max_unique_objects)
            && (64 << 10..=16 << 20).contains(&self.read_window_bytes)
            && self.max_pending_output_bytes >= self.read_window_bytes + MAX_HEADER
            && self.max_pending_output_bytes <= 32 << 20
            && (32..=(1 << 31) - 1).contains(&self.max_output_bytes)
            && (1..=48 << 20).contains(&self.max_metadata_bytes);
        if ok {
            Ok(())
        } else {
            Err(Error::new(C::InvalidLimits, "limits are out of range"))
        }
    }
}

/// One host read: `length` bytes at `offset` of source pack `pack`.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct RangeRequest {
    pub pack: usize,
    pub offset: u64,
    pub length: usize,
}

#[derive(Debug, Default, Serialize)]
pub struct Summary {
    pub packs: usize,
    pub input_objects: usize,
    pub objects: usize,
    pub duplicates_dropped: usize,
    pub input_bytes: u64,
    pub output_bytes: u64,
    pub bytes_read: u64,
    pub range_requests: u64,
    pub ofs_deltas: usize,
    /// OFS_DELTAs whose base copy was dropped and now point to the kept copy.
    pub ofs_rebased: usize,
    pub ref_deltas: usize,
    pub ofs_to_ref: usize,
    pub metadata_bytes: usize,
    pub max_delta_depth: u32,
    pub pack_checksum: String,
}
pub struct Output {
    /// Final merged-pack bytes not yet drained, ending with the trailer.
    pub tail: Vec<u8>,
    pub idx: Vec<u8>,
    pub summary: Summary,
}

// Per source object. `kept` is the index of the record whose copy is written:
// itself, or the shallowest copy of the same object.
#[derive(Clone)]
struct Record {
    oid: Oid,
    offset: u32,
    end: u32,
    crc: u32,
    kept: u32,
    new_offset: u32,
    new_crc: u32,
    base: u32,
    pack: u32,
    depth: u32,
}
const RECORD_BYTES: usize = std::mem::size_of::<Record>();

struct Pack {
    // Records of this pack occupy `first..first + count`, sorted by offset.
    first: usize,
    count: usize,
}

// Progress through the current entry.
struct Cursor {
    pack: usize,
    record: usize,
    done: u32,
    header: [u8; MAX_HEADER],
    header_len: usize,
    in_data: bool,
    source_crc: crc32fast::Hasher,
    output_crc: crc32fast::Hasher,
}

/// Host-driven merger. Add every source with `add_pack`, then loop:
/// `next_request` (None when all input is consumed), `provide` the bytes, and
/// drain `take_output`. `finish` returns the remaining bytes and the idx.
pub struct Merger {
    limits: Limits,
    packs: Vec<Pack>,
    records: Vec<Record>,
    order: Vec<u32>,
    sealed: bool,
    prepared: bool,
    header_next: usize,
    header_end: usize,
    failed: bool,
    cursor: Option<Cursor>,
    pending: Option<RangeRequest>,
    output: Vec<u8>,
    hash: Option<gix_hash::Hasher>,
    written: u64,
    summary: Summary,
}

impl Merger {
    pub fn new(limits: Limits) -> Result<Self> {
        limits.validate()?;
        Ok(Self {
            limits,
            packs: Vec::new(),
            records: Vec::new(),
            order: Vec::new(),
            sealed: false,
            prepared: false,
            header_next: 0,
            header_end: 0,
            failed: false,
            cursor: None,
            pending: None,
            output: Vec::new(),
            hash: Some(gix_hash::hasher(gix_hash::Kind::Sha1)),
            written: 0,
            summary: Summary::default(),
        })
    }

    /// Adds a source pack by its total size and idx v2 bytes. Packs are
    /// emitted in source order; shallowest duplicate representations win.
    pub fn add_pack(&mut self, size: u64, idx_bytes: &[u8]) -> Result<()> {
        self.guard(!self.sealed)?;
        let result = self.add(size, idx_bytes);
        self.failed = result.is_err();
        result
    }
    pub fn next_request(&mut self) -> Result<Option<RangeRequest>> {
        self.guard(true)?;
        let result = self.advance();
        self.failed = result.is_err();
        result
    }
    pub fn provide(&mut self, bytes: &[u8]) -> Result<()> {
        self.guard(self.sealed)?;
        let result = self.accept(bytes);
        self.failed = result.is_err();
        result
    }
    /// Merged pack bytes produced so far. Drain after every `provide`.
    pub fn take_output(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.output)
    }
    pub fn finish(mut self) -> Result<Output> {
        self.guard(self.prepared && self.cursor.is_none() && self.pending.is_none())?;
        let hash = self
            .hash
            .take()
            .ok_or_else(|| Error::new(C::InvalidState, "pack hash already finalized"))?;
        let checksum = digest(hash)?;
        self.output.extend_from_slice(&checksum);
        self.written += 20;
        let entries: Vec<(Oid, u32, u32)> = self
            .order
            .iter()
            .filter(|&&i| self.records[i as usize].kept == i)
            .map(|&i| {
                let r = &self.records[i as usize];
                (r.oid, r.new_offset, r.new_crc)
            })
            .collect();
        let idx = idx::write(&entries, &checksum)?;
        self.summary.output_bytes = self.written;
        self.summary.pack_checksum = checksum.iter().map(|b| format!("{b:02x}")).collect();
        Ok(Output {
            tail: std::mem::take(&mut self.output),
            idx,
            summary: self.summary,
        })
    }

    fn guard(&self, valid: bool) -> Result<()> {
        if self.failed || !valid {
            return Err(Error::new(
                C::InvalidState,
                "invalid or failed merger state",
            ));
        }
        Ok(())
    }

    fn metadata_bytes(objects: usize) -> Option<usize> {
        // Records, the oid sort order, and the output idx (28 bytes per object).
        objects.checked_mul(RECORD_BYTES + 4 + 28 + 28 + 4)
    }

    fn add(&mut self, size: u64, idx_bytes: &[u8]) -> Result<()> {
        if self.packs.len() == self.limits.max_packs {
            return Err(Error::new(C::TooManyPacks, "too many source packs"));
        }
        // Validate the idx header count before parsing allocates.
        let count = if idx_bytes.len() >= 1032 {
            u32::from_be_bytes([
                idx_bytes[1028],
                idx_bytes[1029],
                idx_bytes[1030],
                idx_bytes[1031],
            ]) as usize
        } else {
            0
        };
        let objects = self.records.len().saturating_add(count);
        if objects > self.limits.max_objects {
            return Err(Error::new(
                C::ObjectCountLimit,
                "object count limit exceeded",
            ));
        }
        if Self::metadata_bytes(objects).is_none_or(|n| n > self.limits.max_metadata_bytes) {
            return Err(Error::new(C::MemoryLimit, "metadata limit exceeded"));
        }
        let mut entries = idx::parse(idx_bytes, size)?;
        entries.sort_unstable_by_key(|e| e.offset);
        let first = self.records.len();
        let pack_end = (size - 20) as u32;
        self.records
            .try_reserve_exact(entries.len())
            .map_err(|_| Error::new(C::MemoryLimit, "record allocation failed"))?;
        for (i, entry) in entries.iter().enumerate() {
            let end = entries.get(i + 1).map_or(pack_end, |next| next.offset);
            if end <= entry.offset {
                return Err(Error::new(C::InvalidIndex, "duplicate offsets in idx"));
            }
            self.records.push(Record {
                oid: entry.oid,
                offset: entry.offset,
                end,
                crc: entry.crc,
                kept: NONE,
                new_offset: NONE,
                new_crc: 0,
                base: NONE,
                pack: self.packs.len() as u32,
                depth: 0,
            });
        }
        self.packs.push(Pack {
            first,
            count: entries.len(),
        });
        self.summary.input_bytes += size;
        Ok(())
    }

    /// Checks unique-object admission before any host reads or output bytes.
    pub fn seal(&mut self) -> Result<usize> {
        self.guard(true)?;
        if !self.sealed {
            let result = self.seal_inner();
            self.failed = result.is_err();
            result?;
        }
        Ok(self.summary.objects)
    }
    fn seal_inner(&mut self) -> Result<()> {
        self.sealed = true;
        let mut order: Vec<u32> = (0..self.records.len() as u32).collect();
        // Records are already in pack order, so the index breaks ties.
        order.sort_unstable_by(|&a, &b| {
            self.records[a as usize]
                .oid
                .cmp(&self.records[b as usize].oid)
                .then(a.cmp(&b))
        });
        let mut keeper = NONE;
        let mut kept = 0usize;
        for (n, &i) in order.iter().enumerate() {
            let same =
                n > 0 && self.records[order[n - 1] as usize].oid == self.records[i as usize].oid;
            if !same {
                keeper = i;
                kept += 1;
            }
            self.records[i as usize].kept = keeper;
        }
        if kept > self.limits.max_unique_objects {
            return Err(Error::new(
                C::ObjectCountLimit,
                "unique object limit exceeded",
            ));
        }
        self.order = order;
        self.summary.packs = self.packs.len();
        self.summary.input_objects = self.records.len();
        self.summary.objects = kept;
        self.summary.duplicates_dropped = self.records.len() - kept;
        self.summary.metadata_bytes = Self::metadata_bytes(self.records.len()).unwrap_or(0);
        Ok(())
    }

    fn prepare(&mut self) -> Result<()> {
        self.verify_depth(false)?;
        let mut start = 0;
        while start < self.order.len() {
            let oid = self.records[self.order[start] as usize].oid;
            let mut end = start + 1;
            while end < self.order.len() && self.records[self.order[end] as usize].oid == oid {
                end += 1;
            }
            let keeper = *self.order[start..end]
                .iter()
                .min_by_key(|&&i| (self.records[i as usize].depth, i))
                .ok_or_else(|| Error::new(C::InvalidState, "empty oid group"))?;
            for &i in &self.order[start..end] {
                self.records[i as usize].kept = keeper;
            }
            start = end;
        }
        for i in 0..self.records.len() {
            let base = self.records[i].base;
            if self.records[i].kept as usize == i && base != NONE {
                self.records[i].base = self.records[base as usize].kept;
            }
        }
        self.verify_depth(true)?;
        let mut header = Vec::with_capacity(12);
        header.extend_from_slice(b"PACK\0\0\0\x02");
        header.extend_from_slice(&(self.summary.objects as u32).to_be_bytes());
        self.emit(&header)?;
        self.cursor = self.next_cursor(0, 0);
        self.prepared = true;
        Ok(())
    }

    fn preflight_request(&mut self) -> Result<Option<RangeRequest>> {
        let Some(first) = self.records.get(self.header_next) else {
            return Ok(None);
        };
        let start = first.offset;
        let pack = first.pack;
        let mut end = first.offset + (first.end - first.offset).min(MAX_HEADER as u32);
        let mut next = self.header_next + 1;
        while let Some(r) = self.records.get(next) {
            let header_end = r.offset + (r.end - r.offset).min(MAX_HEADER as u32);
            if r.pack != pack || header_end - start > self.limits.read_window_bytes as u32 {
                break;
            }
            end = header_end;
            next += 1;
        }
        self.header_end = next;
        let request = RangeRequest {
            pack: pack as usize,
            offset: start as u64,
            length: (end - start) as usize,
        };
        self.pending = Some(request);
        Ok(Some(request))
    }

    // The next kept record at or after (`pack`, `record`).
    fn next_cursor(&self, mut pack: usize, mut record: usize) -> Option<Cursor> {
        while pack < self.packs.len() {
            let p = &self.packs[pack];
            while record < p.first + p.count {
                if self.records[record].kept as usize == record {
                    return Some(Cursor {
                        pack,
                        record,
                        done: 0,
                        header: [0; MAX_HEADER],
                        header_len: 0,
                        in_data: false,
                        source_crc: crc32fast::Hasher::new(),
                        output_crc: crc32fast::Hasher::new(),
                    });
                }
                record += 1;
            }
            pack += 1;
            record = self.packs.get(pack).map_or(0, |p| p.first);
        }
        None
    }

    fn advance(&mut self) -> Result<Option<RangeRequest>> {
        if !self.sealed {
            self.seal()?;
        }
        if let Some(request) = self.pending {
            return Ok(Some(request));
        }
        if !self.prepared {
            if let Some(request) = self.preflight_request()? {
                return Ok(Some(request));
            }
            self.prepare()?;
        }
        if self.output.len() > self.limits.max_pending_output_bytes {
            return Err(Error::new(C::InvalidState, "merged output was not drained"));
        }
        let Some(cursor) = &self.cursor else {
            return Ok(None);
        };
        let pack = &self.packs[cursor.pack];
        let start = self.records[cursor.record].offset + cursor.done;
        // Coalesce consecutive kept entries; they are contiguous in the pack.
        let mut end = self.records[cursor.record].end;
        let mut next = cursor.record + 1;
        while next < pack.first + pack.count
            && self.records[next].kept as usize == next
            && (end - start) < self.limits.read_window_bytes as u32
        {
            end = self.records[next].end;
            next += 1;
        }
        let length = ((end - start) as usize).min(self.limits.read_window_bytes);
        let request = RangeRequest {
            pack: cursor.pack,
            offset: u64::from(start),
            length,
        };
        self.pending = Some(request);
        Ok(Some(request))
    }

    fn accept(&mut self, bytes: &[u8]) -> Result<()> {
        let request = self
            .pending
            .take()
            .ok_or_else(|| Error::new(C::HostRange, "no range is pending"))?;
        if bytes.len() != request.length {
            return Err(Error::new(
                C::HostRange,
                "range length differs from the request",
            ));
        }
        self.summary.range_requests += 1;
        self.summary.bytes_read += bytes.len() as u64;
        if !self.prepared {
            for i in self.header_next..self.header_end {
                let r = &self.records[i];
                let offset = (u64::from(r.offset) - request.offset) as usize;
                let length = (r.end - r.offset).min(MAX_HEADER as u32) as usize;
                let (_, _, base) = self
                    .parse_header(i, &bytes[offset..offset + length])?
                    .ok_or_else(|| Error::new(C::InvalidPack, "truncated entry header"))?;
                self.records[i].base = base;
            }
            self.header_next = self.header_end;
            return Ok(());
        }
        let mut rest = bytes;
        while !rest.is_empty() {
            let mut cursor = self
                .cursor
                .take()
                .ok_or_else(|| Error::new(C::HostRange, "range extends past the merge"))?;
            let record = self.records[cursor.record].clone();
            let remaining = (record.end - record.offset - cursor.done) as usize;
            let take = remaining.min(rest.len());
            if cursor.done == 0 && !cursor.in_data && cursor.header_len == 0 {
                let position = u32::try_from(self.written)
                    .ok()
                    .filter(|p| u64::from(*p) <= self.limits.max_output_bytes)
                    .ok_or_else(|| Error::new(C::OutputTooLarge, "merged pack is too large"))?;
                self.records[cursor.record].new_offset = position;
            }
            self.copy(&mut cursor, &rest[..take])?;
            cursor.done += take as u32;
            rest = &rest[take..];
            if cursor.done as usize == (record.end - record.offset) as usize {
                if !cursor.in_data {
                    return Err(Error::new(C::InvalidPack, "entry ends inside its header"));
                }
                if cursor.source_crc.clone().finalize() != record.crc {
                    return Err(Error::new(
                        C::CrcMismatch,
                        "source entry bytes do not match their idx CRC32",
                    ));
                }
                self.records[cursor.record].new_crc = cursor.output_crc.clone().finalize();
                self.cursor = self.next_cursor(cursor.pack, cursor.record + 1);
            } else {
                self.cursor = Some(cursor);
            }
        }
        Ok(())
    }

    // Copies part of an entry: the header is buffered until complete and
    // rewritten for OFS_DELTA; data bytes pass through unchanged.
    fn copy(&mut self, cursor: &mut Cursor, mut bytes: &[u8]) -> Result<()> {
        cursor.source_crc.update(bytes);
        while !cursor.in_data && !bytes.is_empty() {
            if cursor.header_len == MAX_HEADER {
                return Err(Error::new(C::InvalidPack, "entry header too long"));
            }
            cursor.header[cursor.header_len] = bytes[0];
            cursor.header_len += 1;
            bytes = &bytes[1..];
            if let Some(header) = self.rewrite_header(cursor)? {
                cursor.output_crc.update(&header);
                self.emit(&header)?;
                cursor.in_data = true;
            }
        }
        if !bytes.is_empty() {
            cursor.output_crc.update(bytes);
            self.emit(bytes)?;
        }
        Ok(())
    }

    // Returns (type, size-prefix length, source base index), without inflating.
    fn parse_header(&self, index: usize, bytes: &[u8]) -> Result<Option<(u8, usize, u32)>> {
        let kind = (bytes[0] >> 4) & 7;
        if !matches!(kind, 1..=4 | 6 | 7) {
            return Err(Error::new(C::InvalidPack, "invalid entry type"));
        }
        let mut pos = 1;
        let mut byte = bytes[0];
        while byte & 0x80 != 0 {
            let Some(&next) = bytes.get(pos) else {
                return Ok(None);
            };
            byte = next;
            pos += 1;
        }
        let prefix = pos;
        let r = &self.records[index];
        let base = match kind {
            7 => {
                let Some(id) = bytes.get(pos..pos + 20) else {
                    return Ok(None);
                };
                let mut oid = [0; 20];
                oid.copy_from_slice(id);
                let start = self
                    .order
                    .partition_point(|&i| self.records[i as usize].oid < oid);
                let found = self.order[start..]
                    .iter()
                    .take_while(|&&i| self.records[i as usize].oid == oid)
                    .find(|&&i| self.records[i as usize].pack == r.pack)
                    .ok_or_else(|| {
                        Error::new(C::InvalidPack, "REF_DELTA base absent from source")
                    })?;
                *found
            }
            6 => {
                let Some(&first) = bytes.get(pos) else {
                    return Ok(None);
                };
                let mut byte = first;
                let mut distance = u64::from(byte & 0x7f);
                pos += 1;
                while byte & 0x80 != 0 {
                    let Some(&next) = bytes.get(pos) else {
                        return Ok(None);
                    };
                    byte = next;
                    pos += 1;
                    distance = distance
                        .checked_add(1)
                        .and_then(|d| d.checked_mul(128))
                        .map(|d| d + u64::from(byte & 0x7f))
                        .ok_or_else(|| Error::new(C::InvalidPack, "base distance overflow"))?;
                }
                let offset = u64::from(r.offset)
                    .checked_sub(distance)
                    .filter(|_| distance > 0)
                    .ok_or_else(|| Error::new(C::InvalidPack, "OFS_DELTA before pack"))?;
                let p = &self.packs[r.pack as usize];
                (p.first
                    + self.records[p.first..p.first + p.count]
                        .binary_search_by_key(&offset, |r| u64::from(r.offset))
                        .map_err(|_| {
                            Error::new(C::InvalidPack, "OFS_DELTA base is not an entry")
                        })?) as u32
            }
            _ => NONE,
        };
        Ok(Some((kind, prefix, base)))
    }

    fn rewrite_header(&mut self, cursor: &Cursor) -> Result<Option<Vec<u8>>> {
        let bytes = &cursor.header[..cursor.header_len];
        let Some((kind, prefix, source_base)) = self.parse_header(cursor.record, bytes)? else {
            return Ok(None);
        };
        let base = if source_base == NONE {
            NONE
        } else {
            self.records[source_base as usize].kept
        };
        let r = &self.records[cursor.record];
        if r.base != base {
            return Err(Error::new(
                C::InvalidPack,
                "entry base changed after preflight",
            ));
        }
        let depth = if base == NONE {
            0
        } else {
            self.records[base as usize].depth + 1
        };
        if depth > self.limits.max_delta_depth || depth != r.depth {
            return Err(Error::new(
                C::DepthLimit,
                "streamed delta depth exceeds admission",
            ));
        }
        match kind {
            7 => {
                self.summary.ref_deltas += 1;
                Ok(Some(bytes.to_vec()))
            }
            6 => {
                let kept = &self.records[base as usize];
                let mut header = bytes[..prefix].to_vec();
                if kept.new_offset == NONE || kept.new_offset >= r.new_offset {
                    // A shallower base can occur later. Forward REF deltas are
                    // valid and preserve the compressed delta program verbatim.
                    header[0] = (header[0] & 0x8f) | 0x70;
                    header.extend_from_slice(&kept.oid);
                    self.summary.ref_deltas += 1;
                    self.summary.ofs_to_ref += 1;
                } else {
                    encode_distance(u64::from(r.new_offset - kept.new_offset), &mut header);
                    self.summary.ofs_deltas += 1;
                    if base != source_base {
                        self.summary.ofs_rebased += 1;
                    }
                }
                Ok(Some(header))
            }
            _ => Ok(Some(bytes.to_vec())),
        }
    }

    // Duplicate selection can redirect a base to another representation. Check
    // that resulting graph without inflating any payload or recompressing it.
    fn verify_depth(&mut self, kept_only: bool) -> Result<()> {
        let mut depths = vec![0u32; self.records.len()];
        let mut path = Vec::with_capacity(self.limits.max_delta_depth as usize + 2);
        for i in 0..self.records.len() {
            if kept_only && self.records[i].kept as usize != i {
                continue;
            }
            let mut at = i;
            while depths[at] == 0 {
                if path.contains(&at) {
                    return Err(Error::new(C::Cycle, "merged delta cycle"));
                }
                if path.len() > self.limits.max_delta_depth as usize {
                    return Err(Error::new(
                        C::DepthLimit,
                        "merged delta chain exceeds limit",
                    ));
                }
                path.push(at);
                let base = self.records[at].base;
                if base == NONE {
                    break;
                }
                at = base as usize;
            }
            while let Some(index) = path.pop() {
                let base = self.records[index].base;
                let depth = if base == NONE {
                    1
                } else {
                    depths[base as usize]
                        .checked_add(1)
                        .ok_or_else(|| Error::new(C::DepthLimit, "depth overflow"))?
                };
                if depth - 1 > self.limits.max_delta_depth {
                    return Err(Error::new(
                        C::DepthLimit,
                        "merged delta chain exceeds limit",
                    ));
                }
                depths[index] = depth;
                if kept_only {
                    self.summary.max_delta_depth = self.summary.max_delta_depth.max(depth - 1);
                }
                self.records[index].depth = depth - 1;
            }
        }
        Ok(())
    }

    fn emit(&mut self, bytes: &[u8]) -> Result<()> {
        self.written += bytes.len() as u64;
        if self.written + 20 > self.limits.max_output_bytes {
            return Err(Error::new(C::OutputTooLarge, "merged pack is too large"));
        }
        if let Some(hash) = self.hash.as_mut() {
            hash.update(bytes);
        }
        self.output.extend_from_slice(bytes);
        Ok(())
    }
}

// Git's OFS_DELTA distance encoding: big-endian 7-bit groups, each
// continuation group offset by one.
fn encode_distance(mut distance: u64, out: &mut Vec<u8>) {
    let mut bytes = [0u8; 10];
    let mut at = bytes.len() - 1;
    bytes[at] = (distance & 0x7f) as u8;
    distance >>= 7;
    while distance != 0 {
        distance -= 1;
        at -= 1;
        bytes[at] = 0x80 | (distance & 0x7f) as u8;
        distance >>= 7;
    }
    out.extend_from_slice(&bytes[at..]);
}

fn digest(hash: gix_hash::Hasher) -> Result<Oid> {
    let id = hash
        .try_finalize()
        .map_err(|_| Error::new(C::HashCollision, "SHA-1 collision detected"))?;
    let mut oid = [0; 20];
    oid.copy_from_slice(id.as_slice());
    Ok(oid)
}
