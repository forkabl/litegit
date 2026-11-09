# Core

Platform-independent Rust, shared by native hosts and wasm32-unknown-unknown.
The indexer performs no filesystem access, clocks, mmap, threads, network calls,
or JS callbacks. File hosts supply native/Node reads; `worker/src/pack-ingest.ts`
supplies signed S3 requests.

## API and passes

Native: `Indexer::new(Limits, [u8; 16])`. The seed must be fresh cryptographic
randomness per indexer. The native CLI reads `/dev/urandom` (Linux/macOS), Node
uses `randomBytes(16)`, and the Worker uses `crypto.getRandomValues`. The core
uses keyed SipHash-2-4 for OID lookups, with every probe charged to the work
limit. A hostile pack cannot choose its table placement in advance. Seeds never
change object IDs or `.idx` bytes.

1. `push(&[u8])` accepts arbitrary chunks, including empty chunks. Pass 1 streams
   zlib into a 32 KiB scratch buffer, hashes full objects without retaining their
   payloads, and records offsets, CRC32, kinds, sizes and delta bases. The first
   20 expanded delta bytes suffice to check base/result size headers.
2. `end_input()` declares EOF and verifies the pack SHA-1, count and boundaries.
   It builds bounded child lists and a sorted waiting list for REF bases, then
   allocates fixed-capacity program, base, result and cache-arena buffers once.
   Capacities use observed sizes, checked against all configured limits first.
3. Repeatedly call `next_request()`. It returns `Some({offset,length})` for an
   aligned range of at most 64 KiB in the original pack. Answer with **exactly**
   that range using `provide(&[u8])`. Re-querying a pending request is idempotent.
   `None` means resolution is complete.
4. `finish()` consumes the indexer and returns `.idx` v2 bytes and a summary:
   object/type/delta counts, pack checksum/bytes, expanded/compaction work, compressed
   decode work, raw range requests/bytes, lookup probes and peak tracked memory.

All operations return typed `Error {code,message}`. Validation/resolution errors
poison the indexer. Discard it after failure. Only pack v2 and self-contained
packs are supported. Missing/cyclic REF graphs fail; duplicate OIDs, invalid
OFS entry boundaries and excessive logical delta depth are rejected. Connectivity
between commits, trees and tags is outside this indexer.

Pass 2 is base-first with a bounded min-heap of ready entries ordered by pack
offset. It retains each base until its last child is resolved. This keeps ordinary
Git packs sequential, unlike depth-first traversal that can jump between distant
subtrees. Each needed compressed entry is decoded once. Forward REF children
are attached when their base OID becomes known; there are no repeated global
passes over unresolved objects.

Retained payloads occupy one fixed arena, compacted in place when needed. Dead
bases are released logically immediately, and compaction work is charged to the
expanded-work budget. Empty bases remain valid retained entries with zero payload
cost, including with `base_cache_bytes=0`. A sole immediately-ready child can use
the work buffer without an arena allocation. Packs whose live base frontier
exceeds the configured cache budget return `MemoryLimit`; they do not trigger
unbounded re-inflation. Queue/cache descriptors and immutable REF keys have
bounded, preflighted metadata allocations. OFS-only packs can predict their peak
frontier from metadata and allocate a smaller arena.

The stored copy is read from **entry.offset**, including the original header.
Header CRC, complete-entry CRC, zlib boundaries and expanded sizes are verified.
Reloaded full bases are also SHA-1 collision-detection hashed and compared with
pass 1. Storage is still trusted to preserve the immutable uploaded pack: CRC32
is not authentication against an actively malicious storage provider. The pack
trailer was verified on ingress; the stored whole pack is not redundantly hashed.

### Wasm host

`new PackIndexer(limitsJsonOrUndefined, seed16)` exposes the same operations.
`next_request()` returns a JSON string or `undefined`. Errors, including wrapper
serialization failures, throw typed `{code,message}` JSON strings. `finish()`
returns `IndexOutput`: `summary()` is JSON, `idx()` transfers its bytes once,
and `object_types()` transfers one byte per entry in pack order (logical kinds
1..4, bit 7 set for a stored delta). The server uses this vector rather than
rereading the entire pack to classify objects; only full tag targets need a small
additional read.
Always free both JS objects, including on failures.

```js
const indexer = new PackIndexer(undefined, crypto.getRandomValues(new Uint8Array(16)));
try {
  for await (const chunk of incoming) indexer.push(chunk);
  indexer.end_input();
  for (;;) {
    const json = indexer.next_request();
    if (json === undefined) break;
    const { offset, length } = JSON.parse(json);
    indexer.provide(await readPackRange(offset, length));
  }
  const output = indexer.finish();
  try {
    const idx = output.idx();
    const summary = JSON.parse(output.summary());
    // Persist idx before making refs visible.
  } finally { output.free(); }
} finally { indexer.free(); }
```

The host preserves the original pack and feeds bounded chunks, preferably 64 KiB,
with backpressure. wasm-bindgen copies ABI input before Rust can inspect it, so
the host must bound these inputs. Limits JSON and hash seeds are trusted host
configuration, never client-controlled settings.

## Memory and work limits

| Limit | Default | Hard ceiling / meaning |
| --- | ---: | --- |
| `max_compressed_bytes` | 100,000,000 B | Less than 2 GiB, including header/trailer |
| `max_objects` | 100,000 | Also subject to metadata budget |
| `max_object_bytes` | 8 MiB | Full object or expanded delta program |
| `max_delta_result_bytes` | 8 MiB | Reconstructed object |
| `max_delta_depth` | 128 | Logical depth; hard ceiling 4,096 |
| `max_expanded_bytes` | 4 GiB | Inflate, result and compaction work; ceiling 8 GiB |
| `base_cache_bytes` | 8 MiB | Retained-base arena; empty bases cost zero payload bytes |
| `max_metadata_bytes` | 16 MiB | Entries, lookup, child/REF metadata, queues and future sort order |
| `max_memory_bytes` | 56 MiB | Managed buffers plus codec reservation; cannot be raised |
| `max_resolution_steps` | 10,000,000 | Hash probes, graph/queue operations and compaction scans; ceiling 50,000,000 |
| `max_pass2_read_factor` | 2 | Raw ranges and compressed decode bytes each bounded by this times pack bytes; range 1..4 |

Limits are checked before allocations. Vectors use fallible exact reservations;
allocation-accounting rollback also handles excess-capacity failure. Remaining
child counts and other decrementing counters use checked subtraction. Frontier
size calculations use checked u64 arithmetic, including on wasm32. Work-budget
admission occurs before requesting another host range or decoding an entry.

The compressed read budget covers empty-block padding even when it expands to
zero bytes. It complements the expanded-byte limit. The Worker additionally caps
**actual S3 bytes**, including read-ahead, at 2x pack size and S3 requests at 8,000.
Native/Node hosts receive a typed `WorkLimit` if adversarial REF ordering forces
too much window rereading.

Default worst-case managed buffers remain about 49.1 MiB: 16 MiB metadata,
8 MiB retained bases, three 8 MiB work buffers, 1 MiB codec/state reservation,
and 96 KiB scratch/raw window. Payload buffers are released before index output
allocation. Index output is about 2.67 MiB at 100,000 objects. Offsets are below
2^31 by construction; the unused large-offset writer path was removed.

`peak_tracked_memory` counts vector capacities plus the conservative 1 MiB codec
allowance. It is not allocator RSS, JS memory, or all isolate memory. Fixed arenas
avoid per-object buffer fragmentation. E2E separately asserts Wasm linear memory
at most 64 MiB, including error paths. Linear memory never shrinks; the Worker's
metric includes prior requests in its shared instance. JS multipart/cache/input
buffers still require room within the 128 MiB isolate. Environmental process-wide
OOM cannot be converted reliably into a typed pack error.

## Dependencies and source

Direct versions and the lockfile are pinned:

- `gix-pack =0.77.0`, no defaults, `sha1,wasm`: pack/entry headers.
- `gix-zlib =0.4.0`: resumable decoder with consumed/produced counts.
- `gix-hash =0.28.1`, `sha1`: collision-detecting incremental hashes (`sha1dc 0.1.5`).
- `gix-object =0.66.1`: canonical kinds and loose-object headers.
- `crc32fast =1.5.0`: entry CRC32.
- `siphasher =1.0.1`: keyed SipHash-2-4 for OID table placement.

These dependencies are MIT OR Apache-2.0. `pack/delta.rs` is an original checked
implementation of the [Git delta format](https://git-scm.com/docs/pack-format),
not vendored source. It rejects malformed/overflowing varints, opcodes, copy and
literal bounds, and base/result inconsistencies. The existing `Sha1Hasher`
diagnostic API retains its separate RustCrypto SHA-1 implementation and tests.

## E2E and Worker integration

```sh
mise run check
mise run e2e:core
mise run e2e -- --target local
```

Run suites sequentially: corpus generation shares an ignored fixture directory.
No new unit tests were added. The original three SHA-1 tests remain. Core E2E
uses the native CLI and a plain Node WebAssembly host (no Worker/WASI), comparing
`.idx` bytes with `git index-pack --index-version=2` and running `git verify-pack`.

The core suite includes ordinary corpora, malformed packs, limit ceilings,
one-byte chunks, OFS/forward REF chains, branching mixed-size bases, a wasm32
frontier-overflow regression, and a raw-read-budget regression. Both hosts inject
short/long replies, shifted offsets, changed zlib bytes, changed headers and
`provide` without a pending request. Typed errors and absence of an output index
are asserted. Wasm memory is asserted after successful calls and exceptions.

Two CPU E2E probes reproduce the orchestrator's hostile packs: 20,000 OIDs
clustered in the former FNV table versus a uniform control, and an 8 MiB
empty-block-padded empty base with 20 versus 400 children. Each still produces a
Git-identical valid index. CPU assertions use native `/usr/bin/time` user+system
time (10 ms resolution on macOS) and Node `process.cpuUsage`, not network wall
time. Clustered CPU must be <=3x control +30 ms; 400-child padded CPU must be
<=3x 20-child CPU +100 ms and <500 ms native / <1,000 ms Wasm. Fixture generation
is excluded from timing; cached adversarial OIDs and padding sizes are checked.

Corpora are this repository and Limitless HEAD, 100 deterministic edit commits,
a 7 MiB incompressible blob, and Git `v2.51.0..v2.52.0`. The Worker suite adds
Git `v2.35.0..v2.52.0`: 90,197 objects, 92.69 MiB, window 32, depth 2, one thread,
compression level 1, no object/delta reuse. Each tag range has its own ignored
bare cache. Exact revisions/options/checksums are recorded in the report.

`ingestPack(body, prefix, env, ctx)` in `worker/src/pack-ingest.ts` assigns unique
pack/index keys, streams pass 1 through `S3Client.upload` (5 MiB parts; small
packs use PUT), drives pass 2 from eight reusable 1 MiB S3 buffers, writes the
index, and returns metrics. The caller authenticates/registers objects before
moving refs. Failure cleanup uses `ctx.waitUntil` to abort/delete unique keys;
isolate termination or storage outages still need lifecycle/GC backstops.

The admin-only `POST /_diag/packs/<e2e-prefix>` exposes this for the existing
local/remote suite. It caps input at 95 MiB. The Worker suite independently
fetches stored pack/index bytes through curl SigV4, verifies them with Git, checks
three malformed packs leave no objects/multipart uploads, and enforces <=2x S3
read bytes and <=200 total S3 calls for the large corpus. It does not deploy.

Reports live under `core/target/`: `step3-hardening.json`,
`worker-packs-local.json` / `worker-packs-remote.json`, and the core `results.json`
under `e2e-core/run/`. Native RSS and Wasm linear memory are distinct metrics.
Worker timing is wall time, not CPU usage. `limits.cpu_ms=300000` remains for the
paid-plan POC; remote CPU, latency and concurrent-isolate memory need measurement.

Generated Wasm/JS/types are ignored in `core/pkg/`; build with `mise run build:core`.
wasm-bindgen crate/CLI are pinned to 0.2.130. Deploy regenerated bindings and the
updated host together because constructors now require the random seed.

## Upload-pack read path

The host-driven reader/generator, native CLI, and `mise run e2e:read` harness are
covered in [the read API and memory notes](src/read/README.md).

## Commit builder

`litegit_core::commit::CommitBuilder` (JS `CommitBuilder`) builds a commit from
file changes on top of a parent tree for the Stage 2 API. Construct it with
`Metadata` (`parent`, `parent_tree`, `author`, optional `committer`, `message`;
identities carry `time` in epoch seconds and `tz` as `+HHMM`) and optional
`Limits`, then call `put(path, bytes, executable)` and `delete(path)`. Each
`next_request()` returns a tree ID to answer with its raw object bytes through
`provide_tree()`, verified by SHA-1, until it returns none. `finish()` returns
the commit and tree IDs and a version 2 pack of the new blobs, trees, and commit
(full zlib objects with a trailer). Unchanged trees are not re-sent.

Paths follow the API rules (no empty, `.`, `..`, or `.git` segment, NUL,
backslash, leading or trailing `/`, at most 4096 bytes). Duplicate paths,
puts above or below another put, deleting a missing path or a directory, a put
beneath a file, symlink, or submodule, and a put over a directory return typed
errors. Untouched entries keep their modes, including `120000` and `160000`.
Directories emptied by deletes are removed. A missing trailing newline is added
to the message.

| Limit | Default |
| --- | ---: |
| `max_file_bytes` | 8 MiB |
| `max_total_bytes` | 32 MiB of file content |
| `max_changes` | 1,024 |
| `max_tree_bytes` / `max_total_tree_bytes` | 8 MiB / 32 MiB |
| `max_tree_requests` | 4,096 |
| `max_path_depth` | 256 segments |
| `max_message_bytes` | 1 MiB |

`mise run e2e:commit` builds commits with the native `build-commit` host and
Wasm in Node on a synthetic repository and this one, imports each pack with
`git index-pack --strict`, and requires identical packs from both runtimes,
`git fsck --full --strict`, and `ls-tree`/`show` output matching the changes.

## Pack merger

`litegit_core::compact::Merger` (JS `PackMerger`) merges immutable packs and
writes a standard idx v2 without inflating or recompressing object payloads.
Add sources with `add_pack(size, idx_bytes)`, then call `seal()`. It sorts OIDs,
returns the unique count, and rejects `max_unique_objects` before any source
range or output. `next_request()` / `provide()` first scan bounded header runs
and compute each source's delta depths. The shallowest copy wins, with source
order breaking ties. Because every selected base has source depth below its
child, duplicate selection cannot deepen chains or create cycles.

Depth/cycle admission completes before output, and every streamed header checks
its admitted depth again. OFS distances are rewritten. If the shallowest base
occurs later, its child's OFS header becomes a forward REF header; the compressed
program is copied unchanged. Source CRCs, new CRCs, pack hash and idx are checked
or generated as before. Drain `take_output()` after each call; `finish()` returns
the tail, idx and summary. Header preflight plus copy reads at most twice the
source bytes in native/Node hosts; S3 aligned read-ahead has a separate budget.

Metadata accounting is 120 bytes per input record (including sort order, output
idx/tuples and depth workspace), plus one bounded input window and pending output.
Record growth reserves exact fallible capacity. Offsets and output stay below 2 GiB.

| Limit | Core default | Dedicated Worker |
| --- | ---: | ---: |
| `max_packs` | 1,024 | 64 |
| `max_objects` | 500,000 input | 120,000 input |
| `max_unique_objects` | 100,000 | 100,000 |
| `max_delta_depth` | 128 | 128 |
| `read_window_bytes` | 4 MiB | 2 MiB |
| `max_pending_output_bytes` | 8 MiB | 4 MiB |
| `max_output_bytes` | 2^31 - 1 | 2^31 - 1 |
| `max_metadata_bytes` | 40 MiB | 16 MiB |

`mise run e2e:compact` checks native/Wasm output equality, byte-identical Git
indexes, strict fsck, source/host faults, unique admission before reads, source
depth rejection before output, backward OFS rebases, forward REF conversions,
and 129 repeated shallow merges whose resulting depth stays one.

The reader also exposes `Generator::new_count(wants, limits)` (fourth JS
`PackGenerator` argument `true`). It traverses commits, trees and tags, counts
blobs using verified object-table kinds without reading their payloads, and
emits only lookup/range/done events. Compaction uses this to attest that a stored
pack has no unreachable objects before enabling direct clone streaming. The
object table and source packs must already have passed ingress validation.

## Host-driven read APIs

[History/tree/compare sessions](src/history/README.md) provide commit walks,
TREESAME path history, merge bases, listings and Git-compatible tree/blob diffs
for the [agent read contract](../docs/contract-read-api.md). They share the
validated ObjectReader host protocol. `mise run e2e:history` verifies native and
Wasm output against Git, with memory and request measurements.
