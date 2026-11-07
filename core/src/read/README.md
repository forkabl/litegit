# Upload-pack reader and generator

`litegit_core::read` computes the exact reachable-wants minus reachable-haves
object set, then emits a self-contained pack v2. It is independent of storage,
Cloudflare, filesystems, clocks and threads. A locally polled Rust future holds
the state machine between host responses; it does not require an async runtime
or call into JavaScript.

## Native API

```rust
Generator::new(wants: &[String], haves: &[String], limits: pack::Limits)
    -> Result<Generator>;
Generator::next_event(&mut self) -> Result<Event>;
Generator::provide_lookup(&mut self, rows: &[Option<Location>]) -> Result<()>;
Generator::provide_ranges(&mut self, bytes: &[u8]) -> Result<()>;

enum Event {
    Request(Request),
    Chunk(Vec<u8>),
    Done(Summary),
}
enum Request {
    Lookup { oids: Vec<String> },
    Ranges { ranges: Vec<Range> },
}
struct Location {
    pack_id: String,
    offset: u64,
    end_offset: u64, // exclusive, from the next idx offset or pack size - 20
    kind: Kind,      // commit, tree, blob, tag; serialized as "type"
}
struct Range { pack_id: String, offset: u64, length: usize }
```

An unanswered request can be polled repeatedly. Lookup replies must have one
location or `None` for each requested OID, in order. Range replies are the
concatenation of exactly the requested byte spans, in order. The core rejects
short/long responses, incorrect decoded object hashes/types, bad spans, and malformed
metadata with `{code, message}` errors. Validation errors poison the generator;
discard it after failure. Write each output chunk before polling again.

Unknown have roots are ignored. Missing wants, referenced graph objects, or REF
bases return `MissingObject`. Gitlinks in trees belong to another repository and
are not traversed. Commit parents/trees and annotated tag targets are traversed
using gitoxide's borrowed object iterators. Blob types come from the lookup table;
blob payloads are never inflated during the walk. Decoded metadata object IDs use
collision-detecting SHA-1. OFS bases are read by offset until zlib ends; REF bases use OID lookup.
Resolution is iterative and cycle/depth limited, including cached chain depths.

After the walk determines the exact output count, entries are ordered by stored
pack and offset. Full entries are copied byte-for-byte. A delta with a base also
in the output becomes REF_DELTA with the original compressed delta program. If
the base is excluded, the resolved full object is recompressed. An OFS base whose
preferred lookup location is in another pack must first be resolved to identify
its OID; the delta is still copied when that OID is in the output. Blob inflation
is confined to these writer reconstruction paths. Metadata-object rereads are
checked against the encoded-entry SHA-1 recorded during the walk. Copied blobs
trust the validated index/lookup rows and immutable stored packs; they are not
reinflated to revalidate their OIDs. A new incremental SHA-1 covers the generated header/entries;
the final 20 bytes are its trailer. No external/thin bases are emitted.

## JavaScript API

```ts
new PackGenerator(wantsJson: string, havesJson: string, limitsJson?: string);
next_event(): string;
provide_lookup(rowsJson: string): void;
provide_ranges(concatenatedBytes: Uint8Array): void;
take_chunk(): Uint8Array;
free(): void;
```

`next_event()` returns one JSON event:

- `{"kind":"lookup","oids":[...]}`: at most 256 OIDs.
- `{"kind":"ranges","ranges":[{"pack_id":"...","offset":12,"length":1048576}]}`:
  one coalesced range of at most 1 MiB per event. Only one storage connection is
  needed; the protocol shape remains a list for hosts.
- `{"kind":"chunk","length":...}`: call `take_chunk()` once before advancing;
  chunks are at most 64 KiB, including header and trailer chunks.
- `{"kind":"done","summary":{...}}`: the stream is complete.

Lookup JSON uses `{"pack_id":"...","offset":12,"end_offset":123,"type":"commit"}`
or `null` for each OID. Errors throw JSON strings, matching the indexer's convention.
Always call `free()`, also on failure. Native and Wasm output is byte-identical.
The Worker adapter can implement `PackSource.generate(wants, haves)` by driving
these events with DO object lookups and S3 Range GETs. The DO needs `end_offset`.

## Bounds and memory

The generator reuses `pack::Limits`, the checked `pack::delta` implementation,
pack header validation, and the aggregate memory accounting helper. Its defaults
are the indexer's: 100,000 visited OIDs (including exclusion/dependency metadata),
8 MiB objects/programs/results, depth 128, 4 GiB expanded work, 16 MiB metadata,
8 MiB base cache, 10 million work steps, and a hard 56 MiB tracked-memory ceiling.

For reads, `max_compressed_bytes` also caps each host pack offset and the generated
pack size. Offsets must fit exact JavaScript integers. Compressed entries are
limited to `max_object_bytes + 64 KiB`. Total range bytes are capped by
`max_expanded_bytes` independently of expanded decoding work.

Metadata is reserved and checked before traversal. The base LRU has at most
1,024 slots and its configured byte budget; the range LRU has sixteen 1 MiB
windows (16 MiB). Both are bounded by the aggregate memory ceiling. The walk
orders each looked-up frontier by pack offset. Growing lookup knowledge extends
partial windows without rereading their prefix, and output copies directly from
those windows in pack order. There is no blob prefetch during the walk.
Delta programs are reread after resolving their base, so deep chains do not
retain one payload per level. Full object fallback uses incremental gix-zlib
compression into a 64 KiB output buffer. Copying entries can retain one bounded
window, not a complete compressed entry. Eligible bases and range windows are
evicted before large allocations.

Tracked memory includes reserved vector capacities, path/cache metadata, a
2 MiB codec/protocol workspace, and a conservative allowance for continued commit
headers allocated by gitoxide. It is not process RSS or Wasm linear memory.
Native inventory tables and host/JS buffers are outside that budget. wasm-bindgen
copies ABI input before Rust can reject it: hosts must bound replies to the
requested sizes. Root JSON is capped at 8 MiB and 100,000 entries per list;
lookup JSON is capped at 64 KiB and validates each field before retention.

The generator emits nothing until the walk succeeds. An error during writing
can leave a partial stream without a valid trailer; the host must fail that
response. Per-generator bounds do not prove a 128 MiB Worker isolate bound under
fragmentation, transport buffers, and concurrent requests.

## CLI and E2E

```sh
core/target/release/read-pack PACK_DIR OUT.pack '["<want>"]' '["<have>"]' '{}'
core/target/release/read-pack --table PACK_DIR
mise run e2e:read
mise run check
```

The CLI builds its host table from stored `.idx` v2 files and entry headers. The
E2E harness builds every stored index with our indexer. It verifies native and
Wasm full-clone/incremental packs with `git index-pack --strict`, exact object-set
comparison to `git rev-list --objects <wants> --not <haves>`, and
`git fsck --full --strict` in recipient repositories. Incremental recipients are
seeded with the have closure, but `--fix-thin` is never used.

Corpora use all captured refs from Forkabl and Limitless, the existing 100-commit
delta corpus, the 7 MiB incompressible fixture, and the complete available Git
v2.51.0..v2.52.0 history. The shallow Git source is fast-exported/imported into a
fixture: boundary commits become roots, signed tags are stripped, and descendant
commit IDs change. Trees/blobs and the available commit history are preserved.
The blob fixture has two snapshot commits and nested annotated tags. Stored packs
are redeltified by stock Git, then indexed by our indexer, to exercise OFS bases.

The main Git incremental case uses an earlier ancestor. Plain rev-list can emit
redundant objects for disconnected negative roots, so an additional unrelated-have
case uses `--use-bitmap-index` to check exact reachability subtraction. Other cases
cover empty output, unknown haves, multiple stored packs, OFS/forward REF chains,
full-object fallback, depth limits, missing host objects, short ranges, visited
count limits, and work limits. No unit tests are added.

Results and frozen source/ref manifests are in
`core/target/e2e-read/run/results.json`. Times include process startup. Native peak
RSS includes the CLI inventory; Wasm figures are peak linear memory sampled after
each call and exclude Node's JS heap. Results are local, not Worker CPU or S3
latency measurements. Read amplification and round trips remain workload-dependent.

## Storage I/O regression gate

Every Wasm host call is checked against a 64 MiB linear-memory ceiling, including
calls that throw. Full-clone corpora assert zero blob inflations. Summary counters
separate lookup requests, range requests/bytes, skipped blobs, and recompressed
objects/blobs. The Git history clone must use at most 150 combined lookup and
range requests and read at most 1.5 times its output size; incremental reads must
stay below twice their output size.

For a before/after comparison, preserve an entire previous `run/` directory and
reuse its frozen refs and indexed packs:

```sh
mise run e2e:read -- --reuse-corpus core/target/e2e-read/before-run
```

Normal runs still rebuild the corpora. The frozen-corpus mode never modifies the
preserved inputs. Timings include process startup; native RSS and Wasm linear
memory are different measurements, and neither includes remote S3 latency.

## Standalone object access

`ObjectReader` uses the same lookup/ranges exchange, range windows, delta decoder,
base cache, typed errors, and limits without constructing a pack. It verifies
materialized object hashes and types, including blobs. It yields every requested
OID in input order, including duplicates. Unlike the pack graph walk, reading a
blob's contents necessarily inflates it.

```rust
ObjectReader::new(oids: &[String], limits: Limits) -> Result<ObjectReader>;
ObjectReader::next_event(&mut self) -> Result<ObjectEvent>;
ObjectReader::provide_lookup(&mut self, rows: &[Option<Location>]) -> Result<()>;
ObjectReader::provide_ranges(&mut self, bytes: &[u8]) -> Result<()>;

enum ObjectEvent {
    Request(Request),
    Object(ReadObject), // { oid: String, kind: Kind, size: usize, bytes: Vec<u8> }
    Done(Summary),
}
```

```ts
new ObjectReader(oidsJson: string, limitsJson?: string);
next_event(): string;
provide_lookup(rowsJson: string): void;
provide_ranges(bytes: Uint8Array): void;
take_object(): Uint8Array;
free(): void;
```

A JS object event is `{"kind":"object","oid":"...","type":"tree","size":123}`.
Call `take_object()` exactly once before advancing. Payload bytes never pass
through JSON. Consume each payload before polling again and free the reader on
success or error. Individual objects retain the configured object/result limits;
aggregate emitted bytes are bounded by `max_expanded_bytes`. Summary `objects`
counts returned objects and `output_bytes` counts uncompressed bytes; pack-only
summary fields remain zero/empty.

Metadata reservation is tightened to the maximum possible dependency count for
the requested OIDs (or path), within the configured `max_objects` ceiling. Single
file reads therefore do not reserve metadata for an entire repository.

## Path lookup

`PathLookup` resolves a relative UTF-8 path within a commit to a blob OID and
its six-digit Git mode. It verifies the commit and trees, looks up the leaf's
type/existence, and does not read the leaf blob's payload. Symlinks return mode
`120000` without following them. Directories and gitlinks return `NotBlob`;
missing paths return `PathNotFound`. Absolute paths, empty/dot/dot-dot components,
NULs, and paths over 4096 bytes return `InvalidPath`. The root must be a commit;
callers can first read/peel an annotated tag with `ObjectReader` if needed.

```rust
PathLookup::new(commit_oid: &str, path: &str, limits: Limits) -> Result<PathLookup>;
PathLookup::next_event(&mut self) -> Result<PathEvent>;
PathLookup::provide_lookup(&mut self, rows: &[Option<Location>]) -> Result<()>;
PathLookup::provide_ranges(&mut self, bytes: &[u8]) -> Result<()>;
// PathEvent::Request(Request), or Done(PathResult { oid, mode, summary })
```

```ts
new PathLookup(commitOid: string, path: string, limitsJson?: string);
next_event(): string; // lookup/ranges, then {kind:"done",oid,mode,summary}
provide_lookup(rowsJson: string): void;
provide_ranges(bytes: Uint8Array): void;
free(): void;
```

To read a file, drive `PathLookup`, then drive an `ObjectReader` for the returned
OID. To feed trees into a commit builder, request their OIDs with `ObjectReader`;
returned tree bytes are the original binary Git serialization.

The native test host also supports:

```sh
core/target/release/read-objects objects PACK_DIR OUTPUT_DIR '["<oid>"]' '{}'
core/target/release/read-objects path PACK_DIR '<commit-oid>' 'dir/file.txt' '{}'
```

`e2e:read` compares object type, size, and raw bytes with `git cat-file` in both
runtimes, including OFS/REF deltas, blobs, trees, commits, tags, duplicate requests,
and empty lists. Path results are checked against `git ls-tree`, including
executable, Unicode/space, and symlink paths. Negative checks cover missing paths,
non-blob targets, invalid roots/paths, object limits, missing objects, and short
ranges. Wasm object/path calls retain the 64 MiB linear-memory assertion.
