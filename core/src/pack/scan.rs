use super::{Base, Entry, Error, ErrorCode as C, Indexer, Oid, Result, digest, object_hash};

enum Phase {
    Header,
    Entry,
    Inflate,
    Trailer,
}
pub(super) struct Scan {
    phase: Phase,
    header: [u8; 32],
    used: usize,
    expected: usize,
    pub received: u64,
    offset: u64,
    entry_offset: u64,
    hash: Option<gix_hash::Hasher>,
    object_hash: Option<gix_hash::Hasher>,
    crc: crc32fast::Hasher,
    output: u64,
    prefix: [u8; 20],
    prefix_len: usize,
    trailer: [u8; 20],
    trailer_len: usize,
}
impl Scan {
    pub fn new() -> Self {
        Self {
            phase: Phase::Header,
            header: [0; 32],
            used: 0,
            expected: 0,
            received: 0,
            offset: 0,
            entry_offset: 12,
            hash: Some(gix_hash::hasher(gix_hash::Kind::Sha1)),
            object_hash: None,
            crc: crc32fast::Hasher::new(),
            output: 0,
            prefix: [0; 20],
            prefix_len: 0,
            trailer: [0; 20],
            trailer_len: 0,
        }
    }
}
impl Indexer {
    pub(super) fn scan_push(&mut self, mut data: &[u8]) -> Result<()> {
        self.scan.received = self
            .scan
            .received
            .checked_add(data.len() as u64)
            .filter(|n| *n <= self.limits.max_compressed_bytes)
            .ok_or_else(|| Error::new(C::CompressedLimit, "compressed byte limit exceeded"))?;
        while !data.is_empty() {
            match self.scan.phase {
                Phase::Header => {
                    let n = (12 - self.scan.used).min(data.len());
                    self.scan.header[self.scan.used..self.scan.used + n]
                        .copy_from_slice(&data[..n]);
                    self.scan.used += n;
                    self.consume(&data[..n]);
                    data = &data[n..];
                    if self.scan.used == 12 {
                        self.pack_header()?;
                    }
                }
                Phase::Entry => {
                    if self.scan.used == 0 {
                        self.scan.entry_offset = self.scan.offset;
                    }
                    if self.scan.used >= self.scan.header.len() {
                        return Err(Error::new(C::InvalidHeader, "entry header too long"));
                    }
                    self.scan.header[self.scan.used] = data[0];
                    self.scan.used += 1;
                    self.consume(&data[..1]);
                    data = &data[1..];
                    if header_complete(&self.scan.header[..self.scan.used])? {
                        self.entry_header()?;
                    }
                }
                Phase::Inflate => {
                    let before_in = self.inflater.total_in();
                    let before_out = self.inflater.total_out();
                    let status = self
                        .inflater
                        .decompress(data, &mut self.scratch, gix_zlib::FlushDecompress::None)
                        .map_err(|_| Error::new(C::Zlib, "invalid zlib stream"))?;
                    let used = (self.inflater.total_in() - before_in) as usize;
                    let made = (self.inflater.total_out() - before_out) as usize;
                    self.scan.crc.update(&data[..used]);
                    self.consume(&data[..used]);
                    data = &data[used..];
                    self.scan.output += made as u64;
                    let entry = self
                        .entries
                        .last()
                        .ok_or_else(|| Error::new(C::InvalidState, "no active entry"))?;
                    if self.scan.output > entry.size {
                        return Err(Error::new(
                            C::SizeMismatch,
                            "zlib output exceeds declared size",
                        ));
                    }
                    if let Some(hash) = self.scan.object_hash.as_mut() {
                        hash.update(&self.scratch[..made]);
                    } else {
                        let n = made.min(20 - self.scan.prefix_len);
                        self.scan.prefix[self.scan.prefix_len..self.scan.prefix_len + n]
                            .copy_from_slice(&self.scratch[..n]);
                        self.scan.prefix_len += n;
                    }
                    if matches!(status, gix_zlib::Status::StreamEnd) {
                        self.entry_end()?;
                    } else if used == 0 && made == 0 {
                        return Err(Error::new(C::Zlib, "zlib decoder stalled"));
                    }
                }
                Phase::Trailer => {
                    let n = (20 - self.scan.trailer_len).min(data.len());
                    if n == 0 {
                        return Err(Error::new(
                            C::ObjectCountMismatch,
                            "bytes remain after declared objects and trailer",
                        ));
                    }
                    self.scan.trailer[self.scan.trailer_len..self.scan.trailer_len + n]
                        .copy_from_slice(&data[..n]);
                    self.scan.trailer_len += n;
                    data = &data[n..];
                }
            }
        }
        Ok(())
    }
    fn consume(&mut self, bytes: &[u8]) {
        if let Some(hash) = self.scan.hash.as_mut() {
            hash.update(bytes);
        }
        self.scan.offset += bytes.len() as u64;
    }
    fn pack_header(&mut self) -> Result<()> {
        if &self.scan.header[..4] != b"PACK" {
            return Err(Error::new(C::InvalidHeader, "invalid PACK signature"));
        }
        if self.scan.header[4..8] != [0, 0, 0, 2] {
            return Err(Error::new(
                C::UnsupportedVersion,
                "only pack version 2 is supported",
            ));
        }
        let mut header = [0; 12];
        header.copy_from_slice(&self.scan.header[..12]);
        let (_, count) = gix_pack::data::header::decode(&header)
            .map_err(|_| Error::new(C::InvalidHeader, "invalid pack header"))?;
        let count = count as usize;
        if count > self.limits.max_objects {
            return Err(Error::new(
                C::ObjectCountLimit,
                "object count limit exceeded",
            ));
        }
        let slots = count
            .checked_mul(2)
            .and_then(|v| v.max(2).checked_next_power_of_two())
            .ok_or_else(|| Error::new(C::MetadataLimit, "metadata count overflow"))?;
        // Include future index-sort storage and resolver path/cache metadata before allocating.
        let metadata = count
            .checked_mul(size_of::<Entry>() + 3 * size_of::<u32>())
            .and_then(|v| {
                slots
                    .checked_mul(size_of::<u32>())
                    .and_then(|n| v.checked_add(n))
            })
            .and_then(|v| v.checked_add(self.resolution.metadata_bytes()))
            .ok_or_else(|| Error::new(C::MetadataLimit, "metadata size overflow"))?;
        if metadata > self.limits.max_metadata_bytes {
            return Err(Error::new(C::MetadataLimit, "metadata limit exceeded"));
        }
        self.entries = self.memory.reserve(count)?;
        self.lookup = self.memory.reserve(slots)?;
        self.lookup.resize(slots, 0);
        self.scan.expected = count;
        self.scan.used = 0;
        self.scan.phase = if count == 0 {
            Phase::Trailer
        } else {
            Phase::Entry
        };
        Ok(())
    }
    fn entry_header(&mut self) -> Result<()> {
        let raw = &self.scan.header[..self.scan.used];
        let parsed =
            gix_pack::data::Entry::from_bytes(raw, self.scan.entry_offset, gix_hash::Kind::Sha1)
                .map_err(|_| Error::new(C::InvalidHeader, "invalid pack entry header"))?;
        if parsed.decompressed_size > self.limits.max_object_bytes as u64 {
            return Err(Error::new(
                C::ObjectTooLarge,
                "declared object/delta program exceeds limit",
            ));
        }
        use gix_pack::data::entry::Header::*;
        let (base, kind) = match parsed.header {
            Commit => (Base::None, 1),
            Tree => (Base::None, 2),
            Blob => (Base::None, 3),
            Tag => (Base::None, 4),
            OfsDelta { base_distance } => {
                let offset = self
                    .scan
                    .entry_offset
                    .checked_sub(base_distance)
                    .filter(|o| *o >= 12 && *o < self.scan.entry_offset)
                    .ok_or_else(|| {
                        Error::new(C::InvalidOffset, "OFS_DELTA base outside earlier entries")
                    })?;
                let index = self
                    .entries
                    .binary_search_by_key(&offset, |e| e.offset)
                    .map_err(|_| {
                        Error::new(
                            C::InvalidOffset,
                            "OFS_DELTA does not name an entry boundary",
                        )
                    })?;
                (Base::Index(index), 0)
            }
            RefDelta { base_id } => {
                let mut oid: Oid = [0; 20];
                oid.copy_from_slice(base_id.as_slice());
                (Base::Id(oid), 0)
            }
        };
        let crc = crc32fast::hash(raw);
        self.expand(parsed.decompressed_size)?;
        self.entries.push(Entry {
            offset: self.scan.entry_offset,
            data_offset: parsed.data_offset,
            end: 0,
            size: parsed.decompressed_size,
            result_size: parsed.decompressed_size,
            base,
            oid: [0; 20],
            kind,
            depth: 0,
            resolved: false,
            crc: 0,
            header_crc: crc,
            first_child: super::NONE,
            next_sibling: super::NONE,
            remaining_children: 0,
            cache_offset: 0,
            cached: false,
            queued: false,
            processed: false,
        });
        self.scan.crc = crc32fast::Hasher::new_with_initial(crc);
        self.scan.object_hash = if kind != 0 {
            Some(object_hash(kind, parsed.decompressed_size)?)
        } else {
            None
        };
        self.scan.output = 0;
        self.scan.prefix_len = 0;
        self.scan.used = 0;
        self.inflater.reset();
        self.scan.phase = Phase::Inflate;
        Ok(())
    }
    fn entry_end(&mut self) -> Result<()> {
        let index = self.entries.len() - 1;
        let entry = &mut self.entries[index];
        if self.scan.output != entry.size {
            return Err(Error::new(
                C::SizeMismatch,
                "zlib output differs from declared size",
            ));
        }
        entry.end = self.scan.offset;
        entry.crc = self.scan.crc.clone().finalize();
        if let Some(hash) = self.scan.object_hash.take() {
            entry.oid = digest(hash)?;
            entry.resolved = true;
            self.insert_oid(index)?;
        } else {
            let (_, size, _) = super::delta::sizes(&self.scan.prefix[..self.scan.prefix_len])?;
            if size > self.limits.max_delta_result_bytes as u64 {
                return Err(Error::new(
                    C::DeltaResultLimit,
                    "delta result exceeds limit",
                ));
            }
            entry.result_size = size;
        }
        self.scan.phase = if self.entries.len() == self.scan.expected {
            Phase::Trailer
        } else {
            Phase::Entry
        };
        Ok(())
    }
    pub(super) fn scan_end(&mut self) -> Result<()> {
        if !matches!(self.scan.phase, Phase::Trailer) || self.scan.trailer_len != 20 {
            return Err(Error::new(
                C::Truncated,
                "pack ended before objects/trailer completed",
            ));
        }
        let hash = self
            .scan
            .hash
            .take()
            .ok_or_else(|| Error::new(C::InvalidState, "pack hash already finalized"))?;
        let actual = digest(hash)?;
        if actual != self.scan.trailer {
            return Err(Error::new(C::PackChecksum, "pack trailer SHA-1 mismatch"));
        }
        self.resolution.unresolved = self.entries.iter().filter(|e| !e.resolved).count();
        self.prepare_resolution()?;
        self.checksum = actual;
        self.input_ended = true;
        Ok(())
    }
}

// Determine framing before calling gitoxide; reject overflowing fields, including
// shifts whose high bits would be lost even though checked_shl accepts the shift.
pub(crate) fn header_complete(bytes: &[u8]) -> Result<bool> {
    let kind = (bytes[0] >> 4) & 7;
    if !matches!(kind, 1..=4 | 6 | 7) {
        return Err(Error::new(C::InvalidHeader, "reserved pack type"));
    }
    let mut pos = 1;
    let mut byte = bytes[0];
    let mut shift = 4;
    while byte & 128 != 0 {
        let Some(next) = bytes.get(pos) else {
            return Ok(false);
        };
        byte = *next;
        pos += 1;
        if shift >= 64 || u64::from(byte & 127) > u64::MAX >> shift {
            return Err(Error::new(C::InvalidHeader, "entry size overflow"));
        }
        shift += 7;
    }
    if kind == 7 {
        return Ok(bytes.len() >= pos + 20);
    }
    if kind == 6 {
        let Some(first) = bytes.get(pos) else {
            return Ok(false);
        };
        byte = *first;
        let mut value = u64::from(byte & 127);
        pos += 1;
        while byte & 128 != 0 {
            let Some(next) = bytes.get(pos) else {
                return Ok(false);
            };
            byte = *next;
            pos += 1;
            value = value
                .checked_add(1)
                .and_then(|n| n.checked_mul(128))
                .and_then(|n| n.checked_add(u64::from(byte & 127)))
                .ok_or_else(|| Error::new(C::InvalidHeader, "base distance overflow"))?;
        }
    }
    Ok(true)
}
