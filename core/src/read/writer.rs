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
        for bytes in bytes.chunks(CHUNK) {
            let mut chunk = self.allocate(bytes.len())?;
            chunk.copy_from_slice(bytes);
            let capacity = chunk.capacity();
            self.io.emit(chunk).await;
            self.memory.release(capacity);
        }
        Ok(())
    }
    fn in_output(&mut self, oid: &Oid) -> Result<bool> {
        let slot = self.slot(oid)?;
        let id = self.slots[slot];
        Ok(id != 0
            && self.nodes[id as usize - 1].flags & WANT != 0
            && self.nodes[id as usize - 1].flags & HAVE == 0)
    }
    async fn blob_meta(&mut self, loc: Loc) -> Result<(Meta, bool)> {
        let span = loc.end - loc.offset;
        if span > self.limits.max_object_bytes as u64 + CHUNK as u64 {
            return Err(Error::new(
                C::ObjectTooLarge,
                "compressed entry exceeds limit",
            ));
        }
        let prefix = self
            .raw(Loc {
                end: loc.end.min(loc.offset + 32),
                exact: false,
                ..loc
            })
            .await?;
        let entry = entry_header(&prefix, loc.offset)?;
        self.memory.drop_vec(prefix);
        if entry.decompressed_size > self.limits.max_object_bytes as u64 {
            return Err(Error::new(
                C::ObjectTooLarge,
                "declared object/program exceeds limit",
            ));
        }
        let mut base_oid = [0; 20];
        let base_in_output = match entry.header {
            Header::Blob => false,
            Header::RefDelta { base_id } => {
                base_oid.copy_from_slice(base_id.as_slice());
                self.in_output(&base_oid)?
            }
            Header::OfsDelta { base_distance } => {
                let offset = Header::verified_base_pack_offset(loc.offset, base_distance)
                    .ok_or_else(|| Error::new(C::InvalidHeader, "invalid OFS base"))?;
                let found = self.output.binary_search_by(|id| {
                    let other = self.nodes[*id as usize]
                        .loc
                        .expect("planned output location");
                    self.packs[other.pack]
                        .id
                        .cmp(&self.packs[loc.pack].id)
                        .then(other.offset.cmp(&offset))
                });
                if let Ok(index) = found {
                    let node = &self.nodes[self.output[index] as usize];
                    if node.loc.and_then(|l| l.kind) != Some(Kind::Blob) {
                        return Err(Error::new(C::HostLookup, "delta base type mismatch"));
                    }
                    base_oid = node.oid;
                    true
                } else {
                    false
                }
            }
            _ => return Err(Error::new(C::HostLookup, "blob entry type mismatch")),
        };
        Ok((
            Meta {
                stored_kind: entry.header.as_type_id(),
                header_len: (entry.data_offset - loc.offset) as usize,
                size: entry.decompressed_size,
                base_oid,
                encoded_hash: [0; 20],
            },
            base_in_output,
        ))
    }
    async fn copy_entry(
        &mut self,
        loc: Loc,
        skip: usize,
        expected: Option<Oid>,
        hash: &mut gix_hash::Hasher,
    ) -> Result<()> {
        let mut source_hash = expected.map(|_| gix_hash::hasher(gix_hash::Kind::Sha1));
        let mut offset = loc.offset;
        while offset < loc.end {
            self.step()?;
            let Some(slot) = self.window(loc.pack, offset) else {
                self.fill_windows(loc, offset, loc.end).await?;
                continue;
            };
            let window = self.windows.remove(slot);
            let start = (offset - window.offset) as usize;
            let count = (loc.end - offset).min((window.bytes.len() - start) as u64) as usize;
            let bytes = &window.bytes[start..start + count];
            if let Some(hash) = &mut source_hash {
                hash.update(bytes);
            }
            let omitted = (loc.offset + skip as u64)
                .saturating_sub(offset)
                .min(count as u64) as usize;
            self.emit(&bytes[omitted..], hash).await?;
            offset += count as u64;
            self.windows.push(window);
        }
        if let (Some(expected), Some(hash)) = (expected, source_hash)
            && digest(hash)? != expected
        {
            return Err(Error::new(
                C::RangeChecksum,
                "stored entry changed after graph walk",
            ));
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
        let mut compressed = self.allocate(CHUNK)?;
        for cursor in 0..self.output.len() {
            self.step()?;
            let id = self.output[cursor] as usize;
            let node = &self.nodes[id];
            let loc = node
                .loc
                .ok_or_else(|| Error::new(C::InvalidState, "output location missing"))?;
            let known_meta = node.meta;
            let oid = node.oid;
            let (meta, base_in_output) = if let Some(meta) = known_meta {
                (meta, self.in_output(&meta.base_oid)?)
            } else if loc.kind == Some(Kind::Blob) {
                self.blob_meta(loc).await?
            } else {
                return Err(Error::new(C::InvalidState, "output metadata missing"));
            };
            if meta.stored_kind <= 4 || base_in_output {
                let skip = if meta.stored_kind <= 4 {
                    self.summary.copied_full += 1;
                    0
                } else {
                    let mut encoded = [0u8; 32];
                    let size = Header::RefDelta {
                        base_id: gix_hash::ObjectId::from(meta.base_oid),
                    }
                    .write_to(meta.size, &mut &mut encoded[..])
                    .map_err(|_| Error::new(C::InvalidHeader, "cannot encode REF header"))?;
                    self.emit(&encoded[..size], &mut hash).await?;
                    self.summary.copied_delta += 1;
                    meta.header_len
                };
                self.copy_entry(loc, skip, known_meta.map(|m| m.encoded_hash), &mut hash)
                    .await?;
            } else {
                let object = self.materialize(loc, Some(oid)).await?;
                // An OFS base can have a different preferred location in another pack.
                // Once resolution identifies its OID, preserve the delta if it is sent.
                if self.in_output(&object.meta.base_oid)? {
                    let mut encoded = [0u8; 32];
                    let size = Header::RefDelta {
                        base_id: gix_hash::ObjectId::from(object.meta.base_oid),
                    }
                    .write_to(object.meta.size, &mut &mut encoded[..])
                    .map_err(|_| Error::new(C::InvalidHeader, "cannot encode REF header"))?;
                    self.emit(&encoded[..size], &mut hash).await?;
                    self.copy_entry(
                        loc,
                        object.meta.header_len,
                        Some(object.meta.encoded_hash),
                        &mut hash,
                    )
                    .await?;
                    self.summary.copied_delta += 1;
                    self.cache(object);
                    continue;
                }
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
                if object.kind == Kind::Blob {
                    self.summary.recompressed_blobs += 1;
                }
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
