use super::{Error, ErrorCode as C, Result};

pub const MAX_PATH_BYTES: usize = 4096;

/// Splits a repository path into segments, enforcing the API path rules: no
/// empty, `.`, `..`, or `.git` (any case) segment, no NUL or backslash, no
/// leading or trailing `/`, and at most 4096 bytes.
pub fn segments(path: &[u8], max_depth: usize) -> Result<Vec<&[u8]>> {
    let invalid = |why: &str| Error::new(C::InvalidPath, format!("invalid path: {why}"));
    if path.is_empty() {
        return Err(invalid("empty"));
    }
    if path.len() > MAX_PATH_BYTES {
        return Err(invalid("longer than 4096 bytes"));
    }
    if path.contains(&0) {
        return Err(invalid("contains NUL"));
    }
    if path.contains(&b'\\') {
        return Err(invalid("contains a backslash"));
    }
    if path.first() == Some(&b'/') || path.last() == Some(&b'/') {
        return Err(invalid("leading or trailing slash"));
    }
    let parts: Vec<&[u8]> = path.split(|b| *b == b'/').collect();
    for part in &parts {
        if part.is_empty() {
            return Err(invalid("empty segment"));
        }
        if *part == b"." || *part == b".." {
            return Err(invalid("dot segment"));
        }
        if part.eq_ignore_ascii_case(b".git") {
            return Err(invalid(".git segment"));
        }
    }
    if parts.len() > max_depth {
        return Err(Error::new(C::PathTooDeep, "path has too many segments"));
    }
    Ok(parts)
}
