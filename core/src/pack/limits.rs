use super::{Error, ErrorCode as C, Result};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct Limits {
    pub max_compressed_bytes: u64,
    pub max_objects: usize,
    pub max_object_bytes: usize,
    pub max_delta_result_bytes: usize,
    pub max_delta_depth: usize,
    pub max_expanded_bytes: u64,
    pub base_cache_bytes: usize,
    pub max_metadata_bytes: usize,
    pub max_memory_bytes: usize,
    pub max_resolution_steps: u64,
    pub max_pass2_read_factor: u64,
}
impl Default for Limits {
    fn default() -> Self {
        Self {
            max_compressed_bytes: 100_000_000,
            max_objects: 100_000,
            max_object_bytes: 8 << 20,
            max_delta_result_bytes: 8 << 20,
            max_delta_depth: 128,
            max_expanded_bytes: 4 << 30,
            base_cache_bytes: 8 << 20,
            max_metadata_bytes: 16 << 20,
            max_memory_bytes: 56 << 20,
            max_resolution_steps: 10_000_000,
            max_pass2_read_factor: 2,
        }
    }
}
impl Limits {
    pub(crate) fn validate(&self) -> Result<()> {
        if self.max_compressed_bytes >= 1 << 31
            || self.max_expanded_bytes > 8 << 30
            || self.max_resolution_steps > 50_000_000
            || !(1..=4).contains(&self.max_pass2_read_factor)
            || self.max_objects >= u32::MAX as usize
            || self.max_delta_depth > 4096
            || self.max_memory_bytes > 56 << 20
            || self.max_memory_bytes < 2 << 20
            || self.max_object_bytes > self.max_memory_bytes
            || self.max_delta_result_bytes > self.max_memory_bytes
            || self.base_cache_bytes > self.max_memory_bytes
            || self.max_metadata_bytes > self.max_memory_bytes
        {
            return Err(Error::new(
                C::InvalidLimits,
                "limits exceed supported size, work, memory or depth bounds",
            ));
        }
        Ok(())
    }
}

pub(crate) struct Memory {
    pub live: usize,
    pub peak: usize,
    limit: usize,
}
impl Memory {
    pub fn new(limit: usize) -> Self {
        Self {
            live: 0,
            peak: 0,
            limit,
        }
    }
    pub fn acquire(&mut self, bytes: usize) -> Result<()> {
        let next = self
            .live
            .checked_add(bytes)
            .ok_or_else(|| Error::new(C::MemoryLimit, "memory size overflow"))?;
        if next > self.limit {
            return Err(Error::new(
                C::MemoryLimit,
                "tracked memory ceiling exceeded",
            ));
        }
        self.live = next;
        self.peak = self.peak.max(next);
        Ok(())
    }
    pub fn release(&mut self, bytes: usize) {
        self.live = self.live.saturating_sub(bytes);
    }
    pub fn reserve<T>(&mut self, count: usize) -> Result<Vec<T>> {
        let bytes = count
            .checked_mul(size_of::<T>())
            .ok_or_else(|| Error::new(C::MemoryLimit, "allocation size overflow"))?;
        self.acquire(bytes)?;
        let mut v = Vec::new();
        if v.try_reserve_exact(count).is_err() {
            self.release(bytes);
            return Err(Error::new(C::Allocation, "allocation failed"));
        }
        if let Err(error) = self.acquire((v.capacity() - count) * size_of::<T>()) {
            self.release(bytes);
            return Err(error);
        }
        Ok(v)
    }
    pub fn bytes(&mut self, count: usize) -> Result<Vec<u8>> {
        let mut v = self.reserve(count)?;
        v.resize(count, 0);
        Ok(v)
    }
    pub fn drop_vec<T>(&mut self, v: Vec<T>) {
        self.release(v.capacity() * size_of::<T>());
    }
}
