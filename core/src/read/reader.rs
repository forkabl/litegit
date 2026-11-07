use super::*;
use crate::pack::delta;
use gix_pack::data::entry::Header;

#[derive(Clone, Copy)]
struct Frame {
    loc: Loc,
    expected: Option<Oid>,
    meta: Meta,
}
impl Engine {
    fn window(&self, pack: usize, offset: u64) -> Option<usize> {
        self.windows.iter().position(|w| {
            w.pack == pack && offset >= w.offset && offset < w.offset + w.bytes.len() as u64
        })
    }
    async fn fill_windows(&mut self, loc: Loc, position: u64, end: u64) -> Result<()> {
        let mut planned: Vec<(usize, u64, usize)> = Vec::with_capacity(RANGE_BATCH);
        let add = |planned: &mut Vec<(usize, u64, usize)>, pack: usize, offset: u64| {
            let offset = offset / WINDOW as u64 * WINDOW as u64;
            let length = (self.packs[pack].end.saturating_sub(offset)).min(WINDOW as u64) as usize;
            if length > 0
                && !planned.iter().any(|p| p.0 == pack && p.1 == offset)
                && !self
                    .windows
                    .iter()
                    .any(|w| w.pack == pack && w.offset == offset && w.bytes.len() >= length)
            {
                planned.push((pack, offset, length));
            }
        };
        let mut offset = position / WINDOW as u64 * WINDOW as u64;
        while offset < end && planned.len() < RANGE_BATCH {
            add(&mut planned, loc.pack, offset);
            offset += WINDOW as u64;
        }
        // Prefetch other already-looked-up objects in the current frontier.
        for id in &self.queue[self.cursor..] {
            if planned.len() == RANGE_BATCH {
                break;
            }
            if let Some(next) = self.nodes[*id as usize].loc {
                add(&mut planned, next.pack, next.offset);
            }
        }
        if planned.is_empty() {
            return Err(Error::new(C::HostRange, "range planning made no progress"));
        }
        let ranges = planned
            .iter()
            .map(|(pack, offset, length)| Range {
                pack_id: self.packs[*pack].id.clone(),
                offset: *offset,
                length: *length,
            })
            .collect();
        let Answer::Ranges(bytes) = self.io.request(Request::Ranges { ranges }).await else {
            return Err(Error::new(C::InvalidState, "unexpected range answer"));
        };
        self.summary.range_batches += 1;
        self.summary.range_requests += planned.len() as u64;
        self.summary.range_bytes = self
            .summary
            .range_bytes
            .checked_add(bytes.len() as u64)
            .filter(|n| *n <= self.limits.max_expanded_bytes)
            .ok_or_else(|| Error::new(C::WorkLimit, "range byte budget exceeded"))?;
        let mut cursor = 0;
        for (pack, offset, length) in planned {
            if let Some(slot) = self
                .windows
                .iter()
                .position(|w| w.pack == pack && w.offset == offset)
            {
                let window = self.windows.remove(slot);
                self.memory.drop_vec(window.bytes);
            }
            if self.windows.len() == WINDOWS {
                let window = self.windows.remove(0);
                self.memory.drop_vec(window.bytes);
            }
            let mut window = self.allocate(length)?;
            window.copy_from_slice(&bytes[cursor..cursor + length]);
            cursor += length;
            self.windows.push(Window {
                pack,
                offset,
                bytes: window,
            });
        }
        Ok(())
    }
    pub(super) async fn raw(&mut self, loc: Loc) -> Result<Vec<u8>> {
        self.step()?;
        let limit = self
            .limits
            .max_object_bytes
            .checked_add(WINDOW)
            .ok_or_else(|| Error::new(C::ObjectTooLarge, "entry size overflow"))?;
        let span = loc
            .end
            .checked_sub(loc.offset)
            .ok_or_else(|| Error::new(C::HostLookup, "inverted span"))?;
        if loc.exact && span > limit as u64 {
            return Err(Error::new(
                C::ObjectTooLarge,
                "compressed entry exceeds object limit plus 64 KiB",
            ));
        }
        let length = span.min(limit as u64) as usize;
        let mut bytes = self.allocate(length)?;
        let mut cursor = 0;
        while cursor < length {
            self.step()?;
            let offset = loc.offset + cursor as u64;
            let Some(slot) = self.window(loc.pack, offset) else {
                self.fill_windows(loc, offset, loc.offset + length as u64)
                    .await?;
                continue;
            };
            let window = self.windows.remove(slot);
            let start = (offset - window.offset) as usize;
            let count = (length - cursor).min(window.bytes.len() - start);
            bytes[cursor..cursor + count].copy_from_slice(&window.bytes[start..start + count]);
            cursor += count;
            self.windows.push(window);
        }
        Ok(bytes)
    }
    async fn read_entry(&mut self, loc: Loc) -> Result<(Header, Meta, Vec<u8>, Loc)> {
        let prefix_end = loc.offset.checked_add(32).unwrap_or(loc.end).min(loc.end);
        let prefix = self
            .raw(Loc {
                end: prefix_end,
                exact: false,
                ..loc
            })
            .await?;
        let entry = entry_header(&prefix, loc.offset)?;
        let header_len = (entry.data_offset - loc.offset) as usize;
        if entry.decompressed_size > self.limits.max_object_bytes as u64 {
            return Err(Error::new(
                C::ObjectTooLarge,
                "declared object/program exceeds limit",
            ));
        }
        let mut encoded = gix_hash::hasher(gix_hash::Kind::Sha1);
        encoded.update(&prefix[..header_len]);
        self.memory.drop_vec(prefix);
        self.expand(entry.decompressed_size)?;
        let mut out = self.allocate(entry.decompressed_size as usize)?;
        self.inflater.reset();
        let mut offset = entry.data_offset;
        let mut written = 0;
        loop {
            self.step()?;
            let window = if offset < loc.end {
                let Some(slot) = self.window(loc.pack, offset) else {
                    let prefetch_end = if loc.exact {
                        loc.end
                    } else {
                        loc.end.min(offset + WINDOW as u64)
                    };
                    self.fill_windows(loc, offset, prefetch_end).await?;
                    continue;
                };
                Some(self.windows.remove(slot))
            } else {
                None
            };
            let input = if let Some(window) = &window {
                let start = (offset - window.offset) as usize;
                let end = window.bytes.len().min((loc.end - window.offset) as usize);
                &window.bytes[start..end]
            } else {
                &[]
            };
            let before_in = self.inflater.total_in();
            let before_out = self.inflater.total_out();
            let status = self
                .inflater
                .decompress(input, &mut self.scratch, gix_zlib::FlushDecompress::None)
                .map_err(|_| Error::new(C::Zlib, "invalid object zlib"))?;
            let used = (self.inflater.total_in() - before_in) as usize;
            let made = (self.inflater.total_out() - before_out) as usize;
            encoded.update(&input[..used]);
            offset += used as u64;
            let target = out.get_mut(written..written + made).ok_or_else(|| {
                Error::new(C::SizeMismatch, "inflated object exceeds declaration")
            })?;
            target.copy_from_slice(&self.scratch[..made]);
            written += made;
            if let Some(window) = window {
                self.windows.push(window);
            }
            if offset - loc.offset > self.limits.max_object_bytes as u64 + WINDOW as u64 {
                return Err(Error::new(
                    C::ObjectTooLarge,
                    "compressed entry exceeds object limit plus 64 KiB",
                ));
            }
            if status == gix_zlib::Status::StreamEnd {
                break;
            }
            if used == 0 && made == 0 {
                return Err(Error::new(C::Zlib, "truncated or stalled object zlib"));
            }
        }
        if written != out.len() || (loc.exact && offset != loc.end) {
            return Err(Error::new(C::SizeMismatch, "object size/span mismatch"));
        }
        let actual = Loc {
            end: offset,
            exact: true,
            ..loc
        };
        let meta = Meta {
            stored_kind: entry.header.as_type_id(),
            header_len,
            size: entry.decompressed_size,
            base_oid: [0; 20],
            encoded_hash: digest(encoded)?,
        };
        Ok((entry.header, meta, out, actual))
    }
    fn verify(&self, object: &Object, expected: Option<Oid>, loc: Loc) -> Result<()> {
        if expected.is_some_and(|oid| oid != object.oid) {
            return Err(Error::new(
                C::OidMismatch,
                "host location does not match object OID",
            ));
        }
        if loc.kind.is_some_and(|kind| kind != object.kind) {
            return Err(Error::new(C::HostLookup, "host object type mismatch"));
        }
        if (loc.exact && object.loc.end != loc.end) || object.loc.end > loc.end {
            return Err(Error::new(C::HostLookup, "host object end offset mismatch"));
        }
        Ok(())
    }
    pub(super) async fn materialize(
        &mut self,
        start: Loc,
        expected: Option<Oid>,
    ) -> Result<Object> {
        let mut path: Vec<Frame> = self.memory.reserve(self.limits.max_delta_depth + 1)?;
        let mut loc = start;
        let mut wanted = expected;
        let mut current;
        loop {
            self.step()?;
            if path
                .iter()
                .any(|frame| frame.loc.pack == loc.pack && frame.loc.offset == loc.offset)
            {
                return Err(Error::new(C::Cycle, "delta dependency cycle"));
            }
            if let Some(slot) = self
                .cache
                .iter()
                .position(|object| object.loc.pack == loc.pack && object.loc.offset == loc.offset)
            {
                current = self.cache.remove(slot);
                self.cache_bytes -= current.bytes.capacity();
                self.verify(&current, wanted, loc)?;
                if current.depth + path.len() > self.limits.max_delta_depth {
                    return Err(Error::new(
                        C::DepthLimit,
                        "cached delta chain exceeds limit",
                    ));
                }
                break;
            }
            let (header, meta, data, actual) = self.read_entry(loc).await?;
            let kind = match header {
                Header::Commit => Some(Kind::Commit),
                Header::Tree => Some(Kind::Tree),
                Header::Blob => Some(Kind::Blob),
                Header::Tag => Some(Kind::Tag),
                _ => None,
            };
            if let Some(kind) = kind {
                current = Object {
                    oid: hash(kind, &data)?,
                    loc: actual,
                    meta,
                    kind,
                    depth: 0,
                    bytes: data,
                };
                self.verify(&current, wanted, loc)?;
                break;
            }
            let (_, result_size, _) = delta::sizes(&data)?;
            if result_size > self.limits.max_delta_result_bytes as u64 {
                return Err(Error::new(C::ObjectTooLarge, "delta result exceeds limit"));
            }
            self.memory.drop_vec(data);
            if path.len() >= self.limits.max_delta_depth {
                return Err(Error::new(C::DepthLimit, "delta chain exceeds limit"));
            }
            path.push(Frame {
                loc: actual,
                expected: wanted,
                meta,
            });
            match header {
                Header::OfsDelta { base_distance } => {
                    let offset = Header::verified_base_pack_offset(loc.offset, base_distance)
                        .ok_or_else(|| Error::new(C::InvalidHeader, "invalid OFS base"))?;
                    loc = Loc {
                        pack: loc.pack,
                        offset,
                        end: loc.offset,
                        kind: None,
                        exact: false,
                    };
                    wanted = None;
                }
                Header::RefDelta { base_id } => {
                    let oid: Oid = base_id
                        .as_slice()
                        .try_into()
                        .map_err(|_| Error::new(C::InvalidHeader, "invalid REF base"))?;
                    let id = self.intern(oid)?;
                    self.lookup(id).await?;
                    loc = self.nodes[id]
                        .loc
                        .ok_or_else(|| Error::new(C::MissingObject, "REF delta base absent"))?;
                    wanted = Some(oid);
                }
                _ => return Err(Error::new(C::InvalidState, "unexpected base kind")),
            }
        }
        while let Some(frame) = path.pop() {
            self.step()?;
            let (_, mut meta, program, actual) = self.read_entry(frame.loc).await?;
            if meta.encoded_hash != frame.meta.encoded_hash {
                return Err(Error::new(
                    C::RangeChecksum,
                    "entry changed during resolution",
                ));
            }
            let (_, result_size, _) = delta::sizes(&program)?;
            if result_size > self.limits.max_delta_result_bytes as u64 {
                return Err(Error::new(C::ObjectTooLarge, "delta result exceeds limit"));
            }
            let depth = current.depth + 1;
            if depth > self.limits.max_delta_depth {
                return Err(Error::new(C::DepthLimit, "delta chain exceeds limit"));
            }
            self.expand(result_size)?;
            let mut bytes = self.allocate(result_size as usize)?;
            delta::apply(&current.bytes, &program, &mut bytes)?;
            self.memory.drop_vec(program);
            meta.base_oid = current.oid;
            let next = Object {
                oid: hash(current.kind, &bytes)?,
                loc: actual,
                meta,
                kind: current.kind,
                depth,
                bytes,
            };
            self.verify(&next, frame.expected, frame.loc)?;
            self.cache(current);
            current = next;
        }
        self.memory.drop_vec(path);
        Ok(current)
    }
}
