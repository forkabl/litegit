use super::{Error, ErrorCode, Event, Generator, Limits, Location};
use serde::de::{self, SeqAccess, Visitor};
use wasm_bindgen::prelude::*;
fn js_error(error: Error) -> JsValue {
    JsValue::from_str(&serde_json::to_string(&error).unwrap_or_else(|_| {
        "{\"code\":\"InvalidState\",\"message\":\"serialization failed\"}".into()
    }))
}
#[wasm_bindgen]
pub struct PackGenerator {
    inner: Generator,
    chunk: Option<Vec<u8>>,
}
#[wasm_bindgen]
impl PackGenerator {
    #[wasm_bindgen(constructor)]
    pub fn new(
        wants_json: &str,
        haves_json: &str,
        limits_json: Option<String>,
        count_only: Option<bool>,
    ) -> std::result::Result<Self, JsValue> {
        if wants_json.len().saturating_add(haves_json.len()) > 8 * 1024 * 1024 {
            return Err(js_error(Error::new(
                ErrorCode::ObjectCountLimit,
                "root JSON exceeds limit",
            )));
        }

        let limits: Limits = serde_json::from_str(limits_json.as_deref().unwrap_or("{}"))
            .map_err(|_| js_error(Error::new(ErrorCode::InvalidLimits, "invalid limits")))?;
        Ok(Self {
            inner: if count_only.unwrap_or(false) {
                Generator::new_count(&roots(wants_json)?, limits)
            } else {
                Generator::new(&roots(wants_json)?, &roots(haves_json)?, limits)
            }
            .map_err(js_error)?,
            chunk: None,
        })
    }
    pub fn next_event(&mut self) -> std::result::Result<String, JsValue> {
        if self.chunk.is_some() {
            return Err(js_error(Error::new(
                ErrorCode::InvalidState,
                "take the output chunk before advancing",
            )));
        }
        let value = match self.inner.next_event().map_err(js_error)? {
            Event::Request(request) => serde_json::to_value(request),
            Event::Chunk(bytes) => {
                let size = bytes.len();
                self.chunk = Some(bytes);
                Ok(serde_json::json!({ "kind": "chunk", "length": size }))
            }
            Event::Done(summary) => Ok(serde_json::json!({ "kind": "done", "summary": summary })),
        }
        .map_err(|_| {
            js_error(Error::new(
                ErrorCode::InvalidState,
                "event serialization failed",
            ))
        })?;
        Ok(value.to_string())
    }
    pub fn provide_lookup(&mut self, json: &str) -> std::result::Result<(), JsValue> {
        if json.len() > 65536 {
            self.inner.fail();
            return Err(js_error(Error::new(
                ErrorCode::HostLookup,
                "lookup JSON exceeds limit",
            )));
        }
        let rows: Vec<Option<Location>> = serde_json::from_str(json).map_err(|_| {
            self.inner.fail();
            js_error(Error::new(ErrorCode::HostLookup, "invalid lookup JSON"))
        })?;
        self.inner.provide_lookup(&rows).map_err(js_error)
    }
    pub fn provide_ranges(&mut self, bytes: &[u8]) -> std::result::Result<(), JsValue> {
        self.inner.provide_ranges(bytes).map_err(js_error)
    }
    pub fn take_chunk(&mut self) -> std::result::Result<Vec<u8>, JsValue> {
        self.chunk.take().ok_or_else(|| {
            js_error(Error::new(
                ErrorCode::InvalidState,
                "no output chunk pending",
            ))
        })
    }
}

struct Root(String);
impl<'de> serde::Deserialize<'de> for Root {
    fn deserialize<D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<Self, D::Error> {
        struct OidVisitor;
        impl<'de> Visitor<'de> for OidVisitor {
            type Value = Root;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a SHA-1 OID")
            }
            fn visit_str<E: de::Error>(self, value: &str) -> std::result::Result<Root, E> {
                if value.len() != 40 || !value.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return Err(E::custom("invalid OID"));
                }
                Ok(Root(value.to_owned()))
            }
        }
        deserializer.deserialize_str(OidVisitor)
    }
}
fn roots(json: &str) -> std::result::Result<Vec<String>, JsValue> {
    struct RootsVisitor;
    impl<'de> Visitor<'de> for RootsVisitor {
        type Value = Vec<String>;
        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("a bounded list of OIDs")
        }
        fn visit_seq<A: SeqAccess<'de>>(
            self,
            mut seq: A,
        ) -> std::result::Result<Vec<String>, A::Error> {
            let mut roots = Vec::new();
            while let Some(Root(oid)) = seq.next_element()? {
                if roots.len() == 100_000 {
                    return Err(de::Error::custom("too many roots"));
                }
                roots
                    .try_reserve(1)
                    .map_err(|_| de::Error::custom("root allocation failed"))?;
                roots.push(oid);
            }
            Ok(roots)
        }
    }
    use serde::Deserializer;
    let mut decoder = serde_json::Deserializer::from_str(json);
    let value = decoder.deserialize_seq(RootsVisitor).map_err(|_| {
        js_error(Error::new(
            ErrorCode::InvalidObject,
            "invalid or oversized root list",
        ))
    })?;
    decoder
        .end()
        .map_err(|_| js_error(Error::new(ErrorCode::InvalidObject, "trailing root JSON")))?;
    Ok(value)
}

#[wasm_bindgen]
pub struct ObjectReader {
    inner: super::ObjectReader,
    object: Option<Vec<u8>>,
}
#[wasm_bindgen]
impl ObjectReader {
    #[wasm_bindgen(constructor)]
    pub fn new(oids_json: &str, limits_json: Option<String>) -> std::result::Result<Self, JsValue> {
        if oids_json.len() > 8 * 1024 * 1024 {
            return Err(js_error(Error::new(
                ErrorCode::ObjectCountLimit,
                "root JSON exceeds limit",
            )));
        }
        let limits: Limits = serde_json::from_str(limits_json.as_deref().unwrap_or("{}"))
            .map_err(|_| js_error(Error::new(ErrorCode::InvalidLimits, "invalid limits")))?;
        Ok(Self {
            inner: super::ObjectReader::new(&roots(oids_json)?, limits).map_err(js_error)?,
            object: None,
        })
    }
    pub fn next_event(&mut self) -> std::result::Result<String, JsValue> {
        if self.object.is_some() {
            return Err(js_error(Error::new(
                ErrorCode::InvalidState,
                "take the object before advancing",
            )));
        }
        let value = match self.inner.next_event().map_err(js_error)? {
            super::ObjectEvent::Request(request) => serde_json::to_value(request),
            super::ObjectEvent::Object(object) => {
                self.object = Some(object.bytes);
                Ok(serde_json::json!({ "kind": "object", "oid": object.oid, "type": object.kind, "size": object.size }))
            }
            super::ObjectEvent::Done(summary) => Ok(serde_json::json!({ "kind": "done", "summary": summary })),
        }.map_err(|_| js_error(Error::new(ErrorCode::InvalidState, "event serialization failed")))?;
        Ok(value.to_string())
    }
    pub fn provide_lookup(&mut self, json: &str) -> std::result::Result<(), JsValue> {
        let rows = lookup_rows(json).map_err(|error| {
            self.inner.fail();
            js_error(error)
        })?;
        self.inner.provide_lookup(&rows).map_err(js_error)
    }
    pub fn provide_ranges(&mut self, bytes: &[u8]) -> std::result::Result<(), JsValue> {
        self.inner.provide_ranges(bytes).map_err(js_error)
    }
    pub fn take_object(&mut self) -> std::result::Result<Vec<u8>, JsValue> {
        self.object
            .take()
            .ok_or_else(|| js_error(Error::new(ErrorCode::InvalidState, "no object pending")))
    }
}

#[wasm_bindgen]
pub struct PathLookup {
    inner: super::PathLookup,
}
#[wasm_bindgen]
impl PathLookup {
    #[wasm_bindgen(constructor)]
    pub fn new(
        commit_oid: &str,
        path: &str,
        limits_json: Option<String>,
    ) -> std::result::Result<Self, JsValue> {
        let limits: Limits = serde_json::from_str(limits_json.as_deref().unwrap_or("{}"))
            .map_err(|_| js_error(Error::new(ErrorCode::InvalidLimits, "invalid limits")))?;
        Ok(Self {
            inner: super::PathLookup::new(commit_oid, path, limits).map_err(js_error)?,
        })
    }
    pub fn next_event(&mut self) -> std::result::Result<String, JsValue> {
        let value = match self.inner.next_event().map_err(js_error)? {
            super::PathEvent::Request(request) => serde_json::to_value(request),
            super::PathEvent::Done(result) => Ok(serde_json::json!({ "kind": "done", "oid": result.oid, "mode": result.mode, "summary": result.summary })),
        }.map_err(|_| js_error(Error::new(ErrorCode::InvalidState, "event serialization failed")))?;
        Ok(value.to_string())
    }
    pub fn provide_lookup(&mut self, json: &str) -> std::result::Result<(), JsValue> {
        let rows = lookup_rows(json).map_err(|error| {
            self.inner.fail();
            js_error(error)
        })?;
        self.inner.provide_lookup(&rows).map_err(js_error)
    }
    pub fn provide_ranges(&mut self, bytes: &[u8]) -> std::result::Result<(), JsValue> {
        self.inner.provide_ranges(bytes).map_err(js_error)
    }
}
fn lookup_rows(json: &str) -> super::Result<Vec<Option<Location>>> {
    if json.len() > 65536 {
        return Err(Error::new(
            ErrorCode::HostLookup,
            "lookup JSON exceeds limit",
        ));
    }
    serde_json::from_str(json).map_err(|_| Error::new(ErrorCode::HostLookup, "invalid lookup JSON"))
}
