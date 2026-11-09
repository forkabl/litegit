use super::*;
pub(crate) fn validate_path(path: &str, root: bool) -> Result<()> {
    if path.is_empty() && root {
        return Ok(());
    }
    if path.is_empty()
        || path.len() > 4096
        || path.contains('\0')
        || path
            .split('/')
            .any(|v| v.is_empty() || v == "." || v == "..")
    {
        return Err(Error::new(
            C::InvalidPath,
            "expected a relative path of at most 4096 bytes",
        ));
    }
    Ok(())
}
fn kind(mode: &str) -> &'static str {
    match mode {
        "040000" => "tree",
        "120000" => "symlink",
        "160000" => "commit",
        _ => "blob",
    }
}
impl Engine {
    pub(crate) async fn tree(&mut self, oid: &str) -> Result<Rc<Vec<Entry>>> {
        if oid.is_empty() {
            return Ok(Rc::new(Vec::new()));
        }
        if let Some(entries) = self.trees.get(oid) {
            return Ok(entries.clone());
        }
        self.step(1)?;
        let raw = self.store.read(oid, Some(Kind::Tree)).await?;
        let budget = raw.bytes.len().saturating_mul(10).saturating_add(1024);
        self.store.charge(budget)?;
        let mut entries = Vec::new();
        let mut size = 128;
        for entry in gix_object::TreeRefIter::from_bytes(&raw.bytes, gix_hash::Kind::Sha1) {
            let e = entry.map_err(|_| Error::new(C::InvalidObject, "invalid tree"))?;
            if entries.len() >= self.limits.max_tree_entries {
                return Err(Error::new(C::ObjectCountLimit, "max_tree_entries exceeded"));
            }
            let name = std::str::from_utf8(e.filename.as_ref())
                .map_err(|_| Error::new(C::InvalidPath, "tree name is not UTF-8"))?;
            if name.is_empty() || name.contains('/') || name == "." || name == ".." {
                return Err(Error::new(C::InvalidObject, "invalid tree filename"));
            }
            let mode = format!("{:06o}", e.mode.value());
            size += 384 + name.len() * 2;
            entries.push(Entry {
                name: name.to_owned(),
                path: name.to_owned(),
                kind: kind(&mode).into(),
                mode,
                oid: e.oid.to_string(),
                size: None,
            });
        }
        self.store.release(raw.bytes);
        self.store.uncharge(budget);
        self.metadata(size)?;
        let entries = Rc::new(entries);
        self.trees.insert(oid.into(), entries.clone());
        Ok(entries)
    }
    pub(crate) async fn path_entry(&mut self, root: &str, path: &str) -> Result<Option<Entry>> {
        if path.is_empty() {
            return Ok(Some(Entry {
                name: String::new(),
                path: String::new(),
                kind: "tree".into(),
                mode: "040000".into(),
                oid: root.into(),
                size: None,
            }));
        }
        validate_path(path, false)?;
        let mut tree = root.to_owned();
        let mut parts = path.split('/').peekable();
        let mut depth = 0;
        while let Some(name) = parts.next() {
            depth += 1;
            if depth > 128 {
                return Err(Error::new(C::DepthLimit, "tree path depth exceeded"));
            }
            let key = (tree.clone(), name.to_owned());
            let entry = if let Some(entry) = self.path_cache.get(&key) {
                entry.clone()
            } else {
                self.step(1)?;
                let raw = self.store.read(&tree, Some(Kind::Tree)).await?;
                let mut found = None;
                let scanned = (|| -> Result<()> {
                    for token in
                        gix_object::TreeRefIter::from_bytes(&raw.bytes, gix_hash::Kind::Sha1)
                    {
                        self.step(1)?;
                        let e =
                            token.map_err(|_| Error::new(C::InvalidObject, "invalid path tree"))?;
                        if e.filename.as_ref() as &[u8] == name.as_bytes() {
                            let mode = format!("{:06o}", e.mode.value());
                            found = Some(Entry {
                                name: name.to_owned(),
                                path: name.to_owned(),
                                kind: kind(&mode).into(),
                                mode,
                                oid: e.oid.to_string(),
                                size: None,
                            });
                            break;
                        }
                    }
                    Ok(())
                })();
                self.store.release(raw.bytes);
                scanned?;
                self.metadata(512 + name.len() * 2)?;
                self.path_cache.insert(key, found.clone());
                found
            };
            let Some(mut entry) = entry else {
                return Ok(None);
            };
            if parts.peek().is_none() {
                entry.path = path.into();
                return Ok(Some(entry));
            }
            if entry.kind != "tree" {
                return Ok(None);
            }
            tree = entry.oid;
        }
        Ok(None)
    }
    pub(super) async fn list_tree(
        &mut self,
        commit_oid: &str,
        path: &str,
        recursive: bool,
    ) -> Result<serde_json::Value> {
        validate_path(path, true)?;
        let commit = self.commit(commit_oid).await?;
        let root = if path.is_empty() {
            commit.tree.clone()
        } else {
            let target = self
                .path_entry(&commit.tree, path)
                .await?
                .ok_or_else(|| Error::new(C::PathNotFound, "directory not found"))?;
            if target.kind != "tree" {
                return Err(Error::new(
                    C::InvalidPath,
                    "tree listing path is not a directory",
                ));
            }
            target.oid
        };
        struct Frame {
            children: Rc<Vec<Entry>>,
            index: usize,
            prefix: String,
            depth: usize,
        }
        let mut entries = Vec::new();
        let children = self.tree(&root).await?;
        let mut stack = vec![Frame {
            children,
            index: 0,
            prefix: path.to_owned(),
            depth: 0,
        }];
        let mut truncated = false;
        loop {
            while stack.last().is_some_and(|f| f.index == f.children.len()) {
                stack.pop();
            }
            let Some(frame) = stack.last_mut() else { break };
            if entries.len() >= 10000 {
                truncated = true;
                break;
            }
            if frame.depth > 128 {
                return Err(Error::new(C::DepthLimit, "tree depth exceeded"));
            }
            if frame.index % 256 == 0 {
                let ids: Vec<_> = frame
                    .children
                    .iter()
                    .skip(frame.index)
                    .take(256)
                    .filter(|e| e.kind != "commit")
                    .map(|e| e.oid.clone())
                    .collect();
                self.store.hint(&ids)?;
            }
            let mut entry = frame.children[frame.index].clone();
            frame.index += 1;
            let depth = frame.depth;
            entry.path = if frame.prefix.is_empty() {
                entry.name.clone()
            } else {
                format!("{}/{}", frame.prefix, entry.name)
            };
            if entry.path.len() > 4096 {
                return Err(Error::new(
                    C::InvalidPath,
                    "tree entry path exceeds 4096 bytes",
                ));
            }
            self.step(1)?;
            if matches!(entry.kind.as_str(), "blob" | "symlink") {
                let raw = self.store.read(&entry.oid, Some(Kind::Blob)).await?;
                entry.size = Some(raw.size);
                self.store.release(raw.bytes);
            }
            self.metadata(384 + entry.path.len() * 2)?;
            if recursive && entry.kind == "tree" {
                let children = self.tree(&entry.oid).await?;
                stack.push(Frame {
                    children,
                    index: 0,
                    prefix: entry.path.clone(),
                    depth: depth + 1,
                });
            }
            entries.push(entry);
        }
        #[derive(serde::Serialize)]
        struct Listing<'a> {
            resolved: &'a str,
            path: &'a str,
            entries: &'a [Entry],
            truncated: bool,
        }
        self.value(&Listing {
            resolved: commit_oid,
            path,
            entries: &entries,
            truncated,
        })
    }
}
