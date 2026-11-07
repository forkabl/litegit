use super::{Error, ErrorCode as C, ReadObject, Result, Summary};
use serde::{Deserialize, Serialize};
use std::{
    cell::RefCell,
    future::{Future, poll_fn},
    pin::Pin,
    rc::Rc,
    task::{Context, Poll, Waker},
};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Commit = 1,
    Tree = 2,
    Blob = 3,
    Tag = 4,
}
impl Kind {
    pub(crate) fn git(self) -> gix_object::Kind {
        match self {
            Self::Commit => gix_object::Kind::Commit,
            Self::Tree => gix_object::Kind::Tree,
            Self::Blob => gix_object::Kind::Blob,
            Self::Tag => gix_object::Kind::Tag,
        }
    }
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Location {
    pub pack_id: String,
    pub offset: u64,
    pub end_offset: u64,
    #[serde(rename = "type")]
    pub kind: Kind,
}
#[derive(Clone, Debug, Serialize)]
pub struct Range {
    pub pack_id: String,
    pub offset: u64,
    pub length: usize,
}
#[derive(Clone, Debug, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Request {
    Lookup { oids: Vec<String> },
    Ranges { ranges: Vec<Range> },
}
#[derive(Debug)]
pub enum Event {
    Request(Request),
    Chunk(Vec<u8>),
    Done(Summary),
}
pub(crate) enum Answer {
    Lookup(Vec<Option<Location>>),
    Ranges(Vec<u8>),
}
#[derive(Default)]
struct Exchange {
    request: Option<Request>,
    answer: Option<Answer>,
    chunk: Option<Vec<u8>>,
    object: Option<ReadObject>,
}
#[derive(Clone, Default)]
pub(crate) struct Io(Rc<RefCell<Exchange>>);
impl Io {
    pub async fn request(&self, request: Request) -> Answer {
        self.0.borrow_mut().request = Some(request);
        poll_fn(|_| {
            self.0
                .borrow_mut()
                .answer
                .take()
                .map_or(Poll::Pending, Poll::Ready)
        })
        .await
    }
    pub async fn emit(&self, chunk: Vec<u8>) {
        self.0.borrow_mut().chunk = Some(chunk);
        poll_fn(|_| {
            if self.0.borrow().chunk.is_none() {
                Poll::Ready(())
            } else {
                Poll::Pending
            }
        })
        .await
    }
    pub async fn emit_object(&self, object: ReadObject) {
        self.0.borrow_mut().object = Some(object);
        poll_fn(|_| {
            if self.0.borrow().object.is_none() {
                Poll::Ready(())
            } else {
                Poll::Pending
            }
        })
        .await
    }
}

pub(crate) enum DriverEvent<T> {
    Request(Request),
    Chunk(Vec<u8>),
    Object(ReadObject),
    Done(T),
}

/// A polled future is a local coroutine only: no executor, clock, thread or JS callback.
pub(crate) struct Driver<T> {
    io: Io,
    task: Pin<Box<dyn Future<Output = Result<T>>>>,
    done: Option<T>,
    failed: bool,
}
impl<T: Clone> Driver<T> {
    pub(crate) fn new(io: Io, task: impl Future<Output = Result<T>> + 'static) -> Self {
        Self {
            io,
            task: Box::pin(task),
            done: None,
            failed: false,
        }
    }
    pub(crate) fn next_event(&mut self) -> Result<DriverEvent<T>> {
        if self.failed {
            return Err(Error::new(C::InvalidState, "generator failed"));
        }
        if let Some(summary) = &self.done {
            return Ok(DriverEvent::Done(summary.clone()));
        }
        let mut context = Context::from_waker(Waker::noop());
        match self.task.as_mut().poll(&mut context) {
            Poll::Ready(Ok(summary)) => {
                self.done = Some(summary.clone());
                Ok(DriverEvent::Done(summary))
            }
            Poll::Ready(Err(error)) => {
                self.failed = true;
                Err(error)
            }
            Poll::Pending => {
                let mut io = self.io.0.borrow_mut();
                if let Some(chunk) = io.chunk.take() {
                    Ok(DriverEvent::Chunk(chunk))
                } else if let Some(object) = io.object.take() {
                    Ok(DriverEvent::Object(object))
                } else if let Some(request) = &io.request {
                    Ok(DriverEvent::Request(request.clone()))
                } else {
                    self.failed = true;
                    Err(Error::new(
                        C::InvalidState,
                        "coroutine suspended without an event",
                    ))
                }
            }
        }
    }
    pub(crate) fn fail(&mut self) {
        self.failed = true;
    }
    pub fn provide_lookup(&mut self, rows: &[Option<Location>]) -> Result<()> {
        let result = self.accept_lookup(rows);
        if result.is_err() {
            self.failed = true;
        }
        result
    }
    fn accept_lookup(&mut self, rows: &[Option<Location>]) -> Result<()> {
        if self.failed || self.done.is_some() {
            return Err(Error::new(
                C::InvalidState,
                "generator is not accepting responses",
            ));
        }
        let mut io = self.io.0.borrow_mut();
        let Some(Request::Lookup { oids }) = &io.request else {
            return Err(Error::new(C::HostLookup, "no lookup pending"));
        };
        if rows.len() != oids.len()
            || rows.iter().flatten().any(|r| {
                r.pack_id.is_empty()
                    || r.pack_id.len() > 64
                    || !r
                        .pack_id
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            })
        {
            return Err(Error::new(C::HostLookup, "invalid lookup response"));
        }
        // The bounded protocol workspace is reserved in Engine's fixed allowance.
        let mut copied = Vec::new();
        copied
            .try_reserve_exact(rows.len())
            .map_err(|_| Error::new(C::Allocation, "lookup allocation failed"))?;
        copied.extend_from_slice(rows);
        io.request = None;
        io.answer = Some(Answer::Lookup(copied));
        Ok(())
    }
    /// Concatenate range replies in request order, with exactly the requested lengths.
    pub fn provide_ranges(&mut self, bytes: &[u8]) -> Result<()> {
        let result = self.accept_ranges(bytes);
        if result.is_err() {
            self.failed = true;
        }
        result
    }
    fn accept_ranges(&mut self, bytes: &[u8]) -> Result<()> {
        if self.failed || self.done.is_some() {
            return Err(Error::new(
                C::InvalidState,
                "generator is not accepting responses",
            ));
        }
        let mut io = self.io.0.borrow_mut();
        let Some(Request::Ranges { ranges }) = &io.request else {
            return Err(Error::new(C::HostRange, "no ranges pending"));
        };
        let expected: usize = ranges.iter().map(|r| r.length).sum();
        if bytes.len() != expected {
            return Err(Error::new(
                C::HostRange,
                "short or oversized range response",
            ));
        }
        let mut copied = Vec::new();
        copied
            .try_reserve_exact(expected)
            .map_err(|_| Error::new(C::Allocation, "range allocation failed"))?;
        copied.extend_from_slice(bytes);
        io.request = None;
        io.answer = Some(Answer::Ranges(copied));
        Ok(())
    }
}

/// Generate a self-contained pack using the shared host protocol.
pub struct Generator {
    driver: Driver<Summary>,
}
impl Generator {
    pub fn new(wants: &[String], haves: &[String], limits: super::Limits) -> Result<Self> {
        Self::new_mode(wants, haves, limits, false)
    }
    pub fn new_count(wants: &[String], limits: super::Limits) -> Result<Self> {
        Self::new_mode(wants, &[], limits, true)
    }
    fn new_mode(
        wants: &[String],
        haves: &[String],
        limits: super::Limits,
        count_only: bool,
    ) -> Result<Self> {
        let io = Io::default();
        let engine = super::Engine::new(wants, haves, limits, io.clone(), count_only)?;
        Ok(Self {
            driver: Driver::new(io, engine.run()),
        })
    }
    pub fn next_event(&mut self) -> Result<Event> {
        match self.driver.next_event()? {
            DriverEvent::Request(request) => Ok(Event::Request(request)),
            DriverEvent::Chunk(bytes) => Ok(Event::Chunk(bytes)),
            DriverEvent::Done(summary) => Ok(Event::Done(summary)),
            DriverEvent::Object(_) => {
                self.driver.fail();
                Err(Error::new(C::InvalidState, "unexpected object event"))
            }
        }
    }
    pub fn provide_lookup(&mut self, rows: &[Option<Location>]) -> Result<()> {
        self.driver.provide_lookup(rows)
    }
    pub fn provide_ranges(&mut self, bytes: &[u8]) -> Result<()> {
        self.driver.provide_ranges(bytes)
    }
    pub(crate) fn fail(&mut self) {
        self.driver.fail();
    }
}
