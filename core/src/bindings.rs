use crate::pack::{self, Indexer, Limits};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub struct PackIndexer {
    inner: Option<Indexer>,
}
#[wasm_bindgen]
pub struct IndexOutput {
    object_types: Vec<u8>,
    idx: Vec<u8>,
    summary: String,
}
#[wasm_bindgen]
impl IndexOutput {
    pub fn object_types(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.object_types)
    }
    pub fn idx(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.idx)
    }
    pub fn summary(&self) -> String {
        self.summary.clone()
    }
}
fn js_error(error: pack::Error) -> JsValue {
    JsValue::from_str(
        &serde_json::to_string(&error).unwrap_or_else(|_| "{\"code\":\"InvalidState\"}".into()),
    )
}
#[wasm_bindgen]
impl PackIndexer {
    #[wasm_bindgen(constructor)]
    pub fn new(
        limits_json: Option<String>,
        seed: &[u8],
    ) -> std::result::Result<PackIndexer, JsValue> {
        let limits = match limits_json {
            Some(json) => serde_json::from_str::<Limits>(&json).map_err(|e| {
                js_error(pack::Error::new(
                    pack::ErrorCode::InvalidLimits,
                    e.to_string(),
                ))
            })?,
            None => Limits::default(),
        };
        Ok(Self {
            inner: Some(
                Indexer::new(
                    limits,
                    seed.try_into().map_err(|_| {
                        js_error(pack::Error::new(
                            pack::ErrorCode::InvalidLimits,
                            "seed must contain 16 random bytes",
                        ))
                    })?,
                )
                .map_err(js_error)?,
            ),
        })
    }
    pub fn push(&mut self, bytes: &[u8]) -> std::result::Result<(), JsValue> {
        self.core()?.push(bytes).map_err(js_error)
    }
    pub fn end_input(&mut self) -> std::result::Result<(), JsValue> {
        self.core()?.end_input().map_err(js_error)
    }
    pub fn next_request(&mut self) -> std::result::Result<Option<String>, JsValue> {
        self.core()?
            .next_request()
            .map_err(js_error)?
            .map(|r| {
                serde_json::to_string(&r).map_err(|e| {
                    js_error(pack::Error::new(
                        pack::ErrorCode::InvalidState,
                        e.to_string(),
                    ))
                })
            })
            .transpose()
    }
    pub fn provide(&mut self, bytes: &[u8]) -> std::result::Result<(), JsValue> {
        self.core()?.provide(bytes).map_err(js_error)
    }
    pub fn finish(&mut self) -> std::result::Result<IndexOutput, JsValue> {
        let core = self.inner.take().ok_or_else(|| {
            js_error(pack::Error::new(
                pack::ErrorCode::InvalidState,
                "indexer consumed",
            ))
        })?;
        let out = core.finish().map_err(js_error)?;
        Ok(IndexOutput {
            object_types: out.object_types,
            idx: out.idx,
            summary: serde_json::to_string(&out.summary).map_err(|e| {
                js_error(pack::Error::new(
                    pack::ErrorCode::InvalidState,
                    e.to_string(),
                ))
            })?,
        })
    }
}
impl PackIndexer {
    fn core(&mut self) -> std::result::Result<&mut Indexer, JsValue> {
        self.inner.as_mut().ok_or_else(|| {
            js_error(pack::Error::new(
                pack::ErrorCode::InvalidState,
                "indexer consumed",
            ))
        })
    }
}
