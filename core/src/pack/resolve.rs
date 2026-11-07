use super::{
    Base, Error, ErrorCode as C, Indexer, Memory, NONE, Oid, RANGE, RangeRequest, Result, delta,
    digest, object_hash,
};

#[derive(Clone, Copy)]
struct Waiting {
    oid: Oid,
    child: u32,
}
struct Load {
    index: usize,
    offset: u64,
    written: usize,
    header_read: usize,
    crc: crc32fast::Hasher,
}

pub(super) struct Resolution {
    pub done: bool,
    pub unresolved: usize,
    ready: Vec<u32>,
    live: Vec<u32>,
    waiting: Vec<Waiting>,
    arena: Vec<u8>,
    arena_used: usize,
    base: Vec<u8>,
    result: Vec<u8>,
    program: Vec<u8>,

    load: Option<Load>,
    window: Vec<u8>,
    window_offset: u64,
    window_len: usize,
    pending: Option<RangeRequest>,
    pub requests: u64,
    pub range_bytes: u64,
    pub compressed_work: u64,
}
impl Resolution {
    pub fn new(memory: &mut Memory) -> Result<Self> {
        Ok(Self {
            done: false,
            unresolved: 0,
            ready: Vec::new(),
            live: Vec::new(),
            waiting: Vec::new(),
            arena: Vec::new(),
            arena_used: 0,
            base: Vec::new(),
            result: Vec::new(),
            program: Vec::new(),

            load: None,
            window: memory.bytes(RANGE)?,
            window_offset: 0,
            window_len: 0,
            pending: None,
            requests: 0,
            range_bytes: 0,
            compressed_work: 0,
        })
    }
    pub fn metadata_bytes(&self) -> usize {
        (self.ready.capacity() + self.live.capacity()) * size_of::<u32>()
            + self.waiting.capacity() * size_of::<Waiting>()
    }
}
impl Indexer {
    /// Finish the pass-1 dependency graph and allocate each payload buffer once.
    pub(super) fn prepare_resolution(&mut self) -> Result<()> {
        let refs = self
            .entries
            .iter()
            .filter(|e| matches!(e.base, Base::Id(_)))
            .count();
        let metadata = self.entries.capacity() * size_of::<super::Entry>()
            + self.lookup.capacity() * size_of::<u32>()
            + 3 * self.entries.len() * size_of::<u32>()
            + self.resolution.metadata_bytes()
            + refs * size_of::<Waiting>();
        if metadata > self.limits.max_metadata_bytes {
            return Err(Error::new(
                C::MetadataLimit,
                "dependency metadata limit exceeded",
            ));
        }
        self.resolution.waiting = self.memory.reserve(refs)?;
        self.resolution.ready = self.memory.reserve(self.entries.len())?;
        self.resolution.live = self.memory.reserve(self.entries.len())?;
        for i in 0..self.entries.len() {
            if let Base::Id(oid) = self.entries[i].base {
                self.resolution.waiting.push(Waiting {
                    oid,
                    child: i as u32,
                });
            }
        }
        self.resolution
            .waiting
            .sort_unstable_by_key(|w| (w.oid, w.child));
        // Prepending in reverse pack order gives OFS siblings increasing offsets.
        for i in (0..self.entries.len()).rev() {
            self.step()?;
            let parent = match self.entries[i].base {
                Base::Index(parent) => Some(parent),
                Base::Id(oid) => self.lookup_oid(&oid)?,
                Base::None => None,
            };
            if let Some(parent) = parent {
                self.attach(parent, i)?;
            }
        }
        for i in 0..self.entries.len() {
            if matches!(self.entries[i].base, Base::None) && self.entries[i].first_child != NONE {
                self.enqueue(i)?;
            }
        }
        if self.resolution.unresolved == 0 {
            return Ok(());
        }
        let mut logical = 0usize;
        let mut program = 0usize;
        let mut retained = 0usize;
        for e in &self.entries {
            if !matches!(e.base, Base::None) {
                program = program.max(e.size as usize);
                logical = logical.max(e.result_size as usize);
            }
            if e.first_child != NONE {
                logical = logical.max(e.result_size as usize);
            }
            retained = retained
                .saturating_add(e.result_size as usize)
                .min(self.limits.base_cache_bytes);
        }
        if refs == 0 {
            // For OFS packs the ready order is pack order. Predict its live-base
            // frontier using the already-reserved descriptor vector as scratch.
            self.resolution
                .live
                .extend(self.entries.iter().map(|e| e.remaining_children));
            let mut live_bytes = 0u64;
            let mut peak = 0u64;
            for i in 0..self.entries.len() {
                self.step()?;
                if let Base::Index(parent) = self.entries[i].base {
                    self.resolution.live[parent] =
                        self.resolution.live[parent].checked_sub(1).ok_or_else(|| {
                            Error::new(C::InvalidState, "frontier child count underflow")
                        })?;
                    if self.resolution.live[parent] == 0 {
                        live_bytes = live_bytes
                            .checked_sub(self.entries[parent].result_size)
                            .ok_or_else(|| {
                                Error::new(C::InvalidState, "frontier size underflow")
                            })?;
                    }
                }
                if self.entries[i].remaining_children != 0 {
                    live_bytes = live_bytes
                        .checked_add(self.entries[i].result_size)
                        .ok_or_else(|| Error::new(C::InvalidState, "frontier size overflow"))?;
                }
                peak = peak.max(live_bytes);
            }
            self.resolution.live.clear();
            retained = peak.min(self.limits.base_cache_bytes as u64) as usize;
        }
        // All later writes use slices of these fixed capacities. No per-object allocations.
        self.resolution.base = self.memory.bytes(logical)?;
        self.resolution.result = self.memory.bytes(logical)?;
        self.resolution.program = self.memory.bytes(program)?;
        self.resolution.arena = self.memory.bytes(retained)?;
        Ok(())
    }
    fn attach(&mut self, parent: usize, child: usize) -> Result<()> {
        if parent == child {
            return Err(Error::new(C::Cycle, "self-referential delta"));
        }
        self.entries[parent].remaining_children = self.entries[parent]
            .remaining_children
            .checked_add(1)
            .ok_or_else(|| Error::new(C::InvalidState, "child count overflow"))?;
        self.entries[child].base = Base::Index(parent);
        self.entries[child].next_sibling = self.entries[parent].first_child;
        self.entries[parent].first_child = child as u32;
        Ok(())
    }
    fn attach_refs(&mut self, index: usize) -> Result<()> {
        let oid = self.entries[index].oid;
        let start = self.resolution.waiting.partition_point(|w| w.oid < oid);
        let end = self.resolution.waiting.partition_point(|w| w.oid <= oid);
        for n in (start..end).rev() {
            self.step()?;
            let child = self.resolution.waiting[n].child as usize;
            if matches!(self.entries[child].base, Base::Id(_)) {
                self.attach(index, child)?;
            }
        }
        Ok(())
    }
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
                self.resolution
                    .range_bytes
                    .checked_add(request.length as u64)
                    .filter(|n| *n <= self.scan.received * self.limits.max_pass2_read_factor)
                    .ok_or_else(|| Error::new(C::WorkLimit, "pass-2 range-read budget exceeded"))?;
                // Admission precedes the host I/O; provide() commits this count.
                self.resolution.pending = Some(request);
                return Ok(Some(request));
            }
            self.step()?;
            if self.resolution.ready.is_empty() {
                if self.resolution.unresolved != 0 {
                    return Err(Error::new(
                        C::MissingBase,
                        "unresolved REF base is absent or cyclic",
                    ));
                }
                self.memory
                    .drop_vec(std::mem::take(&mut self.resolution.base));
                self.memory
                    .drop_vec(std::mem::take(&mut self.resolution.result));
                self.memory
                    .drop_vec(std::mem::take(&mut self.resolution.program));
                self.memory
                    .drop_vec(std::mem::take(&mut self.resolution.arena));
                self.resolution.done = true;
                return Ok(None);
            }
            let index = self.pop_ready()?;
            if let Base::Index(parent) = self.entries[index].base {
                if !self.entries[parent].cached {
                    return Err(Error::new(
                        C::InvalidState,
                        "ready delta has no retained base",
                    ));
                }
                let depth = self.entries[parent]
                    .depth
                    .checked_add(1)
                    .ok_or_else(|| Error::new(C::InvalidState, "depth overflow"))?;
                if depth > self.limits.max_delta_depth {
                    return Err(Error::new(C::DepthLimit, "delta chain exceeds limit"));
                }
                self.entries[index].depth = depth;
            }
            self.start_load(index)?;
        }
    }
    // A bounded binary min-heap chooses ready entries in pack-offset order.
    fn enqueue(&mut self, index: usize) -> Result<()> {
        self.step()?;
        if self.entries[index].queued || self.entries[index].processed {
            return Err(Error::new(C::Cycle, "delta dependency revisited"));
        }
        self.entries[index].queued = true;
        let heap = &mut self.resolution.ready;
        if heap.len() >= heap.capacity() {
            return Err(Error::new(C::InvalidState, "ready queue overflow"));
        }
        heap.push(index as u32);
        let mut i = heap.len() - 1;
        while i > 0 {
            let parent = (i - 1) / 2;
            if heap[parent] <= heap[i] {
                break;
            }
            heap.swap(parent, i);
            i = parent;
        }
        Ok(())
    }
    fn pop_ready(&mut self) -> Result<usize> {
        self.step()?;
        let heap = &mut self.resolution.ready;
        let index = *heap
            .first()
            .ok_or_else(|| Error::new(C::InvalidState, "ready queue empty"))?;
        heap.swap_remove(0);
        let mut i = 0;
        loop {
            let left = 2 * i + 1;
            if left >= heap.len() {
                break;
            }
            let right = left + 1;
            let child = if right < heap.len() && heap[right] < heap[left] {
                right
            } else {
                left
            };
            if heap[i] <= heap[child] {
                break;
            }
            heap.swap(i, child);
            i = child;
        }
        Ok(index as usize)
    }
    fn retain(&mut self, index: usize, full: bool) -> Result<()> {
        if self.entries[index].remaining_children == 0 {
            return Ok(());
        }
        let length = self.entries[index].result_size as usize;
        let child = self.entries[index].first_child;
        if length > self.resolution.arena.len()
            && self.entries[index].remaining_children == 1
            && self
                .resolution
                .ready
                .first()
                .is_none_or(|next| child < *next)
        {
            // A sole, immediately-ready child can use the work base buffer.
            if !full {
                self.resolution.base[..length].copy_from_slice(&self.resolution.result[..length]);
            }
            self.entries[index].cached = true;
            self.entries[index].cache_offset = NONE;
            return Ok(());
        }
        if self
            .resolution
            .arena_used
            .checked_add(length)
            .is_none_or(|n| n > self.resolution.arena.len())
        {
            // Compact live allocations in place; descriptors are in allocation order.
            let mut used = 0usize;
            let mut descriptors = 0;
            for n in 0..self.resolution.live.len() {
                self.step()?;
                let i = self.resolution.live[n] as usize;
                if !self.entries[i].cached {
                    continue;
                }
                let start = self.entries[i].cache_offset as usize;
                let size = self.entries[i].result_size as usize;
                let end = start
                    .checked_add(size)
                    .filter(|n| *n <= self.resolution.arena_used)
                    .ok_or_else(|| Error::new(C::InvalidState, "cache allocation outside arena"))?;
                if used > start {
                    return Err(Error::new(
                        C::InvalidState,
                        "cache allocation order invalid",
                    ));
                }
                if used != start {
                    self.expand(size as u64)?;
                    self.resolution.arena.copy_within(start..end, used);
                }
                self.entries[i].cache_offset = used as u32;
                used += size;
                self.resolution.live[descriptors] = i as u32;
                descriptors += 1;
            }
            self.resolution.live.truncate(descriptors);
            self.resolution.arena_used = used;
        }
        let start = self.resolution.arena_used;
        let end = start
            .checked_add(length)
            .filter(|n| *n <= self.resolution.arena.len())
            .ok_or_else(|| Error::new(C::MemoryLimit, "live base frontier exceeds cache arena"))?;
        let source = if full {
            &self.resolution.base
        } else {
            &self.resolution.result
        };
        self.resolution.arena[start..end].copy_from_slice(&source[..length]);
        self.entries[index].cache_offset = start as u32;
        self.entries[index].cached = true;
        self.resolution.arena_used = end;
        if self.resolution.live.len() >= self.resolution.live.capacity() {
            return Err(Error::new(C::InvalidState, "cache descriptor overflow"));
        }
        self.resolution.live.push(index as u32);
        Ok(())
    }
    fn start_load(&mut self, index: usize) -> Result<()> {
        let entry = &self.entries[index];
        let bytes = entry.end - entry.offset;
        let work = self
            .resolution
            .compressed_work
            .checked_add(bytes)
            .filter(|n| *n <= self.scan.received * self.limits.max_pass2_read_factor)
            .ok_or_else(|| Error::new(C::WorkLimit, "compressed decode budget exceeded"))?;
        self.resolution.compressed_work = work;
        let size = entry.size;
        let offset = entry.offset;
        self.expand(size)?;
        self.resolution.load = Some(Load {
            index,
            offset,
            written: 0,
            header_read: 0,
            crc: crc32fast::Hasher::new(),
        });
        self.inflater.reset();
        Ok(())
    }
    pub(super) fn resolve_provide(&mut self, bytes: &[u8]) -> Result<()> {
        let request = self
            .resolution
            .pending
            .take()
            .ok_or_else(|| Error::new(C::HostRange, "no range pending"))?;
        if bytes.len() != request.length {
            return Err(Error::new(
                C::HostRange,
                "range response length differs from request",
            ));
        }
        self.resolution.window[..bytes.len()].copy_from_slice(bytes);
        self.resolution.window_offset = request.offset;
        self.resolution.window_len = bytes.len();
        self.resolution.requests += 1;
        self.resolution.range_bytes += bytes.len() as u64;
        Ok(())
    }
    fn consume_load(&mut self, mut data: &[u8]) -> Result<()> {
        let load = self
            .resolution
            .load
            .as_mut()
            .ok_or_else(|| Error::new(C::InvalidState, "no entry pending"))?;
        let entry = &self.entries[load.index];
        let header_len = (entry.data_offset - entry.offset) as usize;
        let n = (header_len - load.header_read).min(data.len());
        if n != 0 {
            load.crc.update(&data[..n]);
            load.header_read += n;
            load.offset += n as u64;
            data = &data[n..];
            if load.header_read == header_len && load.crc.clone().finalize() != entry.header_crc {
                return Err(Error::new(C::RangeChecksum, "stored entry header changed"));
            }
        }
        let end = entry.end;
        let mut ended = false;
        while !data.is_empty() {
            let before_in = self.inflater.total_in();
            let before_out = self.inflater.total_out();
            let status = self
                .inflater
                .decompress(data, &mut self.scratch, gix_zlib::FlushDecompress::None)
                .map_err(|_| Error::new(C::RangeChecksum, "stored zlib stream changed"))?;
            let used = (self.inflater.total_in() - before_in) as usize;
            let made = (self.inflater.total_out() - before_out) as usize;
            let load = self
                .resolution
                .load
                .as_mut()
                .ok_or_else(|| Error::new(C::InvalidState, "range state lost"))?;
            let entry = &self.entries[load.index];
            let target = if matches!(entry.base, Base::None) {
                &mut self.resolution.base
            } else {
                &mut self.resolution.program
            };
            let bound = load
                .written
                .checked_add(made)
                .filter(|n| *n <= entry.size as usize)
                .ok_or_else(|| Error::new(C::SizeMismatch, "range output exceeds declared size"))?;
            target
                .get_mut(load.written..bound)
                .ok_or_else(|| Error::new(C::InvalidState, "payload buffer too small"))?
                .copy_from_slice(&self.scratch[..made]);
            load.written = bound;
            load.offset += used as u64;
            load.crc.update(&data[..used]);
            data = &data[used..];
            if matches!(status, gix_zlib::Status::StreamEnd) {
                if load.offset != end || !data.is_empty() {
                    return Err(Error::new(C::RangeChecksum, "stored zlib boundary changed"));
                }
                ended = true;
                break;
            }
            if used == 0 && made == 0 {
                return Err(Error::new(C::RangeChecksum, "stored decoder stalled"));
            }
        }
        let load = self
            .resolution
            .load
            .as_ref()
            .ok_or_else(|| Error::new(C::InvalidState, "range state lost"))?;
        if load.offset == end && !ended {
            return Err(Error::new(C::RangeChecksum, "stored zlib stream truncated"));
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
        let entry = &self.entries[index];
        if load.written != entry.size as usize || load.crc.finalize() != entry.crc {
            return Err(Error::new(
                C::RangeChecksum,
                "stored entry size/CRC changed",
            ));
        }
        if let Base::Index(parent) = entry.base {
            let result_size = entry.result_size as usize;
            let program_size = entry.size as usize;
            let base_size = self.entries[parent].result_size as usize;
            let kind = self.entries[parent].kind;
            self.expand(result_size as u64)?;
            let start = self.entries[parent].cache_offset as usize;
            let base = if self.entries[parent].cache_offset == NONE {
                &self.resolution.base[..base_size]
            } else {
                &self.resolution.arena[start..start + base_size]
            };
            delta::apply(
                base,
                &self.resolution.program[..program_size],
                &mut self.resolution.result[..result_size],
            )?;
            self.entries[parent].remaining_children = self.entries[parent]
                .remaining_children
                .checked_sub(1)
                .ok_or_else(|| Error::new(C::InvalidState, "remaining child count underflow"))?;
            if self.entries[parent].remaining_children == 0 {
                self.entries[parent].cached = false;
            }
            let mut hash = object_hash(kind, result_size as u64)?;
            hash.update(&self.resolution.result[..result_size]);
            let oid = digest(hash)?;
            let entry = &mut self.entries[index];
            entry.oid = oid;
            entry.kind = kind;
            entry.resolved = true;
            self.resolution.unresolved = self
                .resolution
                .unresolved
                .checked_sub(1)
                .ok_or_else(|| Error::new(C::InvalidState, "unresolved count underflow"))?;
            self.insert_oid(index)?;
            self.attach_refs(index)?;
        } else if matches!(entry.base, Base::None) {
            let mut hash = object_hash(entry.kind, entry.size)?;
            hash.update(&self.resolution.base[..entry.size as usize]);
            if digest(hash)? != entry.oid {
                return Err(Error::new(C::RangeChecksum, "stored base SHA-1 changed"));
            }
        } else {
            return Err(Error::new(C::InvalidState, "unlinked delta scheduled"));
        }
        self.entries[index].processed = true;
        self.retain(index, matches!(self.entries[index].base, Base::None))?;
        let mut child = self.entries[index].first_child;
        while child != NONE {
            let i = child as usize;
            self.enqueue(i)?;
            child = self.entries[i].next_sibling;
        }
        Ok(())
    }
}
