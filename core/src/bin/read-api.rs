#[path = "read-pack/store.rs"]
mod store;
use litegit_core::{
    history::{Event, Limits, Query, Session},
    read::{Error, ErrorCode as C, Request, Result},
};
use std::path::Path;
fn run() -> Result<()> {
    let args: Vec<_> = std::env::args().collect();
    if args.len() < 3 {
        return Err(Error::new(
            C::InvalidState,
            "read-api PACK_DIR QUERY_JSON [LIMITS_JSON] [CURSOR_IN] [CURSOR_OUT] [FAULT] | --table PACK_DIR",
        ));
    }
    if args[1] == "--table" {
        println!(
            "{}",
            serde_json::to_string(&store::inventory(Path::new(&args[2]))?)
                .map_err(|_| Error::new(C::InvalidState, "inventory serialization failed"))?
        );
        return Ok(());
    }
    let dir = Path::new(&args[1]);
    let table = store::inventory(dir)?;
    let mut query: Query = serde_json::from_str(&args[2])
        .map_err(|_| Error::new(C::InvalidObject, "invalid query JSON"))?;
    let limits: Limits = serde_json::from_str(args.get(3).map_or("{}", String::as_str))
        .map_err(|_| Error::new(C::InvalidLimits, "invalid limits JSON"))?;
    if let Query::History { cursor, .. } = &mut query
        && let Some(path) = args.get(4).filter(|s| s.as_str() != "-")
    {
        if std::fs::metadata(path).map_err(store::io)?.len() > limits.max_cursor_bytes as u64 {
            return Err(Error::new(C::MetadataLimit, "max_cursor_bytes exceeded"));
        }
        *cursor = Some(std::fs::read(path).map_err(store::io)?);
    }
    let mut session = Session::new(query, limits)?;
    loop {
        match session.next_event()? {
            Event::Request(Request::Lookup { oids }) => {
                let rows: Vec<_> = oids
                    .iter()
                    .map(|oid| {
                        if args.get(6).is_some_and(|v| v == "missing") {
                            None
                        } else {
                            table.get(oid).cloned()
                        }
                    })
                    .collect();
                session.provide_lookup(&rows)?;
            }
            Event::Request(Request::Ranges { ranges }) => {
                let mut bytes = store::ranges(dir, ranges)?;
                if args.get(6).is_some_and(|s| s == "short") {
                    bytes.pop();
                }
                session.provide_ranges(&bytes)?;
            }
            Event::Done(report) => {
                let size = report.cursor.as_ref().map_or(0, Vec::len);
                if let Some(path) = args.get(5).filter(|s| s.as_str() != "-") {
                    std::fs::write(path, report.cursor.as_deref().unwrap_or(&[]))
                        .map_err(store::io)?;
                }
                println!(
                    "{}",
                    serde_json::json!({"kind":"done","result":report.result,"summary":report.summary,"work":report.work,"cursor_size":size})
                );
                break;
            }
        }
    }
    Ok(())
}
fn main() {
    if let Err(e) = run() {
        eprintln!(
            "{}",
            serde_json::to_string(&e).unwrap_or_else(|_| e.to_string())
        );
        std::process::exit(1);
    }
}
