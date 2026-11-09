use crate::read;
use serde::{Deserialize, Serialize};
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct Limits {
    #[serde(default = "reader_limits", deserialize_with = "deserialize_reader")]
    pub reader: read::Limits,
    pub max_commits: usize,
    pub page_work: usize,
    pub max_tree_entries: usize,
    pub max_metadata_bytes: usize,
    pub max_cursor_bytes: usize,
    pub max_work: u64,
    pub max_files: usize,
    pub max_patch_files: usize,
    pub max_changed_lines: usize,
    pub max_patch_bytes: usize,
    pub max_file_patch_bytes: usize,
    pub max_diff_tokens: usize,
    pub rename_limit: usize,
}
fn reader_limits() -> read::Limits {
    read::Limits {
        max_compressed_bytes: (1u64 << 31) - 1,
        ..read::Limits::default()
    }
}
fn deserialize_reader<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<read::Limits, D::Error> {
    let mut value = serde_json::Value::deserialize(deserializer)?;
    let object = value
        .as_object_mut()
        .ok_or_else(|| serde::de::Error::custom("reader limits must be an object"))?;
    object
        .entry("max_compressed_bytes")
        .or_insert_with(|| serde_json::json!((1u64 << 31) - 1));
    serde_json::from_value(value).map_err(serde::de::Error::custom)
}
impl Default for Limits {
    fn default() -> Self {
        Self {
            reader: reader_limits(),
            max_commits: 50000,
            page_work: 1000,
            max_tree_entries: 100000,
            max_metadata_bytes: 16 << 20,
            max_cursor_bytes: 2 << 20,
            max_work: 5_000_000,
            max_files: 3000,
            max_patch_files: 300,
            max_changed_lines: 20000,
            max_patch_bytes: 1 << 20,
            max_file_patch_bytes: 500 << 10,
            max_diff_tokens: 200000,
            rename_limit: 1000,
        }
    }
}
impl Limits {
    pub(crate) fn validate(&self) -> read::Result<()> {
        self.reader.validate()?;
        if self.max_commits > 100000
            || self.max_tree_entries > 100000
            || self.page_work == 0
            || self.page_work > 10000
            || self.max_metadata_bytes > 32 << 20
            || self.max_cursor_bytes > 8 << 20
            || self.max_work > 50_000_000
            || self.max_files > 3000
            || self.max_patch_files > 300
            || self.max_changed_lines > 20000
            || self.max_patch_bytes > 1 << 20
            || self.max_file_patch_bytes > 500 << 10
            || self.max_diff_tokens > 200000
            || self.rename_limit > 1000
        {
            return Err(read::Error::new(
                read::ErrorCode::InvalidLimits,
                "read API limits exceed supported bounds",
            ));
        }
        Ok(())
    }
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Query {
    Commit {
        oid: String,
    },
    History {
        oid: String,
        repo: String,
        rev: String,
        #[serde(default)]
        path: Option<String>,
        #[serde(default = "page_limit")]
        limit: usize,
        #[serde(skip)]
        cursor: Option<Vec<u8>>,
    },
    MergeBase {
        a: String,
        b: String,
    },
    Tree {
        oid: String,
        #[serde(default)]
        path: String,
        #[serde(default)]
        recursive: bool,
    },
    TreeDiff {
        old_tree: String,
        new_tree: String,
        #[serde(default)]
        patch: bool,
        #[serde(default)]
        path: Option<String>,
    },
    BlobDiff {
        old_oid: Option<String>,
        new_oid: Option<String>,
        #[serde(default)]
        patch: bool,
    },
    Compare {
        base: String,
        head: String,
        #[serde(default)]
        patch: bool,
        #[serde(default)]
        path: Option<String>,
    },
}
fn page_limit() -> usize {
    30
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Person {
    pub name: String,
    pub email: String,
    pub time: i64,
    pub tz: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Commit {
    pub oid: String,
    pub tree: String,
    pub parents: Vec<String>,
    pub author: Person,
    pub committer: Person,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_encoding: Option<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Entry {
    pub name: String,
    pub path: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub mode: String,
    pub oid: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<usize>,
}
#[derive(Clone, Debug, Serialize)]
pub struct Report {
    pub result: serde_json::Value,
    pub summary: read::Summary,
    pub work: u64,
    pub cursor: Option<Vec<u8>>,
}
