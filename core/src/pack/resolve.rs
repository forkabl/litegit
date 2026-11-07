use super::{
    Base, CACHE_SLOTS, Error, ErrorCode as C, Indexer, Limits, Memory, RANGE, RangeRequest, Result,
    delta, digest, object_hash,
};

struct Cached {
    index: usize,
    bytes: Vec<u8>,
}
struct Load {
    index: usize,
    offset: u64,
    bytes: Vec<u8>,
    written: usize,
    crc: crc32fast::Hasher,
}
pub(super) struct Resolution {
    pub done: bool,
    pub unresolved: usize,
    path: Vec<usize>,
    cache: Vec<Cached>,
    cache_bytes: usize,
    current: Vec<u8>,
    current_index: Option<usize>,
    load: Option<Load>,
    cursor: usize,
    progress: bool,
    steps: u64,
    pub requests: u64,
    pub range_bytes: u64,
    window: Vec<u8>,
    window_offset: u64,
    window_len: usize,
    pending: Option<RangeRequest>,
}
impl Resolution {
    pub fn new(limits: &Limits, memory: &mut Memory) -> Result<Self> {
        let metadata =
            (limits.max_delta_depth + 1) * size_of::<usize>() + CACHE_SLOTS * size_of::<Cached>();
        if metadata > limits.max_metadata_bytes {
            return Err(Error::new(
                C::MetadataLimit,
                "resolver metadata limit exceeded",
            ));
        }
        Ok(Self {
            done: false,
            unresolved: 0,
            path: memory.reserve(limits.max_delta_depth + 1)?,
            cache: memory.reserve(CACHE_SLOTS)?,
            cache_bytes: 0,
            current: Vec::new(),
            current_index: None,
            load: None,
            cursor: 0,
            progress: false,
            steps: 0,
            requests: 0,
            range_bytes: 0,
            window: memory.bytes(RANGE)?,
            window_offset: 0,
            window_len: 0,
            pending: None,
        })
    }
    pub fn metadata_bytes(&self) -> usize {
        self.path.capacity() * size_of::<usize>() + self.cache.capacity() * size_of::<Cached>()
    }
}
impl Indexer {
    pub(super) fn resolve_next(&mut self) -> Result<Option<RangeRequest>> {
        loop {
            if self.resolution.done {
                return Ok(None);
            }
            if let Some(request) = self.resolution.pending {
                return Ok(Some(request));
            }
            if let Some(load) = &self.resolution.load {
                let offset = load.offset;
                let window_end = self.resolution.window_offset + self.resolution.window_len as u64;
                if offset >= self.resolution.window_offset && offset < window_end {
                    let start = (offset - self.resolution.window_offset) as usize;
                    let end = (self.entries[load.index].end.min(window_end)
                        - self.resolution.window_offset) as usize;
                    let window = std::mem::take(&mut self.resolution.window);
                    let result = self.consume_load(&window[start..end]);
                    self.resolution.window = window;
                    result?;
                    continue;
                }
                let offset = offset / RANGE as u64 * RANGE as u64;
                let request = RangeRequest {
                    offset,
                    length: (self.scan.received - offset).min(RANGE as u64) as usize,
                };
                self.resolution.pending = Some(request);
                return Ok(Some(request));
            }
            if let Some(index) = self.resolution.path.pop() {
                self.start_load(index)?;
                continue;
            }
            self.clear_current();
            if self.resolution.unresolved == 0 {
                while let Some(item) = self.resolution.cache.pop() {
                    self.memory.drop_vec(item.bytes);
                }
                self.resolution.cache_bytes = 0;
                self.resolution.done = true;
                return Ok(None);
            }
            if self.resolution.cursor == self.entries.len() {
                if !self.resolution.progress {
                    return Err(Error::new(
                        C::MissingBase,
                        "unresolved REF_DELTA base is absent or cyclic",
                    ));
                }
                self.resolution.cursor = 0;
                self.resolution.progress = false;
            }
            self.resolution_step()?;
            let target = self.resolution.cursor;
            self.resolution.cursor += 1;
            if self.entries[target].resolved {
                continue;
            }
            let mut index = target;
            loop {
                self.resolution_step()?;
                if self.resolution.path.contains(&index) {
                    return Err(Error::new(C::Cycle, "delta dependency cycle"));
                }
                if let Some(slot) = self.resolution.cache.iter().position(|e| e.index == index) {
                    let item = self.resolution.cache.remove(slot);
                    self.resolution.cache_bytes -= item.bytes.capacity();
                    self.resolution.current = item.bytes;
                    self.resolution.current_index = Some(index);
                    self.cache_current(index)?;
                    break;
                }
                match self.entries[index].base {
                    Base::None => {
                        self.start_load(index)?;
                        break;
                    }
                    base => {
                        if self.resolution.path.len() >= self.limits.max_delta_depth {
                            return Err(Error::new(C::DepthLimit, "delta chain exceeds limit"));
                        }
                        self.resolution.path.push(index);
                        let base_index = match base {
                            Base::Index(i) => Some(i),
                            Base::Id(id) => self.lookup_oid(&id),
                            Base::None => None,
                        };
                        if let Some(i) = base_index {
                            index = i;
                        } else {
                            self.resolution.path.clear();
                            break;
                        }
                    }
                }
            }
        }
    }
    fn resolution_step(&mut self) -> Result<()> {
        self.resolution.steps = self
            .resolution
            .steps
            .checked_add(1)
            .filter(|n| *n <= self.limits.max_resolution_steps)
            .ok_or_else(|| Error::new(C::WorkLimit, "resolution work limit exceeded"))?;
        Ok(())
    }
    fn start_load(&mut self, index: usize) -> Result<()> {
        let size = self.entries[index].size;
        self.expand(size)?;
        let bytes = self.memory.bytes(size as usize)?;
        let entry = &self.entries[index];
        self.resolution.load = Some(Load {
            index,
            offset: entry.data_offset,
            bytes,
            written: 0,
            crc: crc32fast::Hasher::new_with_initial(entry.header_crc),
        });
        self.inflater.reset();
        Ok(())
    }
    pub(super) fn resolve_provide(&mut self, data: &[u8]) -> Result<()> {
        let request = self
            .resolution
            .pending
            .take()
            .ok_or_else(|| Error::new(C::HostRange, "no range is pending"))?;
        if data.len() != request.length {
            return Err(Error::new(
                C::HostRange,
                "range response length differs from request",
            ));
        }
        self.resolution.window[..data.len()].copy_from_slice(data);
        self.resolution.window_offset = request.offset;
        self.resolution.window_len = data.len();
        self.resolution.requests += 1;
        self.resolution.range_bytes += data.len() as u64;
        Ok(())
    }
    fn consume_load(&mut self, mut data: &[u8]) -> Result<()> {
        let load = self
            .resolution
            .load
            .as_ref()
            .ok_or_else(|| Error::new(C::HostRange, "no entry is pending"))?;
        let end = self.entries[load.index].end;
        let mut ended = false;
        while !data.is_empty() {
            let before_in = self.inflater.total_in();
            let before_out = self.inflater.total_out();
            let status = self
                .inflater
                .decompress(data, &mut self.scratch, gix_zlib::FlushDecompress::None)
                .map_err(|_| Error::new(C::Zlib, "invalid zlib during range decode"))?;
            let used = (self.inflater.total_in() - before_in) as usize;
            let made = (self.inflater.total_out() - before_out) as usize;
            let load = self
                .resolution
                .load
                .as_mut()
                .ok_or_else(|| Error::new(C::InvalidState, "range state lost"))?;
            let target = load
                .bytes
                .get_mut(load.written..load.written + made)
                .ok_or_else(|| Error::new(C::SizeMismatch, "range output exceeds declared size"))?;
            target.copy_from_slice(&self.scratch[..made]);
            load.written += made;
            load.offset += used as u64;
            load.crc.update(&data[..used]);
            data = &data[used..];
            if matches!(status, gix_zlib::Status::StreamEnd) {
                if load.offset != end || !data.is_empty() {
                    return Err(Error::new(
                        C::SizeMismatch,
                        "zlib end differs from indexed span",
                    ));
                }
                ended = true;
                break;
            }
            if used == 0 && made == 0 {
                return Err(Error::new(C::Zlib, "range decoder stalled"));
            }
        }
        let load = self
            .resolution
            .load
            .as_ref()
            .ok_or_else(|| Error::new(C::InvalidState, "range state lost"))?;
        if load.offset == end && !ended {
            return Err(Error::new(
                C::Truncated,
                "zlib stream did not end at indexed boundary",
            ));
        }
        if ended {
            self.loaded()?;
        }
        Ok(())
    }
    fn loaded(&mut self) -> Result<()> {
        let load = self
            .resolution
            .load
            .take()
            .ok_or_else(|| Error::new(C::InvalidState, "no loaded entry"))?;
        let index = load.index;
        if load.written != load.bytes.len() {
            return Err(Error::new(
                C::SizeMismatch,
                "range output differs from declared size",
            ));
        }
        if load.crc.finalize() != self.entries[index].crc {
            return Err(Error::new(
                C::RangeChecksum,
                "range bytes changed since pass 1",
            ));
        }
        match self.entries[index].base {
            Base::None => {
                self.clear_current();
                self.resolution.current = load.bytes;
                self.resolution.current_index = Some(index);
            }
            _ => {
                let base = self
                    .resolution
                    .current_index
                    .ok_or_else(|| Error::new(C::InvalidState, "delta has no materialized base"))?;
                let depth = self.entries[base].depth + 1;
                if depth > self.limits.max_delta_depth {
                    return Err(Error::new(C::DepthLimit, "delta chain exceeds limit"));
                }
                let size = self.entries[index].result_size;
                self.expand(size)?;
                let mut out = self.memory.bytes(size as usize)?;
                delta::apply(&self.resolution.current, &load.bytes, &mut out)?;
                self.memory.drop_vec(load.bytes);
                self.clear_current();
                let kind = self.entries[base].kind;
                let mut hash = object_hash(kind, size)?;
                hash.update(&out);
                let oid = digest(hash)?;
                let entry = &mut self.entries[index];
                if entry.resolved && entry.oid != oid {
                    return Err(Error::new(C::RangeChecksum, "resolved object changed"));
                }
                if !entry.resolved {
                    self.resolution.unresolved -= 1;
                }
                entry.oid = oid;
                entry.kind = kind;
                entry.depth = depth;
                entry.resolved = true;
                self.insert_oid(index)?;
                self.resolution.progress = true;
                self.resolution.current = out;
                self.resolution.current_index = Some(index);
            }
        }
        self.cache_current(index)
    }
    fn clear_current(&mut self) {
        self.memory
            .drop_vec(std::mem::take(&mut self.resolution.current));
        self.resolution.current_index = None;
    }
    fn cache_current(&mut self, index: usize) -> Result<()> {
        let len = self.resolution.current.len();
        if len == 0 || len > self.limits.base_cache_bytes {
            return Ok(());
        }
        // Oldest entry first. Fixed slot count bounds metadata even for tiny bases.
        while !self.resolution.cache.is_empty()
            && (self.resolution.cache.len() == CACHE_SLOTS
                || self.resolution.cache_bytes + len > self.limits.base_cache_bytes)
        {
            let item = self.resolution.cache.remove(0);
            self.resolution.cache_bytes -= item.bytes.capacity();
            self.memory.drop_vec(item.bytes);
        }
        let mut bytes = self.memory.bytes(len)?;
        bytes.copy_from_slice(&self.resolution.current);
        self.resolution.cache_bytes += bytes.capacity();
        self.resolution.cache.push(Cached { index, bytes });
        Ok(())
    }
}
