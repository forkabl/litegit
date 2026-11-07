use super::{Error, ErrorCode, Limits, Merger};
use wasm_bindgen::prelude::*;

/// JavaScript `PackMerger`. Errors throw a JSON string `{code,message}`.
#[wasm_bindgen(js_name = PackMerger)]
pub struct WasmPackMerger {
    inner: Option<Merger>,
}
#[wasm_bindgen(js_name = MergeResult)]
pub struct WasmMergeResult {
    tail: Vec<u8>,
    idx: Vec<u8>,
    summary: String,
}
#[wasm_bindgen(js_class = MergeResult)]
impl WasmMergeResult {
    /// Remaining merged-pack bytes, ending with the trailer. Transferred once.
    pub fn tail(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.tail)
    }
    /// The merged idx v2. Transferred once.
    pub fn idx(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.idx)
    }
    pub fn summary(&self) -> String {
        self.summary.clone()
    }
}

fn js_error(error: Error) -> JsValue {
    JsValue::from_str(
        &serde_json::to_string(&error).unwrap_or_else(|_| "{\"code\":\"InvalidState\"}".into()),
    )
}

#[wasm_bindgen(js_class = PackMerger)]
impl WasmPackMerger {
    #[wasm_bindgen(constructor)]
    pub fn new(limits_json: Option<String>) -> std::result::Result<WasmPackMerger, JsValue> {
        let limits = match limits_json {
            Some(json) => serde_json::from_str::<Limits>(&json)
                .map_err(|e| js_error(Error::new(ErrorCode::InvalidLimits, e.to_string())))?,
            None => Limits::default(),
        };
        Ok(Self {
            inner: Some(Merger::new(limits).map_err(js_error)?),
        })
    }
    /// Pack sizes are JavaScript numbers; packs are below 2^31 bytes.
    pub fn add_pack(&mut self, size: f64, idx: &[u8]) -> std::result::Result<(), JsValue> {
        if !(32.0..=f64::from(u32::MAX)).contains(&size) || size.fract() != 0.0 {
            return Err(js_error(Error::new(
                ErrorCode::InvalidIndex,
                "invalid pack size",
            )));
        }
        self.core()?.add_pack(size as u64, idx).map_err(js_error)
    }
    pub fn seal(&mut self) -> std::result::Result<usize, JsValue> {
        self.core()?.seal().map_err(js_error)
    }
    /// JSON `{pack, offset, length}`, or `undefined` once all input is read.
    pub fn next_request(&mut self) -> std::result::Result<Option<String>, JsValue> {
        self.core()?
            .next_request()
            .map_err(js_error)?
            .map(|r| {
                serde_json::to_string(&r)
                    .map_err(|e| js_error(Error::new(ErrorCode::InvalidState, e.to_string())))
            })
            .transpose()
    }
    pub fn provide(&mut self, bytes: &[u8]) -> std::result::Result<(), JsValue> {
        self.core()?.provide(bytes).map_err(js_error)
    }
    pub fn take_output(&mut self) -> std::result::Result<Vec<u8>, JsValue> {
        Ok(self.core()?.take_output())
    }
    pub fn finish(&mut self) -> std::result::Result<WasmMergeResult, JsValue> {
        let core = self
            .inner
            .take()
            .ok_or_else(|| js_error(Error::new(ErrorCode::InvalidState, "merger consumed")))?;
        let out = core.finish().map_err(js_error)?;
        Ok(WasmMergeResult {
            summary: serde_json::to_string(&out.summary)
                .map_err(|e| js_error(Error::new(ErrorCode::InvalidState, e.to_string())))?,
            tail: out.tail,
            idx: out.idx,
        })
    }
}
impl WasmPackMerger {
    fn core(&mut self) -> std::result::Result<&mut Merger, JsValue> {
        self.inner
            .as_mut()
            .ok_or_else(|| js_error(Error::new(ErrorCode::InvalidState, "merger consumed")))
    }
}
