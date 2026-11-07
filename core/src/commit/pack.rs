use super::{Error, ErrorCode as C, Oid, Result};
use gix_zlib::stream::deflate::{Compress, FlushCompress};
use gix_zlib::{Compression, Status};

pub const COMMIT: u8 = 1;
pub const TREE: u8 = 2;
pub const BLOB: u8 = 3;

/// Writes a version 2 pack of full (undeltified) zlib objects. Objects are
/// compressed as they are added; the count is patched in by `finish`.
pub struct PackWriter {
    bytes: Vec<u8>,
    count: u32,
    compress: Compress,
    seen: std::collections::HashSet<Oid>,
}
impl PackWriter {
    pub fn new() -> Self {
        let mut bytes = Vec::new();
        bytes.extend_from_slice(b"PACK\0\0\0\x02\0\0\0\0");
        Self {
            bytes,
            count: 0,
            compress: Compress::new(Compression::DEFAULT),
            seen: Default::default(),
        }
    }
    /// Adds an object once; repeated object IDs are skipped.
    pub fn add(&mut self, kind: u8, oid: Oid, data: &[u8]) -> Result<()> {
        if !self.seen.insert(oid) {
            return Ok(());
        }
        let mut size = data.len() as u64;
        let mut byte = (kind << 4) | (size & 15) as u8;
        size >>= 4;
        while size != 0 {
            self.bytes.push(byte | 0x80);
            byte = (size & 0x7f) as u8;
            size >>= 7;
        }
        self.bytes.push(byte);
        self.compress.reset();
        let mut input = data;
        let mut buffer = [0u8; 32 * 1024];
        loop {
            let before_in = self.compress.total_in();
            let before_out = self.compress.total_out();
            let status = self
                .compress
                .compress(input, &mut buffer, FlushCompress::Finish)
                .map_err(|_| Error::new(C::Compression, "zlib compression failed"))?;
            let used = (self.compress.total_in() - before_in) as usize;
            let made = (self.compress.total_out() - before_out) as usize;
            input = &input[used..];
            self.bytes.extend_from_slice(&buffer[..made]);
            match status {
                Status::StreamEnd => break,
                Status::Ok => {}
                Status::BufError if made > 0 => {}
                Status::BufError => {
                    return Err(Error::new(C::Compression, "zlib compression stalled"));
                }
            }
        }
        self.count += 1;
        Ok(())
    }
    pub fn count(&self) -> u32 {
        self.count
    }
    pub fn finish(mut self) -> Result<Vec<u8>> {
        self.bytes[8..12].copy_from_slice(&self.count.to_be_bytes());
        let mut hash = gix_hash::hasher(gix_hash::Kind::Sha1);
        hash.update(&self.bytes);
        let trailer = super::digest(hash)?;
        self.bytes.extend_from_slice(&trailer);
        Ok(self.bytes)
    }
}
