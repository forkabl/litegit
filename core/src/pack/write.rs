use super::{Error, ErrorCode as C, Indexer, Output, Result, Summary, digest, hex};
impl Indexer {
    pub(super) fn write_index(&mut self) -> Result<Output> {
        let count = self.entries.len();
        let mut order: Vec<u32> = self.memory.reserve(count)?;
        order.extend((0..count).map(|n| n as u32));
        order.sort_unstable_by(|a, b| {
            let a = &self.entries[*a as usize];
            let b = &self.entries[*b as usize];
            a.oid.cmp(&b.oid).then(a.offset.cmp(&b.offset))
        });
        let large = self
            .entries
            .iter()
            .filter(|e| e.offset >= 0x8000_0000)
            .count();
        let size = count
            .checked_mul(28)
            .and_then(|n| n.checked_add(1072))
            .and_then(|n| n.checked_add(large * 8))
            .ok_or_else(|| Error::new(C::MemoryLimit, "index length overflow"))?;
        let mut idx = self.memory.reserve(size)?;
        idx.extend_from_slice(&[255, b't', b'O', b'c', 0, 0, 0, 2]);
        let mut buckets = [0u32; 256];
        for e in &self.entries {
            buckets[e.oid[0] as usize] += 1;
        }
        let mut sum = 0u32;
        for n in buckets {
            sum += n;
            idx.extend_from_slice(&sum.to_be_bytes());
        }
        for n in &order {
            idx.extend_from_slice(&self.entries[*n as usize].oid);
        }
        for n in &order {
            idx.extend_from_slice(&self.entries[*n as usize].crc.to_be_bytes());
        }
        let mut large_index = 0u32;
        for n in &order {
            let offset = self.entries[*n as usize].offset;
            let value = if offset >= 0x8000_0000 {
                let v = large_index | 0x8000_0000;
                large_index += 1;
                v
            } else {
                offset as u32
            };
            idx.extend_from_slice(&value.to_be_bytes());
        }
        for n in &order {
            let offset = self.entries[*n as usize].offset;
            if offset >= 0x8000_0000 {
                idx.extend_from_slice(&offset.to_be_bytes());
            }
        }
        idx.extend_from_slice(&self.checksum);
        let mut hash = gix_hash::hasher(gix_hash::Kind::Sha1);
        hash.update(&idx);
        idx.extend_from_slice(&digest(hash)?);
        self.memory.drop_vec(order);
        let types = |kind| self.entries.iter().filter(|e| e.kind == kind).count();
        let summary = Summary {
            objects: count,
            commits: types(1),
            trees: types(2),
            blobs: types(3),
            tags: types(4),
            deltas: self.entries.iter().filter(|e| e.depth != 0).count(),
            pack_bytes: self.scan.received,
            pack_checksum: hex(&self.checksum),
            expanded_bytes: self.expanded,
            peak_tracked_memory: self.memory.peak,
            range_requests: self.resolution.requests,
            range_bytes: self.resolution.range_bytes,
        };
        Ok(Output { idx, summary })
    }
}
