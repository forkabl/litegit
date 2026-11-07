# Stage 4: compaction and stored clone packs

## Policy and execution

- More than eight live packs after a push schedules a Durable Object alarm.
  Sort by compressed size and merge the smallest adjacent pair whose larger
  member is less than twice the smaller. Continue until every adjacent pair
  satisfies the factor-two progression. A two-second alarm delay batches pushes.
  Later pushes preserve the earliest pending deadline, so continuous traffic
  cannot postpone compaction indefinitely.
- `POST /api/v1/repos/{id}/admin/compact` requires the admin bearer token.
  An empty body or `{ "mode": "all" }` consolidates all live packs;
  `{ "mode": "geometric" }` runs the normal policy. Returns 202 with a job.
  `GET` on the same endpoint, optionally `?job=<id>`, returns job, live packs,
  retired count and `cloneReady`. Terminal states include applied, abandoned,
  failed and noop. Repeated requests reuse an active job.
- The alarm calls the Worker's `COMPACTION_WORKER` HTTP service binding on an
  admin-authenticated internal route. Heavy Rust and S3 work runs in that Worker,
  not in the repository DO. The route keeps the response open until completion
  and also registers the promise with `waitUntil`; it does not depend on the
  30-second post-response grace period. The DO awaits I/O without blocking
  concurrency, so pushes can interleave while it waits.
- The host supplies source indexes and uses the shared `PackReadHost` for
  coalesced reads up to 4 MiB with an 8 MiB raw cache. It drains merger chunks
  with backpressure into the shared parallel multipart uploader, then writes the
  output index. Merge reads use at most two connections beside at most four
  multipart parts. Reachability traversal runs after upload and permits six reads.
- The operations-table migration remains version 4. Compaction is migration 5
  in the integrated server. Both Git pushes and API commits invalidate clone
  eligibility inside their shared atomic transaction and schedule after commit;
  idempotent API replays do neither.

## Atomicity and retention

- A job snapshots source packs and refs/version. Claims have a random fencing
  token and a 20-minute lease. A duplicate claim/commit is idempotent; an expired
  claim can be superseded. Dispatch retries are bounded.
- One synchronous SQLite transaction checks that every source is still live,
  validates the output rows against registered objects, registers the new pack,
  relocates canonical source object rows, and retires the sources. Canonical
  rows in concurrent push packs remain intact. A missing/retired source abandons
  the swap. No refs move during compaction.
- Source files remain in S3, including after retirement, so existing readers
  retain valid offsets. Known abandoned/failed output is cleaned up. An uncertain
  commit outcome retains output to avoid deleting a possibly registered pack.
  Garbage collection and orphan recovery remain future work.
- The Worker caps a job at 64 sources, 100,000 unique output objects and output
  below 2 GiB; source-size sum is checked before scheduling. The core separately
  bounds metadata/output and rejects merged delta depth over 128. Repeated merges
  may require an eventual recompressing repack. A limit failure keeps all original
  packs registered and leaves the job failed for inspection.

## Stored clone eligibility

- When all packs are consolidated, a count-only graph traversal from captured
  tips confirms that every output object is reachable. Blob payloads are neither
  read nor inflated. Only a successful attestation with unchanged ref version
  and matching registered/output object counts creates the clone marker.
- A full fetch with no haves, all advertised root tips and no unrelated wants
  streams the immutable pack directly from S3, using the existing side-band
  framing. `X-Litegit-Pack-Source: clone` identifies it; other requests report
  `generator`. Push/ref changes invalidate the marker atomically. Partial wants,
  incremental fetches and packs with unreachable objects use the generator.
- This stricter eligibility prevents a force-push or ref deletion from exposing
  unadvertised history through the fast path. Compaction copies objects without
  pruning them; it does not rewrite retention policy.

## Validation and remote run

- `mise run e2e:compact` verifies native/Wasm merging, Git-identical indexes,
  CRC/index/host errors, and depth growth across repeated merges.
- `mise run e2e:stage4 -- --target local` covers automatic geometry, admin auth,
  consolidation, clone path/refs/fsck, incremental fetch, deterministic push during
  the swap, unreachable-history fallback and the large measurement.
- The same task accepts `--target remote` using the existing remote secrets.
  The deterministic barrier is dev-only and is explicitly skipped in production.
  All ordinary paths and the large measurement work remotely.
- Large measurement input is the existing 92.69 MiB Git
  `v2.35.0..v2.52.0` corpus. It partitions the explicit object list in original
  pack-offset order into four self-contained pushes, each below 95 MiB. Small
  chained empty-tree commits anchor these pushes. The revision-range corpus is
  not a complete Git graph, so its original objects are unadvertised and this
  measurement tests compaction, not clone eligibility. The small complete
  repository above tests direct clone streaming.
- Slice packing uses window 32, depth 50, one thread and default Git compression.
  Reported input bytes are the actual slice total, not the original corpus size.
  Forcing fresh depth-two deltas on the offset-partitioned lists exceeded the
  ingress indexer's bounded 8 MiB live-base frontier, so that recipe is not used.
- The harness downloads merged pack/index through direct S3, requires index
  byte equality with `git index-pack`, runs `git verify-pack`, checks source file
  retention and writes `core/target/stage4-local.json` or `stage4-remote.json`.
  Metrics separate merge wall time, DO swap time and their combined wall time;
  RPC transit is only included in end-to-end time. None is Worker CPU.
- Deploy regenerated Wasm with the Worker. The self-service name currently
  matches `litegit-dev` in `wrangler.jsonc`; keep the binding matched if renaming
  the deployment. The existing `limits.cpu_ms=300000` remains. Validate service
  binding dispatch, large-job CPU/wall/memory, and push concurrency remotely.

The final integration includes the Stage 2 commit/file/ref APIs. The standalone
Stage 4 results below predate that integration and retain its original API gap.

## Standalone Stage 4 results (2026-11-08)

| Validation | Result |
| --- | --- |
| `mise run check` | Pass: formatting, Clippy, existing Rust tests, Worker types, OpenAPI and SDK drift/build |
| `mise run e2e:core` | 108 passed |
| Native/Wasm reader E2E | 48 passed |
| `mise run e2e:compact` | 6 passed |
| `mise run e2e -- --target local` | 65 passed, 1 failed, 0 skipped |
| Stage 4 within the full run | 7 passed, including sustained pushes and the deterministic concurrent swap |

The full-run failure is `API: commit to empty repo, git clone matches`:
HTTP 403 from the existing missing Stage 2 commit endpoint. Git, Stage 3,
pack ingestion and Stage 4 checks all pass. No new unit tests were added.
The reader harness now uses the versioned corpus cache and subtracts full
have-object closures instead of relying on revision-pruned tree enumeration.

| Objects | Packs | Slice input MiB | Output MiB | Merge ms | DO swap ms | Combined wall ms | S3 calls | S3 read MiB | Wasm MiB | End-to-end ms |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 90,202 | 4 to 1 | 70.44 | 70.44 | 1,009 | 777 | 1,862 | 46 | 74.29 | 24.0 | 4,425 |

The original corpus is 92.69 MiB; slice repacking produces 70.44 MiB while
preserving its 90,197 objects, plus four anchor commits and one empty tree.
The 46 S3 calls include four reachability-attestation reads. Metadata budget
accounting is 9.64 MiB. Index equality, `verify-pack`, retained source files,
and <=64 MiB Wasm memory assertions pass. Timing is local wall time, not CPU.
Logs and raw measurements are under ignored `core/target/stage4-*` files.

## Final integration results (2026-11-08)

Merged Stage 4 into `poc-final` from `c4be002`. The shared Rust driver and
object reader remain intact; the generator adds count-only mode while retaining
the newer blob-skip optimization. The commit builder and merger are both exported.
The existing parallel uploader, ingest read-ahead, and phase timings are retained.
Compaction uses the shared read host with two concurrent reads up to 4 MiB;
the uploader can keep four parts in flight. The self service binding targets
`litegit-dev`.

The journey now polls the asynchronous compaction job, requires clone eligibility,
then asserts `X-Litegit-Pack-Source: clone` from Git's HTTP trace. API idempotency
and compaction coexist through the common push transaction and separate migrations.

| Command | Local result |
| --- | --- |
| `mise run check` | Pass |
| `mise run e2e -- --target local` | 73 passed |
| `mise run e2e:git -- --target local` | 14 passed |
| `mise run e2e:api -- --target local` | 12 passed |
| `mise run e2e:stage3 -- --target local` | 13 passed |
| `mise run e2e:stage4 -- --target local` | 8 passed |
| `mise run e2e:journey -- --target local` | 9 passed |

Every run has zero failures and zero skips. The focused Stage 4 corpus measurement
still produces the Git-identical index: 90,202 objects, four packs to one,
70.44 MiB of slice input/output, 49 S3 calls, 74.29 MiB read, 28.13 MiB Wasm,
693 ms merge, 738 ms DO swap, 1,505 ms combined wall, and 4,026 ms end-to-end.
No remote run or deployment was performed. Validation logs are
`/tmp/litegit-poc-final-*.log`; the journey transcript is under
`worker/.wrangler/journeys/ffbf5787-81a5-4361-902a-c14a0f9eebcc.json`.
