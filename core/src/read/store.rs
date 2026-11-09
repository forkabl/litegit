//! Crate-private adapter sharing the validated pack decoder with read operations.
use super::{
    Engine, Error, ErrorCode as C, Kind, Limits, Object, ReadObject, Result, Summary, hex, oid,
    protocol::Io,
};
pub(crate) struct Store {
    engine: Engine,
}
impl Store {
    pub fn new(limits: Limits, io: Io) -> Result<Self> {
        let mut engine = Engine::new(&[], &[], limits, io, false)?;
        engine.walking = false;
        Ok(Self { engine })
    }
    pub fn hint(&mut self, oids: &[String]) -> Result<()> {
        self.engine.queue.clear();
        self.engine.cursor = 0;
        for text in oids.iter().take(256) {
            let id = self.engine.intern(oid(text)?)?;
            self.engine.queue.push(id as u32);
        }
        Ok(())
    }
    pub async fn read(&mut self, text: &str, kind: Option<Kind>) -> Result<ReadObject> {
        let object = self.engine.object_by_oid(oid(text)?, kind).await?;
        // Keep verified results in the same bounded LRU as resolved bases.
        // Empty objects cost no payload bytes and still avoid reinflating a
        // zlib stream padded with arbitrarily many empty stored blocks.
        let n = object.bytes.len();
        if n <= self.engine.limits.base_cache_bytes {
            self.charge(n)?;
            let mut bytes = Vec::new();
            bytes
                .try_reserve_exact(n)
                .map_err(|_| Error::new(C::Allocation, "object cache allocation failed"))?;
            bytes.extend_from_slice(&object.bytes);
            self.engine
                .memory
                .acquire(bytes.capacity().saturating_sub(n))?;
            self.engine.cache(Object {
                oid: object.oid,
                loc: object.loc,
                meta: object.meta,
                kind: object.kind,
                depth: object.depth,
                bytes,
            });
        }
        self.engine.summary.objects += 1;
        Ok(ReadObject {
            oid: hex(object.oid),
            kind: object.kind,
            size: object.bytes.len(),
            bytes: object.bytes,
        })
    }
    pub fn release(&mut self, bytes: Vec<u8>) {
        self.engine.memory.drop_vec(bytes);
    }
    pub fn charge(&mut self, bytes: usize) -> Result<()> {
        while self.engine.memory.live.saturating_add(bytes) > self.engine.limits.max_memory_bytes {
            if let Some(window) = self.engine.windows.pop() {
                self.engine.memory.drop_vec(window.bytes);
            } else if !self.engine.cache.is_empty() {
                self.engine.evict();
            } else {
                return Err(Error::new(
                    C::MemoryLimit,
                    "read operation memory ceiling exceeded",
                ));
            }
        }
        self.engine.memory.acquire(bytes).map_err(Into::into)
    }
    pub fn uncharge(&mut self, bytes: usize) {
        self.engine.memory.release(bytes);
    }
    pub fn summary(&self) -> Summary {
        let mut s = self.engine.summary.clone();
        s.peak_tracked_memory = self.engine.memory.peak;
        s
    }
}
