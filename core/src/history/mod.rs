mod bindings;
mod graph;
pub(crate) mod tree;
mod types;
use crate::read::{self, Error, ErrorCode as C, Kind, Location, Request, Result};
pub use graph::{CursorBinding, inspect_cursor};
use read::protocol::{Driver, DriverEvent, Io};
use read::store::Store;
use std::{collections::BTreeMap, rc::Rc};
pub use types::{Commit, Entry, Limits, Person, Query, Report};
#[derive(Debug)]
pub enum Event {
    Request(Request),
    Done(Report),
}
pub struct Session {
    driver: Driver<Report>,
}
impl Session {
    pub fn new(query: Query, limits: Limits) -> Result<Self> {
        limits.validate()?;
        if let Query::History {
            cursor: Some(bytes),
            ..
        } = &query
            && bytes.len() > limits.max_cursor_bytes
        {
            return Err(Error::new(C::MetadataLimit, "max_cursor_bytes exceeded"));
        }
        let io = Io::default();
        let engine = Engine {
            store: Store::new(limits.reader.clone(), io.clone())?,
            limits,
            commits: BTreeMap::new(),
            graph: BTreeMap::new(),
            path_cache: BTreeMap::new(),
            trees: BTreeMap::new(),
            metadata: 0,
            work: 0,
            cursor: None,
        };
        Ok(Self {
            driver: Driver::new(io, engine.run(query)),
        })
    }
    pub fn next_event(&mut self) -> Result<Event> {
        match self.driver.next_event()? {
            DriverEvent::Request(r) => Ok(Event::Request(r)),
            DriverEvent::Done(r) => Ok(Event::Done(r)),
            _ => {
                self.driver.fail();
                Err(Error::new(C::InvalidState, "unexpected read API payload"))
            }
        }
    }
    pub fn provide_lookup(&mut self, rows: &[Option<Location>]) -> Result<()> {
        self.driver.provide_lookup(rows)
    }
    pub fn provide_ranges(&mut self, bytes: &[u8]) -> Result<()> {
        self.driver.provide_ranges(bytes)
    }
    fn fail(&mut self) {
        self.driver.fail();
    }
}
pub(crate) struct Engine {
    pub store: Store,
    pub limits: Limits,
    commits: BTreeMap<String, Rc<Commit>>,
    graph: BTreeMap<String, Rc<graph::Meta>>,
    path_cache: BTreeMap<(String, String), Option<Entry>>,
    trees: BTreeMap<String, Rc<Vec<Entry>>>,
    metadata: usize,
    pub work: u64,
    cursor: Option<Vec<u8>>,
}
impl Engine {
    pub fn step(&mut self, n: u64) -> Result<()> {
        self.work = self
            .work
            .checked_add(n)
            .filter(|n| *n <= self.limits.max_work)
            .ok_or_else(|| Error::new(C::WorkLimit, "read API work limit exceeded"))?;
        Ok(())
    }
    pub(crate) fn metadata(&mut self, n: usize) -> Result<()> {
        self.metadata = self
            .metadata
            .checked_add(n)
            .filter(|n| *n <= self.limits.max_metadata_bytes)
            .ok_or_else(|| Error::new(C::MetadataLimit, "read API metadata limit exceeded"))?;
        self.store.charge(n)
    }
    pub(crate) fn value<T: serde::Serialize>(&mut self, value: &T) -> Result<serde_json::Value> {
        struct Count(usize);
        impl std::io::Write for Count {
            fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
                self.0 = self
                    .0
                    .checked_add(b.len())
                    .filter(|n| *n <= 8 << 20)
                    .ok_or_else(|| std::io::Error::other("result byte limit"))?;
                Ok(b.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let mut n = Count(0);
        serde_json::to_writer(&mut n, value)
            .map_err(|_| Error::new(C::OutputLimit, "read result exceeds 8 MiB"))?;
        self.store.charge(n.0.saturating_mul(2))?;
        serde_json::to_value(value)
            .map_err(|_| Error::new(C::InvalidObject, "result serialization failed"))
    }
    async fn run(mut self, query: Query) -> Result<Report> {
        let result = match query {
            Query::Commit { oid } => {
                let c = self.commit(&oid).await?;
                self.value(c.as_ref())
            }
            Query::History {
                oid,
                repo,
                rev,
                path,
                limit,
                cursor,
            } => Ok(self.history(oid, repo, rev, path, limit, cursor).await?),
            Query::MergeBase { a, b } => {
                Ok(serde_json::json!({"a":a,"b":b,"merge_base":self.merge_base(&a,&b).await?}))
            }
            Query::Tree {
                oid,
                path,
                recursive,
            } => Ok(self.list_tree(&oid, &path, recursive).await?),
            Query::TreeDiff {
                old_tree,
                new_tree,
                patch,
                path,
            } => Ok(self
                .tree_diff(&old_tree, &new_tree, patch, path.as_deref())
                .await?),
            Query::BlobDiff {
                old_oid,
                new_oid,
                patch,
            } => Ok(self
                .blob_diff(old_oid.as_deref(), new_oid.as_deref(), patch)
                .await?),
            Query::Compare {
                base,
                head,
                patch,
                path,
            } => {
                let common = self.merge_base(&base, &head).await?;
                let (ahead, behind) = self.ahead_behind(&base, &head).await?;
                let tree = match &common {
                    Some(oid) => Some(self.commit(oid).await?.tree.clone()),
                    None => None,
                };
                let h = self.commit(&head).await?;
                let mut diff = self
                    .tree_diff(
                        tree.as_deref().unwrap_or(""),
                        &h.tree,
                        patch,
                        path.as_deref(),
                    )
                    .await?;
                let object = diff
                    .as_object_mut()
                    .ok_or_else(|| Error::new(C::InvalidState, "invalid compare result"))?;
                object.insert("base".into(), base.into());
                object.insert("head".into(), head.into());
                object.insert("merge_base".into(), serde_json::json!(common));
                object.insert("ahead".into(), ahead.into());
                object.insert("behind".into(), behind.into());
                Ok(diff)
            }
        }?;
        Ok(Report {
            result,
            summary: self.store.summary(),
            work: self.work,
            cursor: self.cursor,
        })
    }
}
