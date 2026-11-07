use super::{Error, ErrorCode as C, Oid, Result};
use std::cmp::Ordering;

#[derive(Clone, Debug)]
pub struct Entry {
    /// Mode exactly as stored, so untouched entries keep their bytes.
    pub mode: Vec<u8>,
    pub name: Vec<u8>,
    pub oid: Oid,
}
impl Entry {
    pub fn is_tree(&self) -> bool {
        self.mode == b"40000" || self.mode == b"040000"
    }
}

/// Parses raw tree object bytes (without the object header).
pub fn parse(bytes: &[u8]) -> Result<Vec<Entry>> {
    let invalid = |why: &str| Error::new(C::InvalidTree, format!("invalid tree: {why}"));
    let mut entries = Vec::new();
    let mut rest = bytes;
    while !rest.is_empty() {
        let space = rest
            .iter()
            .position(|b| *b == b' ')
            .ok_or_else(|| invalid("missing mode separator"))?;
        let mode = &rest[..space];
        if mode.is_empty() || mode.len() > 6 || !mode.iter().all(|b| (b'0'..=b'7').contains(b)) {
            return Err(invalid("bad mode"));
        }
        rest = &rest[space + 1..];
        let nul = rest
            .iter()
            .position(|b| *b == 0)
            .ok_or_else(|| invalid("missing name terminator"))?;
        let name = &rest[..nul];
        if name.is_empty() || name.contains(&b'/') {
            return Err(invalid("bad entry name"));
        }
        rest = &rest[nul + 1..];
        if rest.len() < 20 {
            return Err(invalid("truncated object ID"));
        }
        let mut oid = [0u8; 20];
        oid.copy_from_slice(&rest[..20]);
        rest = &rest[20..];
        entries.push(Entry {
            mode: mode.to_vec(),
            name: name.to_vec(),
            oid,
        });
    }
    let mut names: Vec<&[u8]> = entries.iter().map(|e| e.name.as_slice()).collect();
    names.sort_unstable();
    if names.windows(2).any(|w| w[0] == w[1]) {
        return Err(invalid("duplicate entry name"));
    }
    Ok(entries)
}

/// Git's tree order: names compare as bytes, with a tree compared as if its
/// name ended in `/`. So `a-b` < `a.b` < `a/` (tree `a`) < `a0`.
pub fn order(a: &Entry, b: &Entry) -> Ordering {
    let common = a.name.len().min(b.name.len());
    match a.name[..common].cmp(&b.name[..common]) {
        Ordering::Equal => {
            let end = |e: &Entry| {
                e.name
                    .get(common)
                    .copied()
                    .unwrap_or(if e.is_tree() { b'/' } else { 0 })
            };
            end(a).cmp(&end(b))
        }
        other => other,
    }
}

pub fn serialize(entries: &mut [Entry]) -> Vec<u8> {
    entries.sort_by(order);
    let mut out = Vec::with_capacity(
        entries
            .iter()
            .map(|e| e.mode.len() + e.name.len() + 22)
            .sum(),
    );
    for entry in entries.iter() {
        out.extend_from_slice(&entry.mode);
        out.push(b' ');
        out.extend_from_slice(&entry.name);
        out.push(0);
        out.extend_from_slice(&entry.oid);
    }
    out
}
