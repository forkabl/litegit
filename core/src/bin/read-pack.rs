#[path = "read-pack/store.rs"]
mod store;
use litegit_core::read::{Error, ErrorCode as C, Event, Generator, Limits, Request, Result};
use std::{
    io::{Read, Seek, SeekFrom, Write},
    path::Path,
};
fn run() -> Result<()> {
    let args: Vec<_> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("--table") {
        let dir = args
            .get(2)
            .ok_or_else(|| Error::new(C::InvalidState, "read-pack --table PACK_DIR"))?;
        println!(
            "{}",
            serde_json::to_string(&store::inventory(Path::new(dir))?)
                .map_err(|_| Error::new(C::InvalidState, "table serialization failed"))?
        );
        return Ok(());
    }
    if args.len() < 5 {
        return Err(Error::new(
            C::InvalidState,
            "read-pack PACK_DIR OUT_PACK WANTS_JSON HAVES_JSON [LIMITS_JSON] [FAULT]",
        ));
    }
    let dir = Path::new(&args[1]);
    let table = store::inventory(dir)?;
    let wants: Vec<String> = serde_json::from_str(&args[3])
        .map_err(|_| Error::new(C::InvalidObject, "invalid wants"))?;
    let haves: Vec<String> = serde_json::from_str(&args[4])
        .map_err(|_| Error::new(C::InvalidObject, "invalid haves"))?;
    let limits: Limits = serde_json::from_str(args.get(5).map_or("{}", String::as_str))
        .map_err(|_| Error::new(C::InvalidLimits, "invalid limits"))?;
    let fault = args.get(6).map(String::as_str);
    let mut generator = Generator::new(&wants, &haves, limits)?;
    let mut output = std::fs::File::create(&args[2]).map_err(store::io)?;
    loop {
        match generator.next_event()? {
            Event::Request(Request::Lookup { oids }) => {
                let rows: Vec<_> = oids
                    .iter()
                    .map(|oid| {
                        if fault == Some("missing") {
                            None
                        } else {
                            table.get(oid).cloned()
                        }
                    })
                    .collect();
                generator.provide_lookup(&rows)?;
            }
            Event::Request(Request::Ranges { ranges }) => {
                let mut bytes = Vec::new();
                for range in ranges {
                    let mut file = std::fs::File::open(dir.join(format!("{}.pack", range.pack_id)))
                        .map_err(store::io)?;
                    file.seek(SeekFrom::Start(range.offset))
                        .map_err(store::io)?;
                    let start = bytes.len();
                    bytes.resize(start + range.length, 0);
                    file.read_exact(&mut bytes[start..]).map_err(store::io)?;
                }
                if fault == Some("short") {
                    bytes.pop();
                }
                generator.provide_ranges(&bytes)?;
            }
            Event::Chunk(bytes) => output.write_all(&bytes).map_err(store::io)?,
            Event::Done(summary) => {
                println!(
                    "{}",
                    serde_json::to_string(&summary)
                        .map_err(|_| Error::new(C::InvalidState, "summary serialization failed"))?
                );
                break;
            }
        }
    }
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
