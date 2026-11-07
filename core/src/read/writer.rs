use super::*;
use gix_pack::data::entry::Header;
use gix_zlib::stream::deflate::{Compress, FlushCompress};
impl Engine {
    async fn emit(&mut self, bytes: &[u8], hash: &mut gix_hash::Hasher) -> Result<()> {
        self.summary.output_bytes = self
            .summary
            .output_bytes
            .checked_add(bytes.len() as u64)
            .filter(|n| *n <= self.limits.max_compressed_bytes)
            .ok_or_else(|| Error::new(C::OutputLimit, "output pack exceeds byte limit"))?;
        hash.update(bytes);
        for bytes in bytes.chunks(WINDOW) {
            let mut chunk = self.allocate(bytes.len())?;
            chunk.copy_from_slice(bytes);
            let capacity = chunk.capacity();
            self.io.emit(chunk).await;
            self.memory.release(capacity);
        }
        Ok(())
    }
    pub(super) async fn write_pack(&mut self) -> Result<()> {
        let mut hash = gix_hash::hasher(gix_hash::Kind::Sha1);
        let mut header = [0; 12];
        header[..4].copy_from_slice(b"PACK");
        header[4..8].copy_from_slice(&2u32.to_be_bytes());
        header[8..].copy_from_slice(&(self.output.len() as u32).to_be_bytes());
        self.emit(&header, &mut hash).await?;
        let mut compressor = Compress::new(gix_zlib::Compression::DEFAULT);
        let mut compressed = self.allocate(WINDOW)?;
        for cursor in 0..self.output.len() {
            self.step()?;
            let id = self.output[cursor] as usize;
            let node = &self.nodes[id];
            let loc = node
                .loc
                .ok_or_else(|| Error::new(C::InvalidState, "output location missing"))?;
            let meta = node
                .meta
                .ok_or_else(|| Error::new(C::InvalidState, "output metadata missing"))?;
            let oid = node.oid;
            let base_slot = self.slot(&meta.base_oid)?;
            let base = self.slots[base_slot];
            let base_in_output = base != 0
                && self.nodes[base as usize - 1].flags & WANT != 0
                && self.nodes[base as usize - 1].flags & HAVE == 0;
            if meta.stored_kind <= 4 || base_in_output {
                let raw = self.raw(loc).await?;
                if encoded_hash(&raw)? != meta.encoded_hash {
                    return Err(Error::new(
                        C::RangeChecksum,
                        "stored entry changed after graph walk",
                    ));
                }
                if meta.stored_kind <= 4 {
                    self.summary.copied_full += 1;
                    self.emit(&raw, &mut hash).await?;
                } else {
                    let mut encoded = [0u8; 32];
                    let mut target = &mut encoded[..];
                    let size = Header::RefDelta {
                        base_id: gix_hash::ObjectId::from(meta.base_oid),
                    }
                    .write_to(meta.size, &mut target)
                    .map_err(|_| Error::new(C::InvalidHeader, "cannot encode REF header"))?;
                    self.emit(&encoded[..size], &mut hash).await?;
                    self.emit(&raw[meta.header_len..], &mut hash).await?;
                    self.summary.copied_delta += 1;
                }
                self.memory.drop_vec(raw);
            } else {
                let object = self.materialize(loc, Some(oid)).await?;
                let kind = match object.kind {
                    Kind::Commit => Header::Commit,
                    Kind::Tree => Header::Tree,
                    Kind::Blob => Header::Blob,
                    Kind::Tag => Header::Tag,
                };
                let mut encoded = [0u8; 32];
                let size = kind
                    .write_to(object.bytes.len() as u64, &mut &mut encoded[..])
                    .map_err(|_| Error::new(C::InvalidHeader, "cannot encode full header"))?;
                self.emit(&encoded[..size], &mut hash).await?;
                compressor.reset();
                let mut offset = 0;
                loop {
                    self.step()?;
                    let before_in = compressor.total_in();
                    let before_out = compressor.total_out();
                    let status = compressor
                        .compress(
                            &object.bytes[offset..],
                            &mut compressed,
                            FlushCompress::Finish,
                        )
                        .map_err(|_| Error::new(C::Zlib, "recompression failed"))?;
                    let used = (compressor.total_in() - before_in) as usize;
                    let made = (compressor.total_out() - before_out) as usize;
                    offset += used;
                    self.emit(&compressed[..made], &mut hash).await?;
                    if status == gix_zlib::Status::StreamEnd {
                        break;
                    }
                    if used == 0 && made == 0 {
                        return Err(Error::new(C::Zlib, "recompressor stalled"));
                    }
                }
                self.summary.recompressed += 1;
                self.cache(object);
            }
        }
        self.memory.drop_vec(compressed);
        let checksum = digest(hash)?;
        self.summary.output_bytes = self
            .summary
            .output_bytes
            .checked_add(20)
            .filter(|n| *n <= self.limits.max_compressed_bytes)
            .ok_or_else(|| Error::new(C::OutputLimit, "trailer exceeds output limit"))?;
        self.summary.pack_checksum = hex(checksum);
        let mut trailer = self.allocate(20)?;
        trailer.copy_from_slice(&checksum);
        let capacity = trailer.capacity();
        self.io.emit(trailer).await;
        self.memory.release(capacity);
        Ok(())
    }
}
