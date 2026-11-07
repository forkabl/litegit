use gix_pack::data::entry::Header;
use litegit_core::read::{Error, ErrorCode as C, Kind, Location, Result, entry_header};
use std::{
    collections::{BTreeMap, BTreeSet},
    io::{Read, Seek, SeekFrom},
    path::Path,
};

pub type Table = BTreeMap<String, Location>;
pub fn io(error: std::io::Error) -> Error {
    Error::new(C::HostRange, error.to_string())
}
fn be32(bytes: &[u8]) -> Result<u32> {
    Ok(u32::from_be_bytes(
        bytes
            .try_into()
            .map_err(|_| Error::new(C::HostLookup, "short index"))?,
    ))
}
pub fn inventory(dir: &Path) -> Result<Table> {
    let mut records = Vec::new();
    let mut entries = std::fs::read_dir(dir)
        .map_err(io)?
        .collect::<std::io::Result<Vec<_>>>()
        .map_err(io)?;
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("idx") {
            continue;
        }
        let pack_id = path
            .file_stem()
            .and_then(|s| s.to_str())
            .ok_or_else(|| Error::new(C::HostLookup, "invalid pack name"))?
            .to_string();
        let idx = std::fs::read(&path).map_err(io)?;
        if idx.len() < 1072 || idx[..8] != [255, b't', b'O', b'c', 0, 0, 0, 2] {
            return Err(Error::new(C::HostLookup, "idx v2 required"));
        }
        let count = be32(&idx[1028..1032])? as usize;
        if count > 100_000 || idx.len() < 1072 + count * 28 {
            return Err(Error::new(C::HostLookup, "invalid index count"));
        }
        let mut hash = gix_hash::hasher(gix_hash::Kind::Sha1);
        hash.update(&idx[..idx.len() - 20]);
        if hash
            .try_finalize()
            .map_err(|_| Error::new(C::HashCollision, "index hash collision"))?
            .as_slice()
            != &idx[idx.len() - 20..]
        {
            return Err(Error::new(C::HostLookup, "invalid index checksum"));
        }
        let mut file = std::fs::File::open(dir.join(format!("{pack_id}.pack"))).map_err(io)?;
        let size = file.metadata().map_err(io)?.len();
        if size < 32 {
            return Err(Error::new(C::HostLookup, "short pack"));
        }
        file.seek(SeekFrom::End(-20)).map_err(io)?;
        let mut trailer = [0; 20];
        file.read_exact(&mut trailer).map_err(io)?;
        if trailer != idx[idx.len() - 40..idx.len() - 20] {
            return Err(Error::new(C::HostLookup, "index/pack checksum mismatch"));
        }
        let mut offsets = Vec::with_capacity(count);
        for i in 0..count {
            let offset = be32(&idx[1032 + 24 * count + 4 * i..1036 + 24 * count + 4 * i])?;
            let offset = if offset & 0x8000_0000 == 0 {
                u64::from(offset)
            } else {
                let pos = 1032 + 28 * count + 8 * (offset & 0x7fff_ffff) as usize;
                u64::from_be_bytes(
                    idx.get(pos..pos + 8)
                        .ok_or_else(|| Error::new(C::HostLookup, "invalid large offset"))?
                        .try_into()
                        .map_err(|_| Error::new(C::HostLookup, "invalid offset"))?,
                )
            };
            let raw_oid: [u8; 20] = idx[1032 + 20 * i..1052 + 20 * i]
                .try_into()
                .map_err(|_| Error::new(C::HostLookup, "bad OID"))?;
            let oid = gix_hash::ObjectId::from(raw_oid).to_string();
            offsets.push((offset, oid));
        }
        offsets.sort_unstable();
        for (i, (offset, oid)) in offsets.iter().enumerate() {
            let end = offsets.get(i + 1).map_or(size - 20, |r| r.0);
            if *offset < 12 || end <= *offset {
                return Err(Error::new(C::HostLookup, "invalid indexed span"));
            }
            file.seek(SeekFrom::Start(*offset)).map_err(io)?;
            let mut bytes = [0; 32];
            let n = (end - offset).min(32) as usize;
            file.read_exact(&mut bytes[..n]).map_err(io)?;
            let header = entry_header(&bytes[..n], *offset)?.header;
            records.push((oid.clone(), pack_id.clone(), *offset, end, header));
        }
    }
    let by_id: BTreeMap<_, _> = records
        .iter()
        .enumerate()
        .map(|(i, r)| (r.0.clone(), i))
        .collect();
    let by_offset: BTreeMap<_, _> = records
        .iter()
        .enumerate()
        .map(|(i, r)| ((r.1.clone(), r.2), i))
        .collect();
    let mut table = Table::new();
    for start in 0..records.len() {
        let mut index = start;
        let mut seen = BTreeSet::new();
        let kind = loop {
            if !seen.insert(index) || seen.len() > 4096 {
                return Err(Error::new(C::Cycle, "inventory delta chain cycle/depth"));
            }
            let (_, pack_id, offset, _, header) = &records[index];
            match header {
                Header::Commit => break Kind::Commit,
                Header::Tree => break Kind::Tree,
                Header::Blob => break Kind::Blob,
                Header::Tag => break Kind::Tag,
                Header::OfsDelta { base_distance } => {
                    let base = Header::verified_base_pack_offset(*offset, *base_distance)
                        .ok_or_else(|| Error::new(C::HostLookup, "invalid OFS base"))?;
                    index = *by_offset
                        .get(&(pack_id.clone(), base))
                        .ok_or_else(|| Error::new(C::MissingObject, "missing OFS base"))?;
                }
                Header::RefDelta { base_id } => {
                    index = *by_id
                        .get(&base_id.to_string())
                        .ok_or_else(|| Error::new(C::MissingObject, "missing REF base"))?
                }
            }
        };
        let (oid, pack_id, offset, end, _) = &records[start];
        table.entry(oid.clone()).or_insert_with(|| Location {
            pack_id: pack_id.clone(),
            offset: *offset,
            end_offset: *end,
            kind,
        });
    }
    Ok(table)
}

pub fn ranges(dir: &Path, ranges: Vec<litegit_core::read::Range>) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    for range in ranges {
        let mut file =
            std::fs::File::open(dir.join(format!("{}.pack", range.pack_id))).map_err(io)?;
        file.seek(SeekFrom::Start(range.offset)).map_err(io)?;
        let start = bytes.len();
        bytes.resize(start + range.length, 0);
        file.read_exact(&mut bytes[start..]).map_err(io)?;
    }
    Ok(bytes)
}
