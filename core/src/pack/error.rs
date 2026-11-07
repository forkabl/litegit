use serde::Serialize;

#[derive(Debug, Clone, Copy, Serialize)]
pub enum ErrorCode {
    InvalidState,
    InvalidLimits,
    CompressedLimit,
    ObjectCountLimit,
    MetadataLimit,
    MemoryLimit,
    Allocation,
    ObjectTooLarge,
    DeltaResultLimit,
    ExpandedLimit,
    DepthLimit,
    WorkLimit,
    InvalidHeader,
    UnsupportedVersion,
    Truncated,
    ObjectCountMismatch,
    Zlib,
    SizeMismatch,
    PackChecksum,
    HashCollision,
    MissingBase,
    DuplicateObject,
    InvalidOffset,
    Cycle,
    InvalidDelta,
    HostRange,
    RangeChecksum,
}

#[derive(Debug, Serialize)]
pub struct Error {
    pub code: ErrorCode,
    pub message: String,
}
impl Error {
    pub(crate) fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:?}: {}", self.code, self.message)
    }
}
impl std::error::Error for Error {}
pub type Result<T> = std::result::Result<T, Error>;
