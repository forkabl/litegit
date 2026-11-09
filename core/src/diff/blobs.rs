use crate::{
    history::{Engine, Limits},
    read::{Error, ErrorCode as C, Kind, Result},
};
use gix_imara_diff::{Algorithm, Diff, InternedInput};
use serde::Serialize;
use std::fmt::{self, Write};
#[derive(Clone, Debug, Serialize)]
pub struct BlobDiff {
    pub binary: bool,
    pub additions: usize,
    pub deletions: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub patch: Option<String>,
    pub truncated: bool,
}
pub fn is_binary(bytes: &[u8]) -> bool {
    bytes[..bytes.len().min(8000)].contains(&0)
}
fn lines(bytes: &[u8]) -> usize {
    if bytes.is_empty() {
        0
    } else {
        bytes.iter().filter(|b| **b == b'\n').count() + usize::from(!bytes.ends_with(b"\n"))
    }
}
struct Bounded {
    text: String,
    max: usize,
}
impl Write for Bounded {
    fn write_str(&mut self, s: &str) -> fmt::Result {
        if self.text.len().saturating_add(s.len()) > self.max {
            return Err(fmt::Error);
        }
        self.text.push_str(s);
        Ok(())
    }
}
fn lossy(mut bytes: &[u8], writer: &mut impl Write) -> fmt::Result {
    while !bytes.is_empty() {
        match std::str::from_utf8(bytes) {
            Ok(s) => {
                writer.write_str(s)?;
                break;
            }
            Err(e) => {
                let valid = e.valid_up_to();
                if valid > 0 {
                    writer
                        .write_str(std::str::from_utf8(&bytes[..valid]).map_err(|_| fmt::Error)?)?;
                }
                writer.write_char('\u{fffd}')?;
                let skip = e.error_len().unwrap_or(bytes.len() - valid);
                bytes = &bytes[valid + skip..];
            }
        }
    }
    Ok(())
}
fn line(writer: &mut impl Write, prefix: char, bytes: &[u8]) -> fmt::Result {
    writer.write_char(prefix)?;
    lossy(bytes, writer)?;
    if !bytes.ends_with(b"\n") {
        writer.write_str("\n\\ No newline at end of file\n")?;
    }
    Ok(())
}
fn range(writer: &mut impl Write, start: usize, len: usize) -> fmt::Result {
    let start = if len == 0 { start } else { start + 1 };
    write!(writer, "{start}")?;
    if len != 1 {
        write!(writer, ",{len}")?;
    }
    Ok(())
}
fn patch(input: &InternedInput<&[u8]>, diff: &Diff, writer: &mut impl Write) -> fmt::Result {
    let hunks: Vec<_> = diff.hunks().collect();
    let mut i = 0;
    let mut scanned = 0;
    let mut function: &[u8] = &[];
    while i < hunks.len() {
        let first = i;
        let start_a = (hunks[i].before.start as usize).saturating_sub(3);
        let start_b = (hunks[i].after.start as usize).saturating_sub(3);
        let mut last = i;
        while last + 1 < hunks.len()
            && hunks[last + 1].before.start <= hunks[last].before.end.saturating_add(6)
        {
            last += 1;
        }
        let end_a = (hunks[last].before.end as usize + 3).min(input.before.len());
        let end_b = (hunks[last].after.end as usize + 3).min(input.after.len());
        writer.write_str("@@ -")?;
        range(writer, start_a, end_a - start_a)?;
        writer.write_str(" +")?;
        range(writer, start_b, end_b - start_b)?;
        writer.write_str(" @@")?;
        // Git's default find-function rule: the nearest earlier old-image
        // line starting with an ASCII letter, '_' or '$'. Scan forward only
        // once, retaining the previous match across hunks, and truncate to
        // 80 bytes before trimming trailing ASCII whitespace like xdiff.
        for token in &input.before[scanned..start_a] {
            let bytes = input.interner[*token];
            if bytes
                .first()
                .is_some_and(|b| b.is_ascii_alphabetic() || matches!(b, b'_' | b'$'))
            {
                function = bytes[..bytes.len().min(80)].trim_ascii_end();
            }
        }
        scanned = start_a;
        if !function.is_empty() {
            writer.write_char(' ')?;
            lossy(function, writer)?;
        }
        writer.write_char('\n')?;
        let mut a = start_a;
        for h in &hunks[first..=last] {
            for token in &input.before[a..h.before.start as usize] {
                line(writer, ' ', input.interner[*token])?;
            }
            for token in &input.before[h.before.start as usize..h.before.end as usize] {
                line(writer, '-', input.interner[*token])?;
            }
            for token in &input.after[h.after.start as usize..h.after.end as usize] {
                line(writer, '+', input.interner[*token])?;
            }
            a = h.before.end as usize;
        }
        for token in &input.before[a..end_a] {
            line(writer, ' ', input.interner[*token])?;
        }
        i = last + 1;
    }
    Ok(())
}
pub fn diff_blobs(
    before: &[u8],
    after: &[u8],
    include_patch: bool,
    limits: &Limits,
) -> Result<BlobDiff> {
    limits.validate()?;
    if before.len() > limits.reader.max_object_bytes || after.len() > limits.reader.max_object_bytes
    {
        return Err(Error::new(C::ObjectTooLarge, "max_object_bytes exceeded"));
    }
    if is_binary(before) || is_binary(after) {
        return Ok(BlobDiff {
            binary: true,
            additions: 0,
            deletions: 0,
            patch: None,
            truncated: false,
        });
    }
    let count = lines(before).saturating_add(lines(after));
    if count > limits.max_diff_tokens {
        return Err(Error::new(C::WorkLimit, "max_diff_tokens exceeded"));
    }
    let input = InternedInput::new(before, after);
    let mut diff = Diff::compute(Algorithm::Myers, &input);
    diff.postprocess_lines(&input);
    let additions = diff.count_additions() as usize;
    let deletions = diff.count_removals() as usize;
    let mut truncated = false;
    let output = if include_patch && additions + deletions > limits.max_changed_lines {
        truncated = true;
        None
    } else if include_patch {
        let mut writer = Bounded {
            text: String::new(),
            max: limits.max_file_patch_bytes,
        };
        if patch(&input, &diff, &mut writer).is_err() {
            truncated = true;
            None
        } else {
            Some(writer.text)
        }
    } else {
        None
    };
    Ok(BlobDiff {
        binary: false,
        additions,
        deletions,
        patch: output,
        truncated,
    })
}
impl Engine {
    pub(crate) async fn blob_diff(
        &mut self,
        old: Option<&str>,
        new: Option<&str>,
        include_patch: bool,
    ) -> Result<serde_json::Value> {
        let before = if let Some(oid) = old {
            Some(self.store.read(oid, Some(Kind::Blob)).await?)
        } else {
            None
        };
        let after = if let Some(oid) = new {
            Some(self.store.read(oid, Some(Kind::Blob)).await?)
        } else {
            None
        };
        let a = before.as_ref().map_or(&[][..], |o| o.bytes.as_slice());
        let b = after.as_ref().map_or(&[][..], |o| o.bytes.as_slice());
        let result = self.text_diff(a, b, include_patch)?;
        if let Some(o) = before {
            self.store.release(o.bytes);
        }
        if let Some(o) = after {
            self.store.release(o.bytes);
        }
        self.value(&result)
    }
    pub(crate) async fn blob_bytes(&mut self, oid: Option<&str>) -> Result<Vec<u8>> {
        if let Some(oid) = oid {
            Ok(self.store.read(oid, Some(Kind::Blob)).await?.bytes)
        } else {
            Ok(Vec::new())
        }
    }
    pub(crate) fn text_diff(
        &mut self,
        a: &[u8],
        b: &[u8],
        include_patch: bool,
    ) -> Result<BlobDiff> {
        self.text_diff_with(a, b, include_patch, &self.limits.clone())
    }
    pub(crate) fn text_diff_with(
        &mut self,
        a: &[u8],
        b: &[u8],
        include_patch: bool,
        limits: &Limits,
    ) -> Result<BlobDiff> {
        if is_binary(a) || is_binary(b) {
            return diff_blobs(a, b, include_patch, limits);
        }
        let count = lines(a) + lines(b);
        if count > limits.max_diff_tokens {
            return Err(Error::new(C::WorkLimit, "max_diff_tokens exceeded"));
        }
        let budget = count.saturating_mul(128).saturating_add(
            if include_patch {
                limits.max_file_patch_bytes * 4
            } else {
                0
            } + 4096,
        );
        self.store.charge(budget)?;
        self.step(count as u64)?;
        let result = diff_blobs(a, b, include_patch, limits);
        self.store.uncharge(budget);
        result
    }
}
