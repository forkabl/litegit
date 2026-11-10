use super::blobs::{diff_blobs, is_binary};
use crate::{
    history::{Engine, Entry},
    read::{Error, ErrorCode as C, Kind, Result},
};
use serde::Serialize;
use std::{
    collections::{BTreeMap, BTreeSet},
    rc::Rc,
};
const SCORE: u32 = 60000;
#[derive(Clone)]
struct Change {
    old: Option<Entry>,
    new: Option<Entry>,
    renamed: bool,
    score: u32,
}
#[derive(Clone, Serialize)]
struct File {
    status: String,
    path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    old_path: Option<String>,
    old_oid: Option<String>,
    new_oid: Option<String>,
    old_mode: Option<String>,
    new_mode: Option<String>,
    binary: bool,
    additions: usize,
    deletions: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    patch: Option<String>,
}
struct Histogram {
    size: usize,
    spans: Vec<(u32, u64)>,
}
struct Cached {
    hist: Rc<Histogram>,
    cost: usize,
    used: u64,
}
#[derive(Default)]
struct HistogramCache {
    entries: BTreeMap<String, Cached>,
    bytes: usize,
    clock: u64,
}
fn basename(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}
fn regular(e: &Entry) -> bool {
    e.kind == "blob"
}
fn compatible(a: &Entry, b: &Entry) -> bool {
    regular(a) && regular(b) || a.mode == b.mode
}
fn selected(path: &str, prefix: Option<&str>) -> bool {
    prefix.is_none_or(|p| path == p || path.strip_prefix(p).is_some_and(|s| s.starts_with('/')))
}
fn descend(path: &str, prefix: Option<&str>) -> bool {
    selected(path, prefix)
        || prefix.is_some_and(|p| p.strip_prefix(path).is_some_and(|s| s.starts_with('/')))
}
fn paths(change: &Change) -> (&str, Option<&str>) {
    let path = change
        .new
        .as_ref()
        .or(change.old.as_ref())
        .map_or("", |e| e.path.as_str());
    (path, change.old.as_ref().map(|e| e.path.as_str()))
}
fn histogram(bytes: &[u8]) -> Histogram {
    let text = !is_binary(bytes);
    let mut spans = BTreeMap::new();
    let (mut a, mut b, mut n) = (0u32, 0u32, 0u64);
    for (i, c) in bytes.iter().copied().enumerate() {
        if text && c == b'\r' && bytes.get(i + 1) == Some(&b'\n') {
            continue;
        }
        let old = a;
        a = (a << 7) ^ (b >> 25);
        b = (b << 7) ^ (old >> 25);
        a = a.wrapping_add(c as u32);
        n += 1;
        if n < 64 && c != b'\n' {
            continue;
        }
        let h = a.wrapping_add(b.wrapping_mul(0x61)) % 107927;
        *spans.entry(h).or_insert(0u64) += n;
        a = 0;
        b = 0;
        n = 0;
    }
    if n > 0 {
        let h = a.wrapping_add(b.wrapping_mul(0x61)) % 107927;
        *spans.entry(h).or_insert(0u64) += n;
    }
    Histogram {
        size: bytes.len(),
        spans: spans.into_iter().collect(),
    }
}
fn similarity(a: &Histogram, b: &Histogram) -> u32 {
    let max = a.size.max(b.size);
    if max == 0 || max - a.size.min(b.size) > max / 2 {
        return 0;
    }
    let (mut i, mut j, mut copied) = (0, 0, 0u64);
    while i < a.spans.len() && j < b.spans.len() {
        match a.spans[i].0.cmp(&b.spans[j].0) {
            std::cmp::Ordering::Less => i += 1,
            std::cmp::Ordering::Greater => j += 1,
            std::cmp::Ordering::Equal => {
                copied += a.spans[i].1.min(b.spans[j].1);
                i += 1;
                j += 1;
            }
        }
    }
    (copied * SCORE as u64 / max as u64) as u32
}
impl Engine {
    async fn changes(&mut self, old: &str, new: &str, prefix: Option<&str>) -> Result<Vec<Change>> {
        let mut changes = Vec::new();
        let mut stack = vec![(old.to_owned(), new.to_owned(), String::new(), 0)];
        while let Some((a, b, parent, depth)) = stack.pop() {
            self.step(1)?;
            if depth > 128 {
                return Err(Error::new(C::DepthLimit, "tree diff depth exceeded"));
            }
            if a == b {
                if !a.is_empty() {
                    self.tree(&a).await?;
                }
                continue;
            }
            let aa = self.tree(&a).await?;
            let bb = self.tree(&b).await?;
            let left: BTreeMap<_, _> = aa.iter().map(|e| (e.name.as_str(), e)).collect();
            let right: BTreeMap<_, _> = bb.iter().map(|e| (e.name.as_str(), e)).collect();
            let names: BTreeSet<_> = left.keys().chain(right.keys()).copied().collect();
            for name in names {
                self.step(1)?;
                let path = if parent.is_empty() {
                    name.to_owned()
                } else {
                    format!("{parent}/{name}")
                };
                if !descend(&path, prefix) {
                    continue;
                }
                let mut a = left.get(name).map(|e| (*e).clone());
                let mut b = right.get(name).map(|e| (*e).clone());
                if let Some(e) = &mut a {
                    e.path = path.clone();
                }
                if let Some(e) = &mut b {
                    e.path = path.clone();
                }
                let at = a.as_ref().is_some_and(|e| e.kind == "tree");
                let bt = b.as_ref().is_some_and(|e| e.kind == "tree");
                if at || bt {
                    stack.push((
                        a.as_ref()
                            .filter(|_| at)
                            .map_or("", |e| e.oid.as_str())
                            .to_owned(),
                        b.as_ref()
                            .filter(|_| bt)
                            .map_or("", |e| e.oid.as_str())
                            .to_owned(),
                        path.clone(),
                        depth + 1,
                    ));
                    if at {
                        a = None;
                    }
                    if bt {
                        b = None;
                    }
                }
                if (a.is_none() && b.is_none())
                    || a.as_ref()
                        .zip(b.as_ref())
                        .is_some_and(|(a, b)| a.oid == b.oid && a.mode == b.mode)
                    || !selected(&path, prefix)
                {
                    continue;
                }
                if changes.len() >= self.limits.max_tree_entries {
                    return Err(Error::new(
                        C::ObjectCountLimit,
                        "tree diff change limit exceeded",
                    ));
                }
                self.metadata(768 + path.len() * 2)?;
                changes.push(Change {
                    old: a,
                    new: b,
                    renamed: false,
                    score: 0,
                });
            }
        }
        changes.sort_by(|a, b| paths(a).0.cmp(paths(b).0));
        Ok(changes)
    }
    async fn hist(&mut self, entry: &Entry, cache: &mut HistogramCache) -> Result<Rc<Histogram>> {
        cache.clock += 1;
        if let Some(cached) = cache.entries.get_mut(&entry.oid) {
            cached.used = cache.clock;
            return Ok(cached.hist.clone());
        }
        let raw = self.store.read(&entry.oid, Some(Kind::Blob)).await?;
        self.step((raw.bytes.len() / 64 + 1) as u64)?;
        let budget = raw.bytes.len().min(107927).saturating_mul(80) + 4096;
        self.store.charge(budget)?;
        let histogram_value = histogram(&raw.bytes);
        self.store.release(raw.bytes);
        self.store.uncharge(budget);
        let cost = histogram_value.spans.capacity() * std::mem::size_of::<(u32, u64)>() + 128;
        while cache.bytes + cost > 8 << 20 || cache.entries.len() >= 1024 {
            self.step(cache.entries.len() as u64)?;
            let key = cache
                .entries
                .iter()
                .filter(|(_, c)| Rc::strong_count(&c.hist) == 1)
                .min_by_key(|(_, c)| c.used)
                .map(|(k, _)| k.clone())
                .ok_or_else(|| Error::new(C::MemoryLimit, "rename histogram cache exceeded"))?;
            if let Some(old) = cache.entries.remove(&key) {
                cache.bytes -= old.cost;
                self.store.uncharge(old.cost);
            }
        }
        self.store.charge(cost)?;
        let hist = Rc::new(histogram_value);
        cache.bytes += cost;
        cache.entries.insert(
            entry.oid.clone(),
            Cached {
                hist: hist.clone(),
                cost,
                used: cache.clock,
            },
        );
        Ok(hist)
    }
    async fn rename_score(
        &mut self,
        a: &Entry,
        b: &Entry,
        cache: &mut HistogramCache,
    ) -> Result<u32> {
        self.step(1)?;
        if !regular(a) || !regular(b) {
            return Ok(0);
        }
        let aa = self.hist(a, cache).await?;
        let bb = self.hist(b, cache).await?;
        Ok(similarity(&aa, &bb))
    }
    async fn renames(&mut self, changes: &mut [Change]) -> Result<bool> {
        let sources: Vec<_> = changes
            .iter()
            .enumerate()
            .filter(|(_, c)| c.old.is_some() && c.new.is_none())
            .map(|(i, _)| i)
            .collect();
        let targets: Vec<_> = changes
            .iter()
            .enumerate()
            .filter(|(_, c)| c.old.is_none() && c.new.is_some())
            .map(|(i, _)| i)
            .collect();
        let mut used = BTreeSet::new();
        fn pair(c: &mut [Change], s: usize, d: usize, score: u32) {
            c[d].old = c[s].old.take();
            c[d].renamed = true;
            c[d].score = score;
        }
        // Identical objects precede fuzzy matches. Basename wins among the
        // first 100 unused identical sources, exactly as Git's hash scan.
        for &d in &targets {
            let new = changes[d]
                .new
                .as_ref()
                .ok_or_else(|| Error::new(C::InvalidState, "missing rename target"))?;
            let mut best = None;
            let mut count = 0;
            for &s in &sources {
                if used.contains(&s) {
                    continue;
                }
                let Some(old) = changes[s].old.as_ref() else {
                    continue;
                };
                if old.oid != new.oid || !compatible(old, new) {
                    continue;
                }
                count += 1;
                let name = basename(&old.path) == basename(&new.path);
                if best.is_none() || name {
                    best = Some(s);
                }
                if name || count == 100 {
                    break;
                }
            }
            if let Some(s) = best {
                pair(changes, s, d, SCORE);
                used.insert(s);
            }
        }
        let mut cache = HistogramCache::default();
        // Git's cheap basename phase requires unique basenames and 75%.
        let mut sc = BTreeMap::new();
        let mut dc = BTreeMap::new();
        for &s in &sources {
            if let Some(e) = &changes[s].old {
                *sc.entry(basename(&e.path).to_owned()).or_insert(0) += 1;
            }
        }
        for &d in &targets {
            if changes[d].old.is_none()
                && let Some(e) = &changes[d].new
            {
                *dc.entry(basename(&e.path).to_owned()).or_insert(0) += 1;
            }
        }
        for &s in &sources {
            let Some(old) = changes[s].old.clone() else {
                continue;
            };
            let name = basename(&old.path);
            if sc.get(name) != Some(&1) || dc.get(name) != Some(&1) {
                continue;
            }
            if let Some(&d) = targets.iter().find(|&&d| {
                changes[d].old.is_none()
                    && changes[d]
                        .new
                        .as_ref()
                        .is_some_and(|e| basename(&e.path) == name)
            }) {
                let new = changes[d]
                    .new
                    .clone()
                    .ok_or_else(|| Error::new(C::InvalidState, "rename target"))?;
                let score = self.rename_score(&old, &new, &mut cache).await?;
                if score >= 45000 {
                    pair(changes, s, d, score);
                    used.insert(s);
                }
            }
        }
        let ss: Vec<_> = sources
            .iter()
            .copied()
            .filter(|&s| changes[s].old.is_some())
            .collect();
        let dd: Vec<_> = targets
            .iter()
            .copied()
            .filter(|&d| changes[d].old.is_none())
            .collect();
        let limited = ss.len().saturating_mul(dd.len())
            > self
                .limits
                .rename_limit
                .saturating_mul(self.limits.rename_limit);
        if !limited {
            #[derive(Clone, Copy)]
            struct Candidate {
                s: usize,
                d: usize,
                score: u32,
                name: bool,
            }
            fn cmp(a: &Candidate, b: &Candidate) -> std::cmp::Ordering {
                b.score.cmp(&a.score).then(b.name.cmp(&a.name))
            }
            let mut matrix = Vec::new();
            for &d in &dd {
                let new = changes[d]
                    .new
                    .clone()
                    .ok_or_else(|| Error::new(C::InvalidState, "rename target"))?;
                let mut best: [Option<Candidate>; 4] = [None; 4];
                for &s in &ss {
                    let old = changes[s]
                        .old
                        .clone()
                        .ok_or_else(|| Error::new(C::InvalidState, "rename source"))?;
                    let candidate = Candidate {
                        s,
                        d,
                        score: self.rename_score(&old, &new, &mut cache).await?,
                        name: basename(&old.path) == basename(&new.path),
                    };
                    let mut worst = 0;
                    for i in 1..4 {
                        if match (best[i], best[worst]) {
                            (None, Some(_)) => true,
                            (Some(a), Some(b)) => cmp(&a, &b).is_gt(),
                            _ => false,
                        } {
                            worst = i;
                        }
                    }
                    if best[worst].is_none_or(|b| cmp(&b, &candidate).is_gt()) {
                        best[worst] = Some(candidate);
                    }
                }
                matrix.extend(best.into_iter().flatten());
            }
            matrix.sort_by(cmp);
            for candidate in matrix {
                if candidate.score < 30000 {
                    break;
                }
                if changes[candidate.d].old.is_none() && changes[candidate.s].old.is_some() {
                    pair(changes, candidate.s, candidate.d, candidate.score);
                }
            }
        }
        for h in cache.entries.into_values() {
            self.store.uncharge(h.cost);
        }
        Ok(limited)
    }
    pub(crate) async fn tree_diff(
        &mut self,
        old: &str,
        new: &str,
        patch: bool,
        prefix: Option<&str>,
    ) -> Result<serde_json::Value> {
        if let Some(path) = prefix {
            super::super::history::tree::validate_path(path, true)?;
        }
        let mut changes = self.changes(old, new, prefix).await?;
        let rename_limited = self.renames(&mut changes).await?;
        changes.retain(|c| c.old.is_some() || c.new.is_some());
        changes.sort_by(|a, b| paths(a).0.cmp(paths(b).0));
        let mut files = Vec::new();
        let mut truncated =
            changes.len() > self.limits.max_files || changes.len() > self.limits.max_patch_files;
        let (mut changed, mut patch_bytes) = (0usize, 0usize);
        for (file_index, c) in changes.iter().take(self.limits.max_files).enumerate() {
            // The complete change list is already known. Hint a bounded batch
            // so the reader looks up locations and coalesces ranges together,
            // instead of paying one host round trip per changed blob.
            if file_index % 128 == 0 {
                let end = (file_index + 128)
                    .min(self.limits.max_files)
                    .min(changes.len());
                let budget = 256 * (std::mem::size_of::<String>() + 40);
                self.store.charge(budget)?;
                let hints: Vec<_> = changes[file_index..end]
                    .iter()
                    .flat_map(|change| change.old.iter().chain(change.new.iter()))
                    .filter(|entry| entry.kind != "commit")
                    .map(|entry| entry.oid.clone())
                    .collect();
                self.store.hint(&hints)?;
                drop(hints);
                self.store.uncharge(budget);
            }
            self.step(1)?;
            let path = paths(c).0.to_owned();
            let status = if c.renamed {
                "renamed"
            } else {
                match (&c.old, &c.new) {
                    (None, _) => "added",
                    (_, None) => "deleted",
                    (Some(a), Some(b)) if a.kind != b.kind => "type_changed",
                    _ => "modified",
                }
            };
            let bytes = |e: &Entry| format!("Subproject commit {}\n", e.oid).into_bytes();
            let before = if let Some(e) = &c.old {
                if e.kind == "commit" {
                    let data = bytes(e);
                    self.store.charge(data.capacity())?;
                    data
                } else {
                    self.blob_bytes(Some(&e.oid)).await?
                }
            } else {
                Vec::new()
            };
            let after = if let Some(e) = &c.new {
                if e.kind == "commit" {
                    let data = bytes(e);
                    self.store.charge(data.capacity())?;
                    data
                } else {
                    self.blob_bytes(Some(&e.oid)).await?
                }
            } else {
                Vec::new()
            };
            let want_patch = patch
                && file_index < self.limits.max_patch_files
                && changed < self.limits.max_changed_lines
                && patch_bytes < self.limits.max_patch_bytes;
            let mut per_file = self.limits.clone();
            per_file.max_changed_lines = per_file.max_changed_lines.saturating_sub(changed);
            per_file.max_file_patch_bytes = per_file
                .max_file_patch_bytes
                .min(per_file.max_patch_bytes.saturating_sub(patch_bytes));
            let mut diff = self.text_diff_with(&before, &after, want_patch, &per_file)?;
            if want_patch && status == "type_changed" && !diff.binary {
                let deleted = diff_blobs(&before, &[], true, &per_file)?;
                let added = diff_blobs(&[], &after, true, &per_file)?;
                diff.truncated |= deleted.truncated || added.truncated;
                diff.patch = match deleted.patch.zip(added.patch) {
                    Some((a, b)) if a.len() + b.len() <= per_file.max_file_patch_bytes => {
                        Some(a + &b)
                    }
                    _ => {
                        diff.truncated = true;
                        None
                    }
                };
            }
            changed = changed.saturating_add(diff.additions + diff.deletions);
            if patch
                && (changed > self.limits.max_changed_lines
                    || diff
                        .patch
                        .as_ref()
                        .is_some_and(|p| p.len() + patch_bytes > self.limits.max_patch_bytes)
                    || file_index >= self.limits.max_patch_files
                    || diff.truncated)
            {
                diff.patch = None;
                truncated = true;
            }
            if patch && !want_patch {
                truncated = true;
            }
            if let Some(p) = &diff.patch {
                patch_bytes += p.len();
                self.store.charge(p.capacity())?;
            }
            self.store.release(before);
            self.store.release(after);
            files.push(File {
                status: status.into(),
                path,
                old_path: if c.renamed {
                    c.old.as_ref().map(|e| e.path.clone())
                } else {
                    None
                },
                old_oid: c.old.as_ref().map(|e| e.oid.clone()),
                new_oid: c.new.as_ref().map(|e| e.oid.clone()),
                old_mode: c.old.as_ref().map(|e| e.mode.clone()),
                new_mode: c.new.as_ref().map(|e| e.mode.clone()),
                binary: diff.binary,
                additions: diff.additions,
                deletions: diff.deletions,
                patch: diff.patch,
            });
        }
        #[derive(Serialize)]
        struct DiffLimits {
            files: usize,
            listed: usize,
            patch_files: usize,
            changed_lines: usize,
            patch_bytes: usize,
            file_patch_bytes: usize,
            rename_limit: usize,
            rename_limited: bool,
        }
        #[derive(Serialize)]
        struct Output<'a> {
            files: &'a [File],
            truncated: bool,
            limits: DiffLimits,
        }
        self.value(&Output {
            files: &files,
            truncated,
            limits: DiffLimits {
                files: self.limits.max_patch_files,
                listed: self.limits.max_files,
                patch_files: self.limits.max_patch_files,
                changed_lines: self.limits.max_changed_lines,
                patch_bytes: self.limits.max_patch_bytes,
                file_patch_bytes: self.limits.max_file_patch_bytes,
                rename_limit: self.limits.rename_limit,
                rename_limited,
            },
        })
    }
}
