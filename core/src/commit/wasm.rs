use super::{CommitBuilder, Error, ErrorCode, Limits, Metadata};
use wasm_bindgen::prelude::*;

/// JavaScript `CommitBuilder`. Errors throw a JSON string `{code,message}`.
#[wasm_bindgen(js_name = CommitBuilder)]
pub struct WasmCommitBuilder {
    inner: Option<CommitBuilder>,
}
#[wasm_bindgen(js_name = CommitResult)]
pub struct WasmCommitResult {
    pack: Vec<u8>,
    summary: String,
}
#[wasm_bindgen(js_class = CommitResult)]
impl WasmCommitResult {
    /// Transfers the pack bytes once.
    pub fn pack(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.pack)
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
fn invalid(code: ErrorCode, message: impl Into<String>) -> JsValue {
    js_error(Error::new(code, message))
}

#[wasm_bindgen(js_class = CommitBuilder)]
impl WasmCommitBuilder {
    #[wasm_bindgen(constructor)]
    pub fn new(
        metadata_json: String,
        limits_json: Option<String>,
    ) -> std::result::Result<WasmCommitBuilder, JsValue> {
        let metadata: Metadata = serde_json::from_str(&metadata_json)
            .map_err(|e| invalid(ErrorCode::InvalidMetadata, e.to_string()))?;
        let limits = match limits_json {
            Some(json) => serde_json::from_str::<Limits>(&json)
                .map_err(|e| invalid(ErrorCode::InvalidLimits, e.to_string()))?,
            None => Limits::default(),
        };
        Ok(Self {
            inner: Some(CommitBuilder::new(limits, metadata).map_err(js_error)?),
        })
    }
    pub fn put(
        &mut self,
        path: String,
        content: &[u8],
        executable: bool,
    ) -> std::result::Result<(), JsValue> {
        self.core()?
            .put(path.as_bytes(), content, executable)
            .map_err(js_error)
    }
    pub fn delete(&mut self, path: String) -> std::result::Result<(), JsValue> {
        self.core()?.delete(path.as_bytes()).map_err(js_error)
    }
    /// Hex tree ID to provide next, or `undefined` when done.
    pub fn next_request(&mut self) -> std::result::Result<Option<String>, JsValue> {
        self.core()?.next_request().map_err(js_error)
    }
    pub fn provide_tree(&mut self, bytes: &[u8]) -> std::result::Result<(), JsValue> {
        self.core()?.provide_tree(bytes).map_err(js_error)
    }
    pub fn finish(&mut self) -> std::result::Result<WasmCommitResult, JsValue> {
        let core = self
            .inner
            .take()
            .ok_or_else(|| invalid(ErrorCode::InvalidState, "builder consumed"))?;
        let output = core.finish().map_err(js_error)?;
        Ok(WasmCommitResult {
            summary: serde_json::to_string(&output.summary)
                .map_err(|e| invalid(ErrorCode::InvalidState, e.to_string()))?,
            pack: output.pack,
        })
    }
}
impl WasmCommitBuilder {
    fn core(&mut self) -> std::result::Result<&mut CommitBuilder, JsValue> {
        self.inner
            .as_mut()
            .ok_or_else(|| invalid(ErrorCode::InvalidState, "builder consumed"))
    }
}
