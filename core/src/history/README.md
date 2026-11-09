# Host-driven read operations

`history::Session` shares the ObjectReader lookup/ranges protocol and its checked
pack/delta decoder. It has no filesystem, thread, clock or JavaScript dependency.
The native CLI supplies files; a Worker supplies DO lookups and S3 ranges through
`PackReadHost`. Revision resolution and annotated-tag peeling belong to the host.

```rust
Session::new(query: Query, limits: history::Limits) -> read::Result<Session>;
Session::next_event(&mut self) -> read::Result<history::Event>;
Session::provide_lookup(&mut self, rows: &[Option<read::Location>]) -> read::Result<()>;
Session::provide_ranges(&mut self, concatenated: &[u8]) -> read::Result<()>;
// Event::Request(read::Request), or Event::Done(Report)
// Report { result: serde_json::Value, summary: read::Summary, work: u64,
//          cursor: Option<Vec<u8>> }
inspect_cursor(bytes: &[u8]) -> read::Result<CursorBinding>;
// CursorBinding { repository, rev, path: Option<String>, resolved }
```

```ts
new ReadSession(queryJson: string, limitsJson?: string, cursorBytes?: Uint8Array);
next_event(): string; // lookup | ranges | done
provide_lookup(rowsJson: string): void;
provide_ranges(concatenatedBytes: Uint8Array): void;
take_cursor(): Uint8Array; // empty when no continuation
free(): void;
inspect_history_cursor(bytes: Uint8Array): string; // JSON binding, typed error
```

The done event is `{kind:"done", result, summary, work, cursor_size}`. Always free
sessions on success or failure. Requests can be polled before answering, and
lookup/range responses have the same validation and poisoned-error behavior as
ObjectReader. Errors throw JSON `{code,message}`; native code receives the same
`read::Error`. Existing size/work/memory limit errors remain distinct;
`InvalidCursor` means malformed state or a different repository/revision/path/
resolved commit. Cursor-size exhaustion is `MetadataLimit` with the limit named.

## Queries and results

All object IDs below are complete SHA-1 hex IDs. Omitted options use the defaults.

| `op` | Query fields | `result` |
| --- | --- | --- |
| `commit` | `oid` | Contract commit, with Unix-second times and original `+HHMM`/`-HHMM` timezone strings |
| `history` | `oid`, `repo`, `rev`, `path?`, `limit?` | `{resolved,commits,next_cursor:null}`; host fills next_cursor from opaque bytes |
| `merge_base` | `a`, `b` | `{a,b,merge_base}`; null for unrelated histories |
| `tree` | commit `oid`, directory `path?`, `recursive?` | `{resolved,path,entries,truncated}` |
| `tree_diff` | `old_tree`, `new_tree`, `patch?`, `path?` | `{files,truncated,limits}`; empty old_tree means the empty tree |
| `blob_diff` | `old_oid`, `new_oid`, `patch?` | `{binary,additions,deletions,patch?,truncated}`; null side means empty bytes |
| `compare` | commit `base`, `head`, `patch?`, `path?` | Contract three-dot compare with merge base and ahead/behind counts |

The returned file fields use null for absent OIDs/modes, and six-digit octal
strings otherwise. Symlinks and gitlinks are distinct types. Foreign submodule
commits are never looked up: diff uses Git's `Subproject commit <oid>` text.
Recursive trees include directories, in `git ls-tree -r -t` order, with sizes
for blobs and symlinks. The 10,000-entry cutoff is a depth-first prefix in that
order. Non-UTF-8 tree names return `InvalidPath`; path arguments are UTF-8, as
in the existing PathLookup API. Commit messages use UTF-8 replacement and retain
an explicitly declared encoding as `message_encoding`.

History uses descending committer time and FIFO insertion order for equal
priority, matching Git's date queue. TREESAME merges follow the first matching
parent and omit the merge; merges differing from every parent remain visible.
Missing paths yield an empty history, not PathNotFound. A page can be short or
empty while still returning a cursor when its work budget is exhausted.
Merge-base paints common ancestors and removes redundant candidates before
choosing the first best ancestor. Full graph counts de-duplicate shared history.

## Cursor ownership

Cursor version 1 stores the binding, next insertion counter, frontier priorities
and all seen OIDs needed for exact duplicate suppression, including date-skewed
histories. It is opaque binary data, not a client-provided skip count. The host
must bind/authenticate the transport token and check the current resolved rev
against `inspect_history_cursor` before resuming. Changing a branch invalidates
its cursor. The Worker inlines states up to 1,536 bytes and stores larger states
in Repository with a one-hour TTL. Pages using/returning hosted cursors need
no-store even when the revision was an OID; they cannot be cached for a year.

## Limits and memory

The limits JSON contains optional fields from `history::Limits`. Existing pack
reader limits are nested under `reader`. Defaults:

| Limit | Default |
| --- | --- |
| `reader.max_compressed_bytes` | 2 GiB minus one, for stored compacted packs |
| `reader.max_objects`, object/result sizes, delta depth | 100,000 / 8 MiB / 128 |
| `reader.max_memory_bytes` | 56 MiB tracked aggregate ceiling |
| `max_commits`, `page_work` | 50,000 distinct commits / 1,000 processed per page |
| `max_metadata_bytes`, `max_cursor_bytes` | 16 MiB / 2 MiB |
| `max_work` | 5,000,000 graph/path/diff work units |
| `max_tree_entries` | 100,000 parsed entries; listing emits at most 10,000 |
| `max_files`, `max_patch_files` | 3,000 listed / 300 with patches |
| `max_changed_lines` | 20,000 |
| `max_patch_bytes`, `max_file_patch_bytes` | 1 MiB total / 500 KiB per patch |
| `max_diff_tokens`, `rename_limit` | 200,000 input lines / 1,000 rename candidates per side |

Hard upper bounds are validated before work. Metadata, verified-object cache,
codec/windows, graph/path caches and diff workspaces share the reader's memory
accounting. Verified result caching includes zero-length objects, avoiding
repeated inflation of an empty object with a padded zlib stream. Graph metadata
excludes messages; path filtering caches path entries rather than whole trees.
Large allocations have conservative preflight charges. Patch formatting checks
its output bound before appending and never constructs an unbounded hunk buffer.

The blob algorithm and its internal heuristics are bounded by input bytes and
line count rather than a callback for every Myers comparison. Runtimes must also
bound the ABI input/reply buffers, host caches, requests and wall time. Tracked
core memory differs from native RSS and Wasm linear memory; these figures do not
include the host's inventory or JS heap. Histories/trees exceeding configured
limits fail with typed errors rather than unbounded traversal.

## CLI and verification

```sh
core/target/release/read-api --table PACK_DIR > PACK_DIR/objects.json
core/target/release/read-api PACK_DIR '{"op":"commit","oid":"<sha1>"}' '{}'
core/target/release/read-api PACK_DIR '{"op":"history","oid":"<sha1>","repo":"example","rev":"main","limit":30}' '{}' CURSOR_IN CURSOR_OUT
mise run e2e:history
mise run check
```

Use `-` for absent cursor file paths. Optional final fault argument `missing` or
`short` exercises host failures. The E2E harness runs the same queries natively
and in Node using plain Wasm, compares to real Git, and reports work, protocol
requests/range bytes, elapsed time, native RSS, tracked core memory and Wasm
linear memory. Detailed results are in `core/target/e2e-history/results.json`.

Corpora include this repo, Limitless, delta-heavy and incompressible fixtures,
and complete normalized versions of the available Git v2.51.0..v2.52.0 and
v2.35.0..v2.52.0 histories. Fast-export/import removes shallow boundary parents
and signed tag payloads; Git and the core compare the identical normalized
objects. Set `LITEGIT_HISTORY_CORPUS_ROOT` to an existing `e2e-core` fixture root
to reuse it. Fresh environments prepare the indexer corpora with bounded Git
network timeouts. Synthetic DAGs cover equal dates, clock skew, TREESAME merges,
criss-cross merge bases, unrelated roots, mode/symlink/submodule changes,
renames, binary boundaries, invalid UTF-8, missing newlines and contract caps.
No unit tests are added.

## Verified local results

Git 2.55.0, Node 24.22.2, pinned Rust/Wasm toolchain. `mise run check` passed,
including clippy with warnings denied. `mise run e2e:history` passed all
410 end-to-end checks in both runtimes (Git oracles plus typed-error and
contract-limit guards). No Cloudflare deployment or unit tests were used.

Times below sum the listed operation queries, including CLI/Node startup and
native inventory building. Requests are lookup plus range protocol events per
runtime, not a prediction of S3 GET count. RSS includes the native host table;
Wasm linear memory excludes the Node host table/JS heap.

| Corpus | Queries/runtime | Native / Wasm ms | Requests/runtime | Peak native RSS MiB | Peak Wasm MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| synthetic | 21 | 72 / 672 | 161 | 4.97 | 15.75 |
| litegit | 9 | 48 / 345 | 214 | 8.58 | 17.38 |
| limitless | 9 | 37 / 308 | 137 | 5.23 | 15.75 |
| delta-heavy | 9 | 50 / 353 | 878 | 6.13 | 16.13 |
| incompressible | 9 | 47 / 352 | 46 | 25.70 | 37.19 |
| git-small | 10 | 707 / 1349 | 1872 | 72.03 | 55.00 |
| git-large | 11 | 3433 / 4145 | 7227 | 117.16 | 55.38 |

Additional coverage includes 80 deterministic randomized blob pairs in each
runtime, binary/NUL boundaries and invalid UTF-8, 3,101-file and 10,003-child
trees, line/patch-byte caps, malformed commits/trees, cursor binding/malformed
state, work-exhaustion pagination and an 8 MiB padded empty zlib stream reused
1,000 times. The latter inflates once (17 ms native, 67 ms Wasm in this run).

The large Git recursive tree reads 4,900 objects. Batched metadata lookups and
verified-result caching reduced its protocol calls from 5,400 to 384, and its
range bytes from 192,351,004 to 157,216,517. Host-side coalescing/cache behavior
still determines remote S3 amplification. The maximum tracked core memory across
these queries was 46.43 MiB native / 44.86 MiB Wasm, under the 56 MiB ceiling.
