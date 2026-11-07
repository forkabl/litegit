use litegit_core::pack::{Error, ErrorCode, Indexer, Limits, Result};
use std::io::{Read, Seek, SeekFrom};
fn io_error(error: std::io::Error) -> Error {
    Error {
        code: ErrorCode::HostRange,
        message: error.to_string(),
    }
}
fn run() -> Result<()> {
    let args: Vec<_> = std::env::args().collect();
    if args.len() < 3 {
        return Err(Error {
            code: ErrorCode::InvalidState,
            message: "index-pack PACK IDX [LIMITS_JSON] [CHUNK_SIZE]".into(),
        });
    }
    let limits = if let Some(json) = args.get(3) {
        serde_json::from_str(json).map_err(|e| Error {
            code: ErrorCode::InvalidLimits,
            message: e.to_string(),
        })?
    } else {
        Limits::default()
    };
    let chunk_size = args
        .get(4)
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(65536)
        .clamp(1, 262144);
    let mut file = std::fs::File::open(&args[1]).map_err(io_error)?;
    let mut seed = [0; 16];
    std::fs::File::open("/dev/urandom")
        .map_err(io_error)?
        .read_exact(&mut seed)
        .map_err(io_error)?;
    let mut indexer = Indexer::new(limits, seed)?;
    let fault = args.get(5).map(String::as_str).unwrap_or("");
    let mut bytes = vec![0; chunk_size];
    loop {
        let n = file.read(&mut bytes).map_err(io_error)?;
        if n == 0 {
            break;
        }
        indexer.push(&bytes[..n])?;
    }
    indexer.end_input()?;
    if fault == "no-pending" {
        indexer.provide(&[])?;
    }
    let mut injected = false;
    while let Some(request) = indexer.next_request()? {
        bytes.resize(request.length, 0);
        let shifted = !injected && fault == "shifted";
        file.seek(SeekFrom::Start(request.offset + u64::from(shifted)))
            .map_err(io_error)?;
        if shifted {
            bytes.fill(0);
            let _ = file.read(&mut bytes).map_err(io_error)?;
        } else {
            file.read_exact(&mut bytes).map_err(io_error)?;
        }
        if !injected {
            match fault {
                "short" => {
                    bytes.pop();
                }
                "long" => bytes.push(0),
                "header" => {
                    if bytes.len() > 12 {
                        bytes[12] ^= 1;
                    }
                }
                "changed" if bytes.len() > 13 => {
                    bytes[13] ^= 1;
                }
                _ => {}
            }
            injected = true;
        }
        indexer.provide(&bytes)?;
    }
    let out = indexer.finish()?;
    std::fs::write(&args[2], &out.idx).map_err(io_error)?;
    std::fs::write(format!("{}.types", args[2]), &out.object_types).map_err(io_error)?;
    println!(
        "{}",
        serde_json::to_string(&out.summary).map_err(|e| Error {
            code: ErrorCode::InvalidState,
            message: e.to_string()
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
