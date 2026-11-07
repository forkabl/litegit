use super::{Error, ErrorCode as C, Oid, Result};

/// One object of a source pack, from its idx v2.
pub struct IdxEntry {
    pub oid: Oid,
    pub offset: u32,
    pub crc: u32,
}

fn be32(bytes: &[u8], at: usize) -> u32 {
    u32::from_be_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]])
}

/// Validates an idx v2 (magic, fanout, sorted unique IDs, offsets inside the
/// pack, idx checksum) and returns its entries. Offsets must be below 2^31,
/// matching the indexer's pack bound.
pub fn parse(idx: &[u8], pack_size: u64) -> Result<Vec<IdxEntry>> {
    let invalid = |why: &str| Error::new(C::InvalidIndex, format!("invalid idx: {why}"));
    if idx.len() < 1072 || idx[..8] != [255, b't', b'O', b'c', 0, 0, 0, 2] {
        return Err(invalid("not an idx v2"));
    }
    let count = be32(idx, 8 + 255 * 4) as usize;
    let expected = count
        .checked_mul(28)
        .and_then(|n| n.checked_add(1072))
        .ok_or_else(|| invalid("object count overflow"))?;
    if idx.len() != expected {
        return Err(invalid("unexpected length (large offsets are unsupported)"));
    }
    let mut hash = gix_hash::hasher(gix_hash::Kind::Sha1);
    hash.update(&idx[..idx.len() - 20]);
    if super::digest(hash)?[..] != idx[idx.len() - 20..] {
        return Err(Error::new(C::IndexChecksum, "idx checksum mismatch"));
    }
    let mut previous = 0;
    for bucket in 0..256 {
        let n = be32(idx, 8 + bucket * 4);
        if n < previous {
            return Err(invalid("fanout decreases"));
        }
        previous = n;
    }
    let oids = 1032;
    let crcs = oids + count * 20;
    let offsets = crcs + count * 4;
    if pack_size < 32 || pack_size > u64::from(u32::MAX) {
        return Err(invalid("pack size out of range"));
    }
    let mut entries = Vec::with_capacity(count);
    for i in 0..count {
        let mut oid = [0u8; 20];
        oid.copy_from_slice(&idx[oids + i * 20..oids + i * 20 + 20]);
        if i > 0 && entries.last().is_some_and(|e: &IdxEntry| e.oid >= oid) {
            return Err(invalid("object IDs are not sorted and unique"));
        }
        if usize::from(oid[0]) > 0 && be32(idx, 8 + (usize::from(oid[0]) - 1) * 4) as usize > i
            || be32(idx, 8 + usize::from(oid[0]) * 4) as usize <= i
        {
            return Err(invalid("fanout does not match object IDs"));
        }
        let offset = be32(idx, offsets + i * 4);
        if offset & 0x8000_0000 != 0 || offset < 12 || u64::from(offset) >= pack_size - 20 {
            return Err(invalid("offset outside the pack"));
        }
        entries.push(IdxEntry {
            oid,
            offset,
            crc: be32(idx, crcs + i * 4),
        });
    }
    Ok(entries)
}

/// Writes an idx v2 for entries already sorted by object ID.
pub fn write(entries: &[(Oid, u32, u32)], pack_checksum: &Oid) -> Result<Vec<u8>> {
    let mut idx = Vec::with_capacity(1072 + entries.len() * 28);
    idx.extend_from_slice(&[255, b't', b'O', b'c', 0, 0, 0, 2]);
    let mut buckets = [0u32; 256];
    for (oid, _, _) in entries {
        buckets[usize::from(oid[0])] += 1;
    }
    let mut sum = 0u32;
    for n in buckets {
        sum += n;
        idx.extend_from_slice(&sum.to_be_bytes());
    }
    for (oid, _, _) in entries {
        idx.extend_from_slice(oid);
    }
    for (_, _, crc) in entries {
        idx.extend_from_slice(&crc.to_be_bytes());
    }
    for (_, offset, _) in entries {
        idx.extend_from_slice(&offset.to_be_bytes());
    }
    idx.extend_from_slice(pack_checksum);
    let mut hash = gix_hash::hasher(gix_hash::Kind::Sha1);
    hash.update(&idx);
    idx.extend_from_slice(&super::digest(hash)?);
    Ok(idx)
}
