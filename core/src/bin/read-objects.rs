#[path = "read-pack/store.rs"]
mod store;
use litegit_core::read::{
    Error, ErrorCode as C, Limits, ObjectEvent, ObjectReader, PathEvent, PathLookup, Request,
    Result,
};
use std::path::Path;
fn run() -> Result<()> {
    let args: Vec<_> = std::env::args().collect();
    if args.len() < 5 {
        return Err(Error::new(
            C::InvalidState,
            "read-objects objects PACK_DIR OUTPUT_DIR OIDS_JSON [LIMITS_JSON] [FAULT] | path PACK_DIR COMMIT PATH [LIMITS_JSON] [FAULT]",
        ));
    }
    let dir = Path::new(&args[2]);
    let table = store::inventory(dir)?;
    let limits: Limits = serde_json::from_str(args.get(5).map_or("{}", String::as_str))
        .map_err(|_| Error::new(C::InvalidLimits, "invalid limits"))?;
    let fault = args.get(6).map(String::as_str);
    let rows = |oids: &[String]| -> Vec<_> {
        oids.iter()
            .map(|oid| {
                if fault == Some("missing") {
                    None
                } else {
                    table.get(oid).cloned()
                }
            })
            .collect()
    };
    let ranges = |ranges| -> Result<_> {
        let mut bytes = store::ranges(dir, ranges)?;
        if fault == Some("short") {
            bytes.pop();
        }
        Ok(bytes)
    };
    if args[1] == "objects" {
        let oids: Vec<String> = serde_json::from_str(&args[4])
            .map_err(|_| Error::new(C::InvalidObject, "invalid OID list"))?;
        let mut reader = ObjectReader::new(&oids, limits)?;
        let output = Path::new(&args[3]);
        std::fs::create_dir_all(output).map_err(store::io)?;
        let mut ordinal = 0;
        loop {
            match reader.next_event()? {
                ObjectEvent::Request(Request::Lookup { oids }) => {
                    reader.provide_lookup(&rows(&oids))?
                }
                ObjectEvent::Request(Request::Ranges { ranges: spans }) => {
                    reader.provide_ranges(&ranges(spans)?)?
                }
                ObjectEvent::Object(object) => {
                    std::fs::write(output.join(format!("{ordinal}.bin")), &object.bytes)
                        .map_err(store::io)?;
                    println!(
                        "{}",
                        serde_json::json!({ "kind": "object", "oid": object.oid, "type": object.kind, "size": object.size, "ordinal": ordinal })
                    );
                    ordinal += 1;
                }
                ObjectEvent::Done(summary) => {
                    println!(
                        "{}",
                        serde_json::json!({ "kind": "done", "summary": summary })
                    );
                    break;
                }
            }
        }
    } else if args[1] == "path" {
        let mut lookup = PathLookup::new(&args[3], &args[4], limits)?;
        loop {
            match lookup.next_event()? {
                PathEvent::Request(Request::Lookup { oids }) => {
                    lookup.provide_lookup(&rows(&oids))?
                }
                PathEvent::Request(Request::Ranges { ranges: spans }) => {
                    lookup.provide_ranges(&ranges(spans)?)?
                }
                PathEvent::Done(result) => {
                    println!(
                        "{}",
                        serde_json::json!({ "kind": "done", "oid": result.oid, "mode": result.mode, "summary": result.summary })
                    );
                    break;
                }
            }
        }
    } else {
        return Err(Error::new(C::InvalidState, "unknown read mode"));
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
