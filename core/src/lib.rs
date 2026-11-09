mod bindings;
pub mod commit;

pub mod compact;
pub mod diff;
pub mod history;
pub mod pack;
pub mod read;

use sha1::{Digest, Sha1};
use wasm_bindgen::prelude::*;

/// Incremental SHA-1 with bounded state, shared by native and Wasm callers.
#[wasm_bindgen]
#[derive(Default)]
pub struct Sha1Hasher {
    inner: Sha1,
}

#[wasm_bindgen]
impl Sha1Hasher {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn update(&mut self, chunk: &[u8]) {
        self.inner.update(chunk);
    }

    /// Consume the hasher and return the lowercase hexadecimal digest.
    pub fn finalize(self) -> String {
        format!("{:x}", self.inner.finalize())
    }
}

#[cfg(test)]
mod tests {
    use super::Sha1Hasher;

    #[test]
    fn empty_input() {
        assert_eq!(
            Sha1Hasher::new().finalize(),
            "da39a3ee5e6b4b0d3255bfef95601890afd80709"
        );
    }

    #[test]
    fn known_vectors_across_chunk_boundaries() {
        let vectors: &[(&[u8], &str)] = &[
            (b"abc", "a9993e364706816aba3e25717850c26c9cd0d89d"),
            (
                b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
                "84983e441c3bd26ebaae4aa1f95129e5e54670f1",
            ),
        ];
        for (input, expected) in vectors {
            for chunk_size in 1..=input.len() {
                let mut hasher = Sha1Hasher::new();
                for chunk in input.chunks(chunk_size) {
                    hasher.update(chunk);
                    hasher.update(&[]);
                }
                assert_eq!(hasher.finalize(), *expected, "chunk size {chunk_size}");
            }
        }
    }

    #[test]
    fn million_a_stream() {
        let mut hasher = Sha1Hasher::new();
        for _ in 0..1_000 {
            hasher.update(&[b'a'; 1_000]);
        }
        assert_eq!(
            hasher.finalize(),
            "34aa973cd4c4daa4f61eeb2bdbad27316534016f"
        );
    }
}
