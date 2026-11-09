use super::*;
use wasm_bindgen::prelude::*;
fn js(error: Error) -> JsValue {
    JsValue::from_str(
        &serde_json::to_string(&error).unwrap_or_else(|_| {
            "{\"code\":\"InvalidState\",\"message\":\"read API failed\"}".into()
        }),
    )
}
#[wasm_bindgen]
pub struct ReadSession {
    inner: Session,
    cursor: Option<Vec<u8>>,
}
#[wasm_bindgen]
impl ReadSession {
    #[wasm_bindgen(constructor)]
    pub fn new(
        query_json: &str,
        limits_json: Option<String>,
        cursor_bytes: Option<Vec<u8>>,
    ) -> std::result::Result<Self, JsValue> {
        if query_json.len() > 10 << 20 || limits_json.as_ref().is_some_and(|s| s.len() > 8192) {
            return Err(js(Error::new(
                C::InvalidLimits,
                "read request JSON exceeds limit",
            )));
        }
        let limits = serde_json::from_str(limits_json.as_deref().unwrap_or("{}"))
            .map_err(|_| js(Error::new(C::InvalidLimits, "invalid read limits")))?;
        let mut query: Query = serde_json::from_str(query_json)
            .map_err(|_| js(Error::new(C::InvalidObject, "invalid read query")))?;
        if let Query::History { cursor, .. } = &mut query {
            *cursor = cursor_bytes;
        } else if cursor_bytes.is_some() {
            return Err(js(Error::new(
                C::InvalidCursor,
                "cursor only applies to history",
            )));
        }
        Ok(Self {
            inner: Session::new(query, limits).map_err(js)?,
            cursor: None,
        })
    }
    pub fn next_event(&mut self) -> std::result::Result<String, JsValue> {
        let value = match self.inner.next_event().map_err(js)? {
            Event::Request(r) => serde_json::to_value(r),
            Event::Done(report) => {
                self.cursor = report.cursor;
                Ok(
                    serde_json::json!({"kind":"done","result":report.result,"cursor_size":self.cursor.as_ref().map_or(0,Vec::len),"summary":report.summary,"work":report.work}),
                )
            }
        };
        value.map(|v| v.to_string()).map_err(|_| {
            js(Error::new(
                C::InvalidState,
                "read event serialization failed",
            ))
        })
    }
    pub fn take_cursor(&mut self) -> Vec<u8> {
        self.cursor.take().unwrap_or_default()
    }
    pub fn provide_lookup(&mut self, json: &str) -> std::result::Result<(), JsValue> {
        if json.len() > 65536 {
            self.inner.fail();
            return Err(js(Error::new(C::HostLookup, "lookup JSON exceeds limit")));
        }
        let rows: Vec<Option<Location>> = serde_json::from_str(json).map_err(|_| {
            self.inner.fail();
            js(Error::new(C::HostLookup, "invalid lookup JSON"))
        })?;
        self.inner.provide_lookup(&rows).map_err(js)
    }
    pub fn provide_ranges(&mut self, bytes: &[u8]) -> std::result::Result<(), JsValue> {
        self.inner.provide_ranges(bytes).map_err(js)
    }
}

#[wasm_bindgen]
pub fn inspect_history_cursor(bytes: &[u8]) -> std::result::Result<String, JsValue> {
    let binding = super::inspect_cursor(bytes).map_err(js)?;
    serde_json::to_string(&binding).map_err(|_| {
        js(Error::new(
            C::InvalidCursor,
            "cursor binding serialization failed",
        ))
    })
}
