use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum ErrorCode {
    InvalidState,
    InvalidLimits,
    InvalidMetadata,
    InvalidOid,
    InvalidPath,
    PathTooDeep,
    DuplicatePath,
    PathConflict,
    TooManyChanges,
    FileTooLarge,
    TotalTooLarge,
    MissingPath,
    DeleteDirectory,
    ParentIsFile,
    PutOverDirectory,
    HostResponse,
    TreeHashMismatch,
    InvalidTree,
    TreeTooLarge,
    TooManyTrees,
    HashCollision,
    Compression,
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
