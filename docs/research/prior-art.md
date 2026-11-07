# Stage 0b: prior art and wasm feasibility

2026-11-07. Read against `plan.md` and `poc.md`. Findings below distinguish source inspection, executed checks, and recommendations. No upstream code was changed; experiments are in `/tmp/litegit-research`.

**Recommendation:** reuse gitoxide's low-level Rust components; build Litegit's incremental indexing coordinator and small TypeScript server layer. Borrow pack-preservation and fetch-rewrite ideas from both servers. Neither server nor gitoxide's complete index-writing pipeline is a drop-in fit for the proposed S3/Worker architecture.

**Snapshots and maintenance**

| Project | Inspected revision | License and maintenance evidence |
| --- | --- | --- |
| [git-on-cloudflare GitHub mirror][goc] | `007a96eae94c8f562d223f81eb7548c8f7c38673`, 2026-05-13 | [MIT][goc-license]; observed mirror main has no newer commit. |
| [Rachel's self-hosted git-on-cloudflare][rachel] | `55e216d3b60bbe21f7da8391c76ce0c0e6efff32`, 2026-05-16 | Same MIT license. One commit ahead of the mirror: automatic compaction now caps source windows at 20,000 objects / 16 MiB. Use this revision for that design detail. |
| [littledivy/durable-git][dgit] | `d5eba04eda584b855a1bde1f86a836b751c378c0`, 2026-08-21, npm `0.0.8` | [MIT][dgit-license]; latest observed main/release is about 11 weeks old. Contributions are emailed patches, not PRs. |
| [gitoxide][gix] | Main `bc4d8135306797b528170709b231faf3e6ebe170`, 2026-11-06; also tested published crates | MIT OR Apache-2.0 for the evaluated gix crates. Active main, extensive fixtures/tests, explicit wasm QA declarations. Pre-1.0 APIs and dependency splits still change. |

These dates describe observed main branches, not a claim that the projects are abandoned.

**Server comparison**

| Area | git-on-cloudflare / Rachel | dgit |
| --- | --- | --- |
| Architecture | Stateless TS Worker handles protocol, upload, indexing, reads and rewrite; repository DO owns refs, leases and SQLite pack catalog. D1 supplies ownership/auth metadata; queue-driven compaction. Close to Litegit's heavy-work-outside-DO split. [Receive pipeline][goc-receive] | TS Worker routes/authenticates; one repository DO performs ingest, indexing, graph walks and initial pack generation. Registry DO lists repositories. A hot repo's expensive work remains in its DO. [Repo][dgit-repo] |
| Durable representation | R2 binding stores immutable `.pack`, standard `.idx`, and `.refs` graph sidecars. DO catalog selects visible packs; lookup uses indexes in R2, rather than Litegit's proposed per-object DO table. [Storage][goc-storage], [resolver][goc-resolve] | SQLite stores refs, object location/type/size/base-OID index, pending deltas and small raw packs in 1 MiB rows. With R2 bound, large packs (declared size >=16 MiB) and unknown-length packs use R2 multipart; small declared packs still use SQLite. Derived full-clone packs also live in R2. No standard `.idx` artifact. [Pack store][dgit-store] |
| Parsing/indexing | Upload first, then sequential R2 scan: pako raw inflater counts consumed bytes; code manually validates zlib header/Adler-32, pack SHA-1 and entry CRC32. Flat typed arrays hold metadata. Second pass resolves OFS/REF deltas, including forward references and external bases, then writes `.idx`/`.refs` and checks connectivity before DO commit. [Scan][goc-scan], [inflate][goc-inflate], [resolver][goc-resolve] | Stream/store incoming bytes while checking pack SHA-1, then sequential scan with pako. Hash full objects, resolve hot delta bases eagerly, spill unresolved deltas to SQLite, and page/retry them until resolved or no progress. Existing packs/loose objects can supply thin bases. [Pack store][dgit-store] |
| Memory | 1 MiB scan windows, 4 MiB resolve windows, 32 MiB payload LRU; hard 250,000-object and 32-bit-offset limits. Full objects are still materialized and hash input can copy them; delta application allocates the declared result. The 32-bit object-size ceiling is far above 128 MiB. These controls do not establish a safe total-isolate bound. [Scan][goc-scan], [delta][goc-delta] | Defaults on Workers: 16 MiB object cache, four 1 MiB raw chunks, 16 MiB multipart parts. Full entries over 8 MiB can be hashed without retaining output. Iterative delta chains are cycle-checked and capped at 50,000. However, deferred/read paths fully inflate objects; delta targets may allocate up to 512 MiB. Offset maps and graph sets add metadata memory. Not a hard 128 MiB guarantee. [Pack store][dgit-store], [delta/writer][dgit-pack] |
| Fetch generation | Compute wanted-minus-have closure using `.refs`; select compressed entries with required delta bases; rewrite headers/OFS distances and stream ranges with incremental SHA-1. Whole-pack fast path exists. Cycles/duplicate representations have explicit handling; synthetic full-object fallback caps each payload at 8 MiB and aggregate payloads at 32 MiB. [Rewrite][goc-rewrite] | Walk wanted closure excluding have closure. Copy compressed full entries; convert stored OFS deltas to REF deltas when their base is also sent; otherwise inflate/recompress a full object. Incremental SHA-1 writer, backpressure through stream pulls, multipart clone-cache capture. Warm reachable-set SQL paging avoids a full in-memory set for full clones; cold/incremental graph walks still scale with object count. [Protocol][dgit-protocol], [writer][dgit-pack] |
| Protocol scope | Fetch expects v2 (`ls-refs`, `fetch`); receive-pack uses v0-style ref advertisement, report-status, delete-refs, atomic, sideband and ofs-delta. SHA-1; no advertised shallow/partial support. External thin bases are accepted on push even though README emphasizes thick fetches. [Capabilities][goc-caps], [routes][goc-routes] | v0 and v2 fetch, v0 receive-pack; depth/deepen/unshallow, progress, forced updates/deletion and thin push bases. Generated fetch packs are self-contained when preserving deltas. SHA-1; no advertised partial-clone filters, SHA-256 or atomic push capability. [Protocol][dgit-protocol] |
| Limits/quality assessment | Better-separated modules and substantial unit/Worker regression tests, including malformed packs, missing parents, delta cycles and duplicate ownership. Risks: dependence on pako internals; permissive fetch argument parsing; 32-bit bitwise delta arithmetic; storage/auth/cache coupling. README's 30 s CPU statement disagrees with configured 300,000 ms. Self-hosted compaction explicitly blocks over-budget windows rather than proving arbitrary-size compaction. [Tests][goc-tests], [args][goc-args], [config][goc-config] | Small runtime dependency surface (pako only), strict pkt-line parsing, connectivity/CAS checks, explicit cache budgets and a stock-Git E2E script. Large `repo.ts`/`packstore.ts` concentrate responsibilities; deferred passes and first full-clone construction can be CPU-heavy. README acknowledges Workers memory/CPU bounds and recommends celld for the largest repos. Config requests 300,000 ms CPU. [E2E][dgit-e2e], [README][dgit], [config][dgit-config] |

Both use R2 bindings, not a provider-neutral S3 client. Neither implements Litegit's exact transaction/idempotency contract. Their performance claims are not independently established here. A real public clone of Rachel's main succeeded (server reported 3,638 objects); `git fsck --strict` exited 0 with dangling-commit notices. Upstream test suites and production load were not run.

**Gitoxide: usable pieces and boundaries**

| Crate / API | wasm32-unknown-unknown result and suitability |
| --- | --- |
| `gix-pack 0.77.0` | Compiles with `default-features=false`, features `sha1,wasm,streaming-input,generate`, without `parallel`. Header/entry parsing and memory-backed `data::File::from_data(&[u8], ...)` work without mmap. `File::at()` still requires filesystem/mmap; `wasm` disables the file-oriented bundle writer, not every OS-dependent API. [Manifest][pack-manifest], [memory backing][pack-init] |
| `gix-object 0.66.1` | SHA-1 feature enabled; blob parsing and object-ID computation executed successfully. Commit/tree/tag codecs are buffer-based and suitable for connectivity/API work. Disable external-signature facilities. [Manifest][object-manifest] |
| `gix-hash 0.28.1` | SHA-1 feature enabled; hashing executed successfully with collision-detecting `sha1dc 0.1.5`, no host imports. Use its incremental hasher for object and pack digests. [Manifest][hash-manifest] |
| `gix-features 0.50.0` | `default-features=false, features=["crc32"]` compiled and CRC32 executed. Current `gix-pack` no longer depends on this umbrella crate: hashing, parallel helpers and zlib have separate crates. `0.50.0` has no `zlib` feature; older recipes need updating. Avoid filesystem/walkdir/parallel features. [Versioned features][features-manifest] |
| `gix-zlib 0.4.0` | Default pure-Rust `zlib-rs` backend compiled and ran; lock resolved `0.6.8`. `Decompress` exposes consumed/produced counts and resumable bounded output buffers: the best fit for Litegit's push/pull state machine. Optional `sirocco` also compiled/ran. Published `0.4.0` resolves sirocco `0.2.1` for inflate/stream measurement while zlib-rs still compresses; main uses `0.3.1` and also supports sirocco compression. No C zlib toolchain required. [Published manifest][zlib-published], [main manifest][zlib-main], [decoder][zlib-decoder] |
| `gix-packetline 0.24.1` | Compiled with both `blocking-io,async-io`; buffer decoder accepted valid framing and rejected invalid hex at runtime. Reusable in Rust, but keeping protocol framing in TS avoids extra boundary traffic. [Manifest][packetline-manifest] |
| `gix-protocol 0.68.0` | Published crate failed even with only `sha1`; main failed with `sha1` and with `async-client`. Transitive `gix-sec 0.16.1` assumes Unix metadata/UID APIs. Also primarily a client fetch/handshake abstraction, not a receive/upload-pack server. Do not adopt for Litegit's TS server. [Manifest][protocol-manifest], [identity][sec-identity] |

**Streaming indexing is only partly reusable:**

- `data::input::BytesToEntriesIter<BufRead>` discovers entry offsets, compressed/decompressed sizes, CRC32 and verifies the trailer. It discards expanded output while measuring, but its pass-through reader still buffers **one entire compressed entry**, even in `Ignore`/`Crc32` modes. It does not compute every object's OID or finish delta resolution by itself. An I/O error terminates iteration, so `WouldBlock` is not a resumable JS-chunk boundary. [Implementation][pack-input]
- `gix_zlib::stream::inflate::Measure` uses an 8 KiB output scratch buffer by default and leaves the next zlib stream unread. `Decompress` can instead accept partial input/output and retain state across JS calls. These support bounded scanning when Litegit supplies limits and incremental hashes. [Measure][zlib-measure], [decoder][zlib-decoder]
- `index::write_data_iter_to_stream` builds an O(object-count) delta tree and sorts index metadata. `alloc_limit_bytes` constrains individual allocations, not total live memory. Resolution requires synchronous borrowed slices of random-access pack data, incompatible with direct async S3 misses. More immediately, it unconditionally calls `std::time::Instant::now()` and **traps on bare wasm**, even with `Discard` progress and one thread. [Index writer][pack-index]
- `data::output::bytes::FromEntriesIter` works with `Write` and a known count, but retains O(object-count) output offsets and each entry's compressed `Vec`. `data::input::EntriesToBytesIter` instead needs `Read+Write+Seek`, rewrites the count, then rereads to hash: unsuitable for an HTTP stream. [Output writer][pack-output], [seek writer][pack-seek]
- Delta application helpers are `pub(crate)`, not standalone public APIs. Memory-backed `File` decoding works but assumes the pack's bytes are addressable as a slice. A bounded async range-read resolver needs a custom coordinator or a small upstream API extraction. [Delta][pack-delta], [memory backing][pack-init]

**Executed compile/runtime evidence**

Reproducible projects: `/tmp/litegit-research/probe-published` (exact published versions above) and `/tmp/litegit-research/probe` (gitoxide main path dependencies). Both retain `Cargo.toml`, lockfile, source and synthetic pack fixture. Toolchain: rustc `1.98.1 (48a229cea 2026-09-01)`, Cargo `1.98.1`, Node `v26.13.0`, Git `2.55.0`, macOS arm64. Installed only the target standard library into `/tmp/litegit-research/sysroot`; existing toolchains were not changed.

```sh
CARGO_HOME=/tmp/litegit-research/cargo-home \
CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS='--sysroot=/tmp/litegit-research/sysroot' \
cargo build --locked --manifest-path /tmp/litegit-research/probe-published/Cargo.toml \
  --lib --release --target wasm32-unknown-unknown
node /tmp/litegit-research/run-probe.cjs /tmp/litegit-research/published-default.wasm
```

| Check | Exact observed result |
| --- | --- |
| Published default build | Exit 0; wasm **572,467 bytes**, imports `[]`; all smoke assertions passed (`smoke: 1023`). |
| Core runtime | Parsed a three-entry pack containing full/OFS/REF objects; verified payloads and pack SHA-1; decoded through 3-byte `BufRead` windows; rejected a corrupt trailer and an allocation-cap violation. Incremental zlib decode worked with 1-byte input / 2-byte output buffers and exact consumed-byte counts. Hash/object/pkt-line/CRC APIs worked. |
| Generated pack | 47 bytes; stock `git index-pack` accepted it, pack hash `de0412401f4a9e5f05411f44eaf9c86d46096746`; `git verify-pack` reported `ok`, blob `ce013625030ba8dba906f756967f9e9ca394464a`. |
| Complete index API | Bare wasm trapped with `RuntimeError: unreachable`; stack identifies `std::time::Instant::now` inside `write_data_iter_to_stream`. Same fixture/API on native main succeeded: `index: 3`. |
| Published optional sirocco | Exit 0; **640,648 bytes**, imports `[]`; same smoke success and same index clock trap. Main default/sirocco also passed the smoke checks, with the same index limitation. |
| Protocol build | Exit 101: E0433 `std::os::unix` unavailable; E0425 `libc::geteuid` unavailable; E0599 `Metadata::uid` unavailable. Published `sha1` and main `sha1` / `sha1,async-client` configurations fail in `gix-sec`. |

Logs: `published-build.log`, `published-runtime.log`, `published-sirocco-{build,runtime}.log`, `published-protocol-build.log`, `protocol-client-build.log`, `native.log` under `/tmp/litegit-research`. Runtime used plain Node `WebAssembly.Instance(module, {})`, without WASI, JS shims, threads or filesystem imports. Linear memory after smoke was 1,310,720 bytes; this is **not peak memory** or evidence that corpus workloads fit 128 MiB. No deployed-Worker CPU, S3, concurrency or Wasm-boundary benchmark was performed.

**Implementation decision and concrete risks**

| Component | Decision | What Litegit must own |
| --- | --- | --- |
| Rust pack indexer | **Reuse primitives; build coordinator.** Use gix-pack headers, gix-object codecs, gix-hash and gix-zlib's resumable decoder. Borrow Rachel's two-pass metadata/LRU/reread approach, but scan while uploading rather than requiring a complete reread before indexing. Avoid a wholesale fork. | A chunk-resumable API, incremental CRC/object/pack hashing, compact capped metadata, bounded base/result buffers, async range-read requests, forward REF dependency handling, connectivity validation and standard `.idx` emission. Request public checked delta helpers upstream; if unavailable, vendor only the checked delta module/tests with license notices and a pinned upstream origin. A clock-only patch to the existing index writer is insufficient. |
| Pack generation | **Small streaming writer using reused encoding/hash/zlib primitives.** Initially emit full objects; then preserve compressed entries where safe. Borrow dgit's OFS-to-REF conversion and Rachel's base selection/cycle checks. Serve precomputed clone bytes directly. | Know output count before header emission; include every required base for thick packs; do not copy OFS headers unchanged when entries move. Range-read coalescing, backpressure, aggregate budgets, deterministic handling of duplicate OIDs and retained reader generations. Avoid expensive delta search/recompression in the POC. |
| TypeScript protocol | **Build a narrow layer; selectively adapt tested MIT helpers.** dgit is the clearer v0/v2 framing/negotiation reference; Rachel better matches Worker/DO separation. Use Git's specs as authority. | Auth, capability matrix, streamed pkt-lines/sidebands, request limits, ref CAS/idempotency, atomic registration, S3 signing/multipart and error propagation. Do not import either forge's ownership/UI/cache model or use gix-protocol as a server. |

- Preserve the plan's **`no-thin` receive-pack advertisement** and reject missing/external delta bases during the POC. Omitting fetch's `thin-pack` capability does not disable thin pushes: receive-pack accepts them by default unless it advertises `no-thin`. Both prior-art indexers support external bases and therefore cannot be copied unchanged for Litegit's self-contained-pack contract. [Git capability specification][git-caps]
- Budget the **sum** of Wasm linear memory, JS buffers, multipart parts, caches and concurrent work in one isolate. Cap compressed bytes, expanded bytes, object count, single-object/result size, delta depth/work and reread/subrequest count before allocations. O(object-count) metadata must be explicitly capped or spilled; an LRU alone cannot bound it. This is the primary unresolved Stage 0 risk.
- Pin versions and retain adversarial corpus tests. Gitoxide has published pack count-allocation, OFS-distance and pack-v3 panic advisories; evaluated source contains corresponding safeguards, but dependency reuse does not replace malformed-input testing. [Allocation advisory][gix-advisory], [OFS advisory][gix-ofs-advisory], [v3 advisory][gix-v3-advisory]
- Stage 0a must still prove `forkabl`, Limitless and `git/git` in a real Worker, including deep/forward deltas, incompressible objects, allocation bombs, cancellation, aggregate peak memory, CPU, boundary overhead and S3 multipart/range-read cost. The result here is **go for a custom-core spike**, not approval of an unmodified upstream indexer or the full 128 MiB design.

[goc]: https://github.com/zllovesuki/git-on-cloudflare/tree/007a96eae94c8f562d223f81eb7548c8f7c38673
[rachel]: https://git.limic.dev/rachel/git-on-cloudflare/commit/55e216d3b60bbe21f7da8391c76ce0c0e6efff32
[goc-license]: https://github.com/zllovesuki/git-on-cloudflare/blob/007a96eae94c8f562d223f81eb7548c8f7c38673/LICENSE
[goc-receive]: https://github.com/zllovesuki/git-on-cloudflare/blob/007a96eae94c8f562d223f81eb7548c8f7c38673/src/worker/git/receive/pipeline.ts
[goc-storage]: https://github.com/zllovesuki/git-on-cloudflare/blob/007a96eae94c8f562d223f81eb7548c8f7c38673/docs/storage.md
[goc-scan]: https://github.com/zllovesuki/git-on-cloudflare/blob/007a96eae94c8f562d223f81eb7548c8f7c38673/src/worker/git/pack/indexer/scan.ts
[goc-inflate]: https://github.com/zllovesuki/git-on-cloudflare/blob/007a96eae94c8f562d223f81eb7548c8f7c38673/src/worker/git/pack/indexer/inflateCursor.ts
[goc-resolve]: https://github.com/zllovesuki/git-on-cloudflare/blob/007a96eae94c8f562d223f81eb7548c8f7c38673/src/worker/git/pack/indexer/resolve/index.ts
[goc-delta]: https://github.com/zllovesuki/git-on-cloudflare/blob/007a96eae94c8f562d223f81eb7548c8f7c38673/src/worker/git/object-store/delta.ts
[goc-rewrite]: https://github.com/zllovesuki/git-on-cloudflare/tree/007a96eae94c8f562d223f81eb7548c8f7c38673/src/worker/git/pack/rewrite
[goc-caps]: https://github.com/zllovesuki/git-on-cloudflare/blob/007a96eae94c8f562d223f81eb7548c8f7c38673/src/worker/git/core/protocol.ts
[goc-routes]: https://github.com/zllovesuki/git-on-cloudflare/blob/007a96eae94c8f562d223f81eb7548c8f7c38673/src/worker/routes/git.ts
[goc-tests]: https://github.com/zllovesuki/git-on-cloudflare/tree/007a96eae94c8f562d223f81eb7548c8f7c38673/test
[goc-args]: https://github.com/zllovesuki/git-on-cloudflare/blob/007a96eae94c8f562d223f81eb7548c8f7c38673/src/worker/git/operations/args.ts
[goc-config]: https://github.com/zllovesuki/git-on-cloudflare/blob/007a96eae94c8f562d223f81eb7548c8f7c38673/wrangler.jsonc
[dgit]: https://github.com/littledivy/durable-git/tree/d5eba04eda584b855a1bde1f86a836b751c378c0
[dgit-license]: https://github.com/littledivy/durable-git/blob/d5eba04eda584b855a1bde1f86a836b751c378c0/LICENSE
[dgit-repo]: https://github.com/littledivy/durable-git/blob/d5eba04eda584b855a1bde1f86a836b751c378c0/src/repo.ts
[dgit-store]: https://github.com/littledivy/durable-git/blob/d5eba04eda584b855a1bde1f86a836b751c378c0/src/git/packstore.ts
[dgit-pack]: https://github.com/littledivy/durable-git/blob/d5eba04eda584b855a1bde1f86a836b751c378c0/src/git/pack.ts
[dgit-protocol]: https://github.com/littledivy/durable-git/blob/d5eba04eda584b855a1bde1f86a836b751c378c0/src/git/protocol.ts
[dgit-e2e]: https://github.com/littledivy/durable-git/blob/d5eba04eda584b855a1bde1f86a836b751c378c0/scripts/e2e.sh
[dgit-config]: https://github.com/littledivy/durable-git/blob/d5eba04eda584b855a1bde1f86a836b751c378c0/wrangler.jsonc
[gix]: https://github.com/GitoxideLabs/gitoxide/tree/bc4d8135306797b528170709b231faf3e6ebe170
[pack-manifest]: https://github.com/GitoxideLabs/gitoxide/blob/bc4d8135306797b528170709b231faf3e6ebe170/gix-pack/Cargo.toml
[pack-init]: https://github.com/GitoxideLabs/gitoxide/blob/bc4d8135306797b528170709b231faf3e6ebe170/gix-pack/src/data/file/init.rs
[object-manifest]: https://docs.rs/crate/gix-object/0.66.1/source/Cargo.toml
[hash-manifest]: https://docs.rs/crate/gix-hash/0.28.1/source/Cargo.toml
[features-manifest]: https://docs.rs/crate/gix-features/0.50.0/source/Cargo.toml
[zlib-published]: https://docs.rs/crate/gix-zlib/0.4.0/source/Cargo.toml
[zlib-main]: https://github.com/GitoxideLabs/gitoxide/blob/bc4d8135306797b528170709b231faf3e6ebe170/gix-zlib/Cargo.toml
[zlib-decoder]: https://github.com/GitoxideLabs/gitoxide/blob/bc4d8135306797b528170709b231faf3e6ebe170/gix-zlib/src/decompress.rs
[zlib-measure]: https://github.com/GitoxideLabs/gitoxide/blob/bc4d8135306797b528170709b231faf3e6ebe170/gix-zlib/src/stream/inflate.rs
[packetline-manifest]: https://docs.rs/crate/gix-packetline/0.24.1/source/Cargo.toml
[protocol-manifest]: https://github.com/GitoxideLabs/gitoxide/blob/bc4d8135306797b528170709b231faf3e6ebe170/gix-protocol/Cargo.toml
[sec-identity]: https://github.com/GitoxideLabs/gitoxide/blob/bc4d8135306797b528170709b231faf3e6ebe170/gix-sec/src/identity.rs
[pack-input]: https://github.com/GitoxideLabs/gitoxide/blob/bc4d8135306797b528170709b231faf3e6ebe170/gix-pack/src/data/input/bytes_to_entries.rs
[pack-index]: https://github.com/GitoxideLabs/gitoxide/blob/bc4d8135306797b528170709b231faf3e6ebe170/gix-pack/src/index/write/mod.rs
[pack-output]: https://github.com/GitoxideLabs/gitoxide/blob/bc4d8135306797b528170709b231faf3e6ebe170/gix-pack/src/data/output/bytes.rs
[pack-seek]: https://github.com/GitoxideLabs/gitoxide/blob/bc4d8135306797b528170709b231faf3e6ebe170/gix-pack/src/data/input/entries_to_bytes.rs
[pack-delta]: https://github.com/GitoxideLabs/gitoxide/blob/bc4d8135306797b528170709b231faf3e6ebe170/gix-pack/src/data/delta.rs
[git-caps]: https://git-scm.com/docs/gitprotocol-capabilities#_thin_pack
[gix-advisory]: https://github.com/GitoxideLabs/gitoxide/security/advisories/GHSA-x862-c2wj-4mwr
[gix-ofs-advisory]: https://github.com/GitoxideLabs/gitoxide/security/advisories/GHSA-mpf5-465h-mr53
[gix-v3-advisory]: https://github.com/GitoxideLabs/gitoxide/security/advisories/GHSA-633h-mqjc-8rwg
