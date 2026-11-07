//! Native E2E host: merge-packs OUT_PACK OUT_IDX LIMITS_JSON PACK IDX [PACK IDX ...]
//! Answers range requests with file reads and streams the merged pack to disk.
use litegit_core::compact::{Error, ErrorCode, Limits, Merger};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};

fn io(error: std::io::Error) -> Error {
    Error {
        code: ErrorCode::HostRange,
        message: error.to_string(),
    }
}

fn run() -> Result<(), Error> {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 6 || !args.len().is_multiple_of(2) {
        return Err(Error {
            code: ErrorCode::InvalidState,
            message: "merge-packs OUT_PACK OUT_IDX LIMITS_JSON PACK IDX [PACK IDX ...]".into(),
        });
    }
    let limits: Limits = serde_json::from_str(&args[3]).map_err(|e| Error {
        code: ErrorCode::InvalidLimits,
        message: e.to_string(),
    })?;
    let mut merger = Merger::new(limits)?;
    let mut packs = Vec::new();
    for pair in args[4..].chunks(2) {
        let file = File::open(&pair[0]).map_err(io)?;
        let size = file.metadata().map_err(io)?.len();
        merger.add_pack(size, &std::fs::read(&pair[1]).map_err(io)?)?;
        packs.push(file);
    }
    let short = std::env::var_os("MERGE_HOST_SHORT").is_some();
    let mut out = File::create(&args[1]).map_err(io)?;
    let mut buffer = Vec::new();
    while let Some(request) = merger.next_request()? {
        let file = &mut packs[request.pack];
        file.seek(SeekFrom::Start(request.offset)).map_err(io)?;
        buffer.resize(request.length, 0);
        file.read_exact(&mut buffer).map_err(io)?;
        let length = if short {
            buffer.len() - 1
        } else {
            buffer.len()
        };
        merger.provide(&buffer[..length])?;
        out.write_all(&merger.take_output()).map_err(io)?;
    }
    out.write_all(&merger.take_output()).map_err(io)?;
    let result = merger.finish()?;
    out.write_all(&result.tail).map_err(io)?;
    std::fs::write(&args[2], &result.idx).map_err(io)?;
    println!(
        "{}",
        serde_json::to_string(&result.summary).map_err(|e| Error {
            code: ErrorCode::InvalidState,
            message: e.to_string(),
        })?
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
