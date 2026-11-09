use serde::Serialize;

#[derive(Debug, Clone, Copy, Serialize)]
pub enum ErrorCode {
    InvalidState,
    InvalidLimits,
    InvalidCursor,
    MissingObject,
    HostLookup,
    HostRange,
    ObjectCountLimit,
    MetadataLimit,
    MemoryLimit,
    Allocation,
    ObjectTooLarge,
    DepthLimit,
    WorkLimit,
    ExpandedLimit,
    OutputLimit,
    InvalidHeader,
    InvalidObject,
    InvalidPath,
    PathNotFound,
    NotBlob,
    InvalidDelta,
    SizeMismatch,
    Zlib,
    Cycle,
    OidMismatch,
    HashCollision,
    RangeChecksum,
}
#[derive(Debug, Serialize)]
pub struct Error {
    pub code: ErrorCode,
    pub message: String,
}
impl Error {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}
impl From<crate::pack::Error> for Error {
    fn from(error: crate::pack::Error) -> Self {
        use crate::pack::ErrorCode as P;
        let code = match error.code {
            P::MemoryLimit => ErrorCode::MemoryLimit,
            P::MetadataLimit => ErrorCode::MetadataLimit,
            P::Allocation => ErrorCode::Allocation,
            P::InvalidLimits => ErrorCode::InvalidLimits,
            P::InvalidDelta => ErrorCode::InvalidDelta,
            _ => ErrorCode::InvalidHeader,
        };
        Self::new(code, error.message)
    }
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:?}: {}", self.code, self.message)
    }
}
impl std::error::Error for Error {}
pub type Result<T> = std::result::Result<T, Error>;
