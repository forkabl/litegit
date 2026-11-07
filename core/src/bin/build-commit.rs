//! Native E2E host: build-commit REQUEST_JSON REPO PACK_OUT [LIMITS_JSON]
//! REQUEST_JSON holds `metadata` and `changes` ({op, path, content_base64?,
//! executable?}). Tree requests are answered with `git cat-file tree` in REPO.
use litegit_core::commit::{CommitBuilder, Error, ErrorCode, Limits, Metadata};
use serde::Deserialize;
use std::process::Command;

#[derive(Deserialize)]
struct Change {
    op: String,
    path: String,
    content_base64: Option<String>,
    executable: Option<bool>,
}
#[derive(Deserialize)]
struct Request {
    metadata: Metadata,
    changes: Vec<Change>,
}

fn fail(code: ErrorCode, message: impl Into<String>) -> Error {
    Error {
        code,
        message: message.into(),
    }
}

fn base64(text: &str) -> Result<Vec<u8>, Error> {
    let value = |c: u8| match c {
        b'A'..=b'Z' => Some(c - b'A'),
        b'a'..=b'z' => Some(c - b'a' + 26),
        b'0'..=b'9' => Some(c - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    };
    let bytes: Vec<u8> = text.bytes().filter(|b| *b != b'=').collect();
    let mut out = Vec::with_capacity(bytes.len() * 3 / 4);
    for chunk in bytes.chunks(4) {
        let mut acc = 0u32;
        for (i, c) in chunk.iter().enumerate() {
            let v = value(*c).ok_or_else(|| fail(ErrorCode::InvalidMetadata, "bad base64"))?;
            acc |= u32::from(v) << (18 - 6 * i);
        }
        let n = chunk.len() * 6 / 8;
        out.extend_from_slice(&acc.to_be_bytes()[1..=n]);
    }
    Ok(out)
}

fn run() -> Result<(), Error> {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 4 {
        return Err(fail(
            ErrorCode::InvalidState,
            "build-commit REQUEST_JSON REPO PACK_OUT [LIMITS_JSON]",
        ));
    }
    let io = |e: std::io::Error| fail(ErrorCode::HostResponse, e.to_string());
    let request: Request = serde_json::from_slice(&std::fs::read(&args[1]).map_err(io)?)
        .map_err(|e| fail(ErrorCode::InvalidMetadata, e.to_string()))?;
    let limits = match args.get(4) {
        Some(json) => serde_json::from_str::<Limits>(json)
            .map_err(|e| fail(ErrorCode::InvalidLimits, e.to_string()))?,
        None => Limits::default(),
    };
    let mut builder = CommitBuilder::new(limits, request.metadata)?;
    for change in request.changes {
        match change.op.as_str() {
            "put" => builder.put(
                change.path.as_bytes(),
                &base64(change.content_base64.as_deref().unwrap_or(""))?,
                change.executable.unwrap_or(false),
            )?,
            "delete" => builder.delete(change.path.as_bytes())?,
            _ => return Err(fail(ErrorCode::InvalidMetadata, "unknown op")),
        }
    }
    let corrupt = std::env::var_os("COMMIT_HOST_CORRUPT").is_some();
    while let Some(oid) = builder.next_request()? {
        let output = Command::new("git")
            .args(["-C", &args[2], "cat-file", "tree", &oid])
            .output()
            .map_err(io)?;
        if !output.status.success() {
            return Err(fail(ErrorCode::HostResponse, "git cat-file failed"));
        }
        let mut bytes = output.stdout;
        if corrupt && let Some(last) = bytes.last_mut() {
            *last ^= 1;
        }
        builder.provide_tree(&bytes)?;
    }
    let out = builder.finish()?;
    std::fs::write(&args[3], &out.pack).map_err(io)?;
    println!(
        "{}",
        serde_json::to_string(&out.summary)
            .map_err(|e| fail(ErrorCode::InvalidState, e.to_string()))?
    );
    Ok(())
}

fn main() {
    if let Err(error) = run() {
        eprintln!(
            "{}",
            serde_json::to_string(&error).unwrap_or_else(|_| error.to_string())
        );
        std::process::exit(1);
    }
}
