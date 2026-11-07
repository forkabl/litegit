# Core

Platform-independent Rust, shared by native hosts and wasm32-unknown-unknown.
The pack indexer performs no filesystem access, clocks, mmap, threads, network
calls, or JS callbacks. The native CLI and Node E2E host supply file reads.
Worker integration is a later step.

## Pack indexer API

Native entry point: `litegit_core::pack::Indexer`. Every operation returns
`Result<_, Error>` with an `ErrorCode` and message. Validation/resolution errors
poison the indexer; discard it rather than continuing a partially validated operation.

1. `Indexer::new(Limits)` validates configuration before allocating buffers.
2. `push(&[u8])` accepts arbitrary chunk boundaries, including empty chunks.
   Pass 1 parses pack/entry headers, streams zlib into a 32 KiB scratch buffer,
   hashes full objects without retaining their payloads, and records compact
   offsets, CRC32s, types, sizes, and OFS/REF bases. It retains only the first
   20 expanded bytes of delta programs to validate their size headers.
3. `end_input()` declares EOF, rejects truncation/count inconsistencies, and
   verifies the pack SHA-1 trailer. No range reads or index output precede this.
4. Repeatedly call `next_request()`. `Some(RangeRequest { offset, length })`
   requests an aligned, at-most-64-KiB compressed window of the original pack.
   Answer with **exactly** that range through `provide(&[u8])`. The same pending
   request can be queried repeatedly. `None` means resolution is complete.
   A single bounded window reuses nearby compressed entries across resolutions.
5. `finish()` consumes the indexer and returns `Output { idx, summary }`.
   The index is standard v2: sorted SHA-1 IDs, fanout, CRC32, offsets, pack hash,
   and index hash. Large-offset encoding is implemented, although default packs
   cannot reach 2 GiB. Summary includes counts per logical type, deltas, pack
   bytes/checksum, expanded work, range count/bytes and peak tracked memory.

Pass 2 iteratively materializes a base, inflates delta programs, applies checked
copy/insert instructions, and hashes the resolved objects. Resolved bases have
an 8 MiB byte-budgeted LRU with at most 64 slots. Evicted bases can be decoded
again from the pack. Both dependency traversal and logical depth are limited,
including when a cached base hides an earlier part of a chain. Forward REF bases
resolve through repeated dependency passes. A stalled REF graph is rejected as
`MissingBase` (missing and cyclic unknown-OID graphs cannot be distinguished).
OFS bases must name an earlier entry boundary. External/thin bases are rejected.
Range-decoded bytes are checked against the CRC recorded in pass 1. Duplicate
object IDs are rejected, matching `git verify-pack`'s integrity requirement.
Object graph connectivity between commits/trees/tags is outside this indexer.

The wasm-bindgen class is `PackIndexer`, with the same methods plus a JSON limits
constructor. Omitted keys use defaults; unknown keys are errors. `next_request()`
returns a JSON string or `undefined`; errors throw a JSON string containing
`{code,message}`, not a Wasm trap. `finish()` returns `IndexOutput`, whose
`summary()` returns JSON and whose `idx()` transfers the bytes once. Call
`free()` on both JS objects when done, including on failure.

```js
const indexer = new PackIndexer(JSON.stringify({ max_delta_depth: 64 }));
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
  } finally {
    output.free();
  }
} finally {
  indexer.free();
}
```

The host must preserve the original pack for pass 2. Feed bounded chunks,
preferably 64 KiB, with backpressure. wasm-bindgen copies input into linear
memory before entering Rust, so Rust cannot limit an oversized ABI input before
that copy. Limits JSON is trusted host configuration, not repository input.

## Memory and work budget

All configurable limits below are checked before input-dependent allocations.
Buffers use fallible exact reservations. Counters use checked arithmetic for
untrusted lengths; decoder output may never exceed the declared size.

| Limit | Default | Meaning |
| --- | ---: | --- |
| `max_compressed_bytes` | 100,000,000 bytes | Entire incoming pack, including header/trailer |
| `max_objects` | 100,000 | Header count, before metadata reservation |
| `max_object_bytes` | 8 MiB | Full object or inflated delta program |
| `max_delta_result_bytes` | 8 MiB | Reconstructed object, checked from delta header |
| `max_delta_depth` | 128 | Logical chain depth and iterative traversal path |
| `max_expanded_bytes` | 4 GiB | Cumulative inflate/result work, including pass-2 rereads |
| `base_cache_bytes` | 8 MiB | Cached payload capacity; zero disables payload caching |
| `max_metadata_bytes` | 16 MiB | Entries, OID lookup, resolver/cache metadata and future sort order |
| `max_memory_bytes` | 56 MiB | Aggregate managed buffers plus fixed codec/state reservation |
| `max_resolution_steps` | 10,000,000 | Dependency traversal and entry scans, including unsuccessful REF passes |

The metadata limit is independent of the count limit and includes storage for
future index sorting. Metadata sizes reflect the target's actual type sizes.
Both checks apply. The 56 MiB ceiling and depth ceiling of 4,096 cannot be raised
through configuration; unsupported settings return `InvalidLimits`.

Worst-case default live buffers during delta application are at most 16 MiB
metadata + 8 MiB cache + 8 MiB base + 8 MiB program + 8 MiB result + 1 MiB fixed
codec/state reservation + 96 KiB scratch/window, about **49.1 MiB**. The index
output is allocated after active payloads and the cache are released; at the
100,000-object limit it is about 2.67 MiB. The global memory limit also protects
configurations that raise individual limits within the supported ceiling.

`peak_tracked_memory` counts reserved vector capacities and a conservative
1 MiB allowance for inflater/hash/struct state. It is not allocator RSS, JS
memory, or a proof about fragmentation. The E2E suite separately measures peak
native RSS and Wasm linear memory. The latter never shrinks. Hosts still need
room for input/output copies, multipart buffers and other requests in the
128 MiB isolate. Environmental process-wide OOM is outside typed input-error
handling; hostile pack declarations are rejected before large allocations.

## Reuse and delta implementation

Exact direct dependency pins and transitive versions are in `Cargo.toml` and
`Cargo.lock`. The indexer uses:

- `gix-pack =0.77.0`, `default-features=false`, `sha1,wasm`: pack and entry headers.
  No filesystem-oriented index writer or whole-compressed-entry iterator.
- `gix-zlib =0.4.0`: resumable zlib-rs decoder with exact consumed/produced counts.
- `gix-hash =0.28.1`, `sha1`: incremental collision-detecting SHA-1, including
  pack/object/index hashes. Locked `sha1dc` is 0.1.5.
- `gix-object =0.66.1`, `sha1`: canonical Git object kind/loose header encoding.
- `crc32fast =1.5.0`: CRC32 over the original entry header and compressed bytes.

These gix crates are MIT OR Apache-2.0; crc32fast is MIT OR Apache-2.0.
`pack/delta.rs` is an original checked implementation of the
[documented Git delta format](https://git-scm.com/docs/pack-format), not vendored
source. No upstream source/license notice was copied or needs preserving there.
It rejects overflowing/truncated varints, invalid opcodes, copy/literal range
errors, and base/result size inconsistencies. We retain upstream dependency
licenses through Cargo metadata and lockfile provenance.

The pre-existing `Sha1Hasher` diagnostic API and its tests remain compatible.
It uses the separately pinned RustCrypto SHA-1 crate, not the indexer's
collision-detecting hash path.

## Build and verification

Run from the repository root:

```sh
mise run build:core
mise run e2e:core
mise run check
```

`e2e:core` builds the native `core/target/release/index-pack` CLI and executes
`tests/e2e/core.mjs`. It drives the same Rust API natively and via wasm-bindgen
in Node using `WebAssembly.Module`/`initSync`, with no Worker or WASI. All new
behavior tests are E2E; no unit tests were added.

For every corpus and positive fixture it requires byte-identical `.idx` output
against `git index-pack --index-version=2` and passing `git verify-pack -v`:

- This repository's HEAD and `/Users/arhmjn/projects/forkabl/limitless` HEAD.
- 100 deterministic commits repeatedly editing eight files (1,000 objects).
- A 7 MiB deterministic incompressible blob, verifying streamed full-object hashing.
- Git's `v2.51.0..v2.52.0` history slice, fetched into the gitignored
  `core/target/e2e-core/cache/git` bare repository. Initial tag snapshots are
  shallow; a `--shallow-exclude=v2.51.0` fetch loads the intervening history.
  The range produces 14,773 objects and a 16.51 MiB self-contained pack here.
  Packs must remain below 100 MB. The cache avoids repeated network fetches.
- Empty packs/blobs, one-byte chunk boundaries, OFS chains and forward REF chains.

Hostile cases include all nine required pack failures plus unsupported versions,
metadata/object-count/compressed/result/global-memory limits, malformed headers,
duplicate OIDs, zero OFS distances, size mismatches, stalled REF graphs and
invalid delta opcodes. Each must exit cleanly with the expected typed error in
both runtimes; signals, panics, traps and untyped failures fail the suite.

Artifacts, source revision manifest, range counts and timing/memory results are
in `core/target/e2e-core/run/results.json`. Native RSS comes from `/usr/bin/time`
(macOS or Linux); wall times include process startup. Wasm peak linear memory is
sampled after each synchronous call (memory only grows). This excludes Node's JS
heap; it is distinct from the Rust tracked-memory figure. The 64 KiB compressed
window reduced the Git slice from 11,566 per-entry reads to 608 host requests
(37.40 MiB read), without unbounded caching. Results are local measurements, not
Worker CPU, S3 latency or concurrent-isolate benchmarks. Pathological REF ordering
can still need many dependency passes, bounded by the work limit.

Generated Wasm/JavaScript/types live in ignored `core/pkg/`. wasm-bindgen crate
and CLI are pinned to 0.2.130 and must be updated together. We use `--target web`
and `initSync({ module })` with Wrangler's precompiled `WebAssembly.Module`;
Worker source is unchanged by this stage.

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
