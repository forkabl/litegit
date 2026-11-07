// Original implementation of Git's documented delta format. No vendored code.
use super::{Error, ErrorCode as C, Result};

pub(crate) fn varint(bytes: &[u8], pos: &mut usize) -> Result<u64> {
    let mut value = 0u64;
    for shift in (0..=63).step_by(7) {
        let byte = *bytes
            .get(*pos)
            .ok_or_else(|| Error::new(C::InvalidDelta, "truncated delta varint"))?;
        *pos += 1;
        let bits = u64::from(byte & 127);
        if bits > u64::MAX >> shift {
            return Err(Error::new(C::InvalidDelta, "delta varint overflow"));
        }
        value |= bits << shift;
        if byte & 128 == 0 {
            return Ok(value);
        }
    }
    Err(Error::new(C::InvalidDelta, "delta varint overflow"))
}
pub(crate) fn sizes(bytes: &[u8]) -> Result<(u64, u64, usize)> {
    let mut pos = 0;
    let base = varint(bytes, &mut pos)?;
    let result = varint(bytes, &mut pos)?;
    Ok((base, result, pos))
}
pub(crate) fn apply(base: &[u8], data: &[u8], out: &mut [u8]) -> Result<()> {
    let (base_size, result_size, mut pos) = sizes(data)?;
    if base_size != base.len() as u64 || result_size != out.len() as u64 {
        return Err(Error::new(
            C::InvalidDelta,
            "delta base/result size mismatch",
        ));
    }
    let mut written = 0usize;
    while pos < data.len() {
        let op = data[pos];
        pos += 1;
        let source;
        if op & 128 != 0 {
            let mut offset = 0usize;
            let mut length = 0usize;
            for bit in 0..7 {
                if op & (1 << bit) != 0 {
                    let byte = *data
                        .get(pos)
                        .ok_or_else(|| Error::new(C::InvalidDelta, "truncated copy instruction"))?;
                    pos += 1;
                    if bit < 4 {
                        offset |= usize::from(byte) << (8 * bit);
                    } else {
                        length |= usize::from(byte) << (8 * (bit - 4));
                    }
                }
            }
            if length == 0 {
                length = 65536;
            }
            source = offset
                .checked_add(length)
                .and_then(|end| base.get(offset..end))
                .ok_or_else(|| Error::new(C::InvalidDelta, "copy outside base"))?;
        } else if op != 0 {
            let end = pos + usize::from(op);
            source = data
                .get(pos..end)
                .ok_or_else(|| Error::new(C::InvalidDelta, "truncated literal"))?;
            pos = end;
        } else {
            return Err(Error::new(C::InvalidDelta, "reserved delta opcode"));
        }
        let end = written
            .checked_add(source.len())
            .ok_or_else(|| Error::new(C::InvalidDelta, "result overflow"))?;
        out.get_mut(written..end)
            .ok_or_else(|| Error::new(C::InvalidDelta, "instructions exceed result"))?
            .copy_from_slice(source);
        written = end;
    }
    if written != out.len() {
        return Err(Error::new(C::InvalidDelta, "instructions underfill result"));
    }
    Ok(())
}
