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
- The alarm invokes `COMPACTION_WORKER.compact(repoId, jobId)` on a named
  `WorkerEntrypoint` in a dedicated script. There is no public internal route and
  no admin token in RPC arguments or the compactor's bindings. The public Worker
  and compactor have separate Wasm memories. The dedicated script has no HTTP
  routes, workers.dev URL or preview URL. Its fallback HTTP handler returns 404.
- The shared read host coalesces up to 2 MiB with a 4 MiB cache and at most two
  reads alongside the parallel uploader's four 5 MiB buffers. Header preflight
  selects shallow copies and admits depth before output. An OFS entry can become
  REF when its shallower base is later. This avoids repeated-merge depth growth.
- The compactor accepts one active job per isolate. A busy reply schedules a
  30-second retry without consuming failure attempts. Missing, null, mismatched
  or rejected dispatch replies schedule retries; three failed dispatches enter
  the persisted source-set backoff instead of silently leaving a queued job.
- The operations-table migration remains version 4. Compaction is migration 5
  in the integrated server. A compaction-only migration 6 adds failure backoff
  and removes legacy tip arrays from job payloads. Both Git pushes and API commits invalidate clone
  eligibility inside their shared atomic transaction and schedule after commit;
  idempotent API replays do neither.

## Atomicity and retention

- A job snapshots source packs, a distinct-tip count and the refs version.
  Ref tips are reread only for attestation and only while that version matches.
  Jobs never embed the full tip array. Claims have a random fencing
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
  Garbage collection and orphan recovery remain future work. Retired packs and
  uncertain outputs are retained indefinitely today. Future GC must retain them
  for at least the 30-day PITR horizon and account for every restore/undo bookmark;
  age alone is insufficient because restore can make retired packs live again.
- The Worker caps a job at 64 sources, 120,000 input records, 100,000 unique
  output objects and output
  below 2 GiB; source-size sum is checked before scheduling. The core separately
  bounds metadata/output and rejects depth over 128 during preflight and streaming.
  Unique-count admission happens at `seal()` before ranges or uploads. Failed
  source sets back off for 24 hours for deterministic failures (five minutes
  after exhausted temporary storage failures); automatic policy skips those pairs and can
  merge other eligible pairs. Changed source sets can be tried immediately.
  At most 128 failure fingerprints and 32 recent terminal jobs are retained
  (failed jobs referenced by those 128 entries are also kept). Expired active
  rows are reaped and fenced, including superseded jobs. Limits can reject
  otherwise valid inputs; originals remain registered for operator recovery.

## Stored clone eligibility

- When all packs are consolidated, a count-only graph traversal from captured
  tips confirms that every output object is reachable. Blob payloads are neither
  read nor inflated. Only a successful attestation with unchanged ref version
  and matching registered/output object counts creates the clone marker.
- A full fetch requesting `ofs-delta`, with no haves, all advertised root tips
  and no unrelated wants
  streams the immutable pack directly from S3, using the existing side-band
  framing. `X-Litegit-Pack-Source: clone` identifies it; other requests report
  `generator`. Push/ref changes invalidate the marker atomically. Partial wants,
  incremental fetches, clients without `ofs-delta`, and packs with unreachable
  objects use the generator. Lookup or S3 GET failures before streaming also
  fall back to the generator with a structured diagnostic log.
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
- `mise run check` generates binding types from both Worker configurations.
  Local development and E2E start both scripts under non-default names to verify
  binding derivation and RPC isolation. The compactor's dev secrets exclude admin.
- E2E additionally covers count/depth admission, backoff, null dispatch retry,
  lease expiry, bounded history, capability/failure fallbacks, cross-source OFS
  rebuild, and rebuild of the 90,202-object merged corpus. The recovery fixture
  also restores to before compaction remotely, then clones and runs fsck against
  retained sources. Locally it asserts typed 501 and an unchanged live pack set.
  Native indexes remain byte-identical to Git. Actual PITR was not run locally.

## Memory and request budget

| Allocation | Reservation / limit |
| --- | ---: |
| Merger metadata | 16 MiB (120,000 input, 100,000 unique) |
| Merger read / pending output | 2 / 4 MiB |
| Count-only reader managed memory / metadata | 32 / 16 MiB |
| Wasm linear memory guard, including prior jobs | 48 MiB |
| Multipart buffers | 20 MiB |
| Raw cache | 4 MiB |
| Network, range answers and emitted chunks | 12 MiB |
| JS idx | 3 MiB |
| Object rows | 16 MiB conservative estimate |
| RPC serialization | 8 MiB conservative estimate |
| Combined Wasm + JS reservation | at most 111 MiB |

`combinedBudgetBytes` adds observed Wasm linear memory to the 63 MiB JS
reservation. E2E asserts <=112 MiB and the 16 MiB metadata cap. This is allocation
accounting, not an exposed V8 RSS measurement; the remainder is runtime/GC
headroom within 128 MiB. One compaction per isolate prevents two jobs from adding
these peaks. Public pushes/clones use another script and cannot share this heap.
Attestation runs after upload/merger release. It may decline clone eligibility
if its tighter memory/work budget cannot traverse the closure.

The compactor requests `limits.subrequests=10000` on the paid plan and stops S3
work at 8000 calls. Attestation shares the remaining request budget; fixed RPCs
and the dev barrier (at most 50 polls) fit the remainder. Validate that the account
permits this configured limit. The CPU ceiling stays 300000 ms. Preflight adds a
second source pass; this exchanges additional S3 reads for early depth validation
and stable shallow duplicate selection.

## Deploy both Workers

The committed configs are `worker/wrangler.jsonc` and
`worker/wrangler.compaction.jsonc`. Deployments choose a profile (`dev` or
`prod`, defined in `worker/scripts/config.mjs`) that sets both Worker names, and
with them the private service binding and the compactor's external DO script
name, plus the bucket. Generated ignored configs are written from the profile;
do not deploy the raw configs independently.

1. Prepare a protected JSON file (mode 0600, outside the repository) with
   `ADMIN_TOKEN`, `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID`, and
   `S3_SECRET_ACCESS_KEY`. `S3_BUCKET` may be omitted; any value other than the
   profile's bucket fails. Do not print the values.
2. Run `mise run deploy -- --profile dev --secrets-file /absolute/path/litegit-secrets.json`.
   This builds Wasm, deploys `litegit-dev-compaction` first with only the five S3
   secrets, then deploys `litegit-dev` with the private RPC binding and all six.
   The filtered per-Worker secret files live in a private temporary directory
   that is removed afterwards. Existing DO data and namespaces are reused.
   Add `--environment dev` only for a development deployment that should expose
   the dev-only test hooks; the `prod` profile refuses it.
3. Run the remote E2E and journey commands with the existing remote environment.
   No token setup is needed on the private Worker and no public route is added.

If secrets are already configured on both dev scripts, omitting `--secrets-file`
preserves them. The `prod` profile always requires the file. For a fresh
deployment, add `--bootstrap`: the task first creates the main script/DO
namespace without the compactor binding, then deploys the compactor and finally
the fully bound main script. This is ordered deployment, not a cross-script
atomic rollout. `--plan` validates the inputs and prints the resolved names,
bindings, bucket, secret key names, and steps without deploying. Production
deployment and smoke checks are in [dogfooding](dogfood.md#production-deployment).

The private RPC and multi-config type generation follow the
[Cloudflare service-binding API](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/rpc/).
Secret files are uploaded with the documented
[`--secrets-file` workflow](https://developers.cloudflare.com/workers/configuration/secrets/#upload-secrets-alongside-code).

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

## Hardening validation (2026-11-08)

Based on `d963627`, with compaction-only changes. Authentication, token storage,
restore implementation and API idempotency preflight were left to the concurrent
security work. The append-only compaction migration is currently version 6 and
must follow any new security migration when the branches are combined.

| Review item | Change and evidence |
| --- | --- |
| P2-1 | Explicit Worker limits; unique admission at seal before ranges/upload; header/depth preflight and streamed depth checks; shallowest copies; forward REF conversion; failed-set backoff and alternate-pair selection |
| P2-2 | Separate script/isolate, one active job per isolate, tight merger/count budgets, combined-budget assertion |
| P2-3 | Private named RPC, no admin token, configuration-derived names, missing/null/mismatched reply retry, paired deployment task |
| P3 clone paths | `ofs-delta` required; lookup and GET failures fall back before streaming |
| P3 metadata/liveness | Tip count plus ref-version guard, bounded history/failure cache, expired-row reaping and fencing |
| P3 recovery/retention | Rebuild after real OFS rebase and large merge; local restore contract plus remote-capable restore/clone drill; 30-day PITR/bookmark GC requirement |
| P3 swap/subrequests | Set-based `UPDATE ... FROM`; explicit 10000 subrequest configuration and bounded dev polling |

| Validation | Result |
| --- | --- |
| `mise run check` | Pass |
| `mise run e2e:compact` | 7 passed, 0 failed |
| Focused Stage 4 run | 13 passed, 0 failed |
| `mise run e2e -- --target local` | 78 passed, 0 failed, 0 skipped |
| `mise run e2e:journey -- --target local` | 9 passed, 0 failed, 0 skipped |
| Deployment plan with renamed scripts | Correct private-then-public order; no deployment executed |

Final large-fixture result: 90,202 objects, 70.44 MiB slice input/output,
109 S3 calls, 144.73 MiB read (2.055x including indexes/attestation), 19.63 MiB
Wasm, 82.63 MiB combined reservation, 986 ms merge, 690 ms DO swap,
1,748 ms combined wall and 4,272 ms end-to-end. The original corpus is 92.69 MiB.
The generated index remains byte-identical to Git. Header preflight accounts for
the additional source pass; shallow selection prevents cumulative chain growth.

Validation logs: `/tmp/litegit-stage4-hardening-*.log`. The final journey transcript
is `worker/.wrangler/journeys/3af74e74-cb63-4536-96d3-a3a7756fe1ef.json`.
No new unit tests, push, deployment, or remote test was performed. The fixture
builder now disables detached Git maintenance after a reproduced temporary-file
write failure during repeated corpus preparation.

## Security and hardening merge (2026-11-08)

Integrated `973d1ba` into `908e93d`. Text conflicts were in `repository.ts` and
`index.ts`; configuration, bounded JSON handling, stable errors and no-store
headers retained both branches' intent. The main configuration preserves the
`RepositoryAuth` binding and v2 Wrangler migration alongside the named private
compactor binding. The compactor has only storage credentials and the external
Repository namespace, whose methods run with the main Worker's auth binding.

The pack swap refreshes the durable coordinator state and checks both the active
restore fence and captured generation inside its synchronous transaction. Claims,
attestation and phase/failure bookkeeping also respect restore generations.
The local restore image includes compaction failure metadata. A dev-only fault
hook is never invoked by production alarm dispatch. The obsolete public internal
route remains removed; authentication stays ahead of restore-state inspection.

Validation: `mise run check` passed; the full local suite passed 88/88; the journey
passed 9/9, with zero failures or skips. The suite performs real compaction with
development hooks disabled, then holds another compaction across a simulated
restore and verifies that the old claim cannot swap its packs. A fresh generation
then compacts and clones successfully. Auth/token/restore security checks remain
green. Logs are `/tmp/litegit-final-merge-*.log`; the journey transcript is
`worker/.wrangler/journeys/20b5c022-22cc-41e8-b43b-c6bda46ae53e.json`.

For the existing deployment the final command was
`mise run deploy -- --secrets-file /absolute/path/litegit-secrets.json`; it now
also takes `--profile dev`.
The task deploys the private compactor before the public Worker, applying the v2
auth migration on the latter. No deployment, push or remote run was performed.

## Remote I/O incident investigation

The dev deployment was reproduced end to end with tails on both scripts before
changing behavior. The first Stage 4 run failed on packs of 1,063 and 1,146 bytes:
the range GET returned HTTP 500, the host was still open, and Content-Range was
absent. Six direct signed reads of that same object then returned exact HTTP 206
responses in 83-221 ms. This rules out stored range clamping or a closed host for
that reproduction. The old client disabled every retry, so transient storage
responses and header timeouts immediately became fatal pack/job errors and entered
the deterministic 24-hour source-set backoff. A genuine later R2 response was
HTTP 429 `ServiceUnavailable`, with one active lease, no queued calls, and zero
application queue time. It recovered through the retry path. A six-slot deadlock
was not demonstrated as the cause of the original HTTP 500.

There was also an RPC ownership defect. The compactor forwarded a result received
from the Repository RPC through its own RPC boundary. Old-version tail events
showed successful work retained for minutes and eventually canceled (one version
had 15 canceled calls lasting 1,259-1,578 seconds). The data-only reply version's
first 15 calls all ended `ok` in 414-1,206 ms. `compact()` now returns a JSON string;
the alarm decodes and validates it rather than retaining forwarded RPC resources.
See [RPC lifetime rules](https://developers.cloudflare.com/workers/runtime-apis/rpc/lifecycle/).

- One four-lease budget covers overlapping S3 work, including source reads and
  multipart parts. A response owns its lease until EOF or cancellation. Request
  header timers start only after admission. Failure paths drain or abort old
  attempts before releasing their leases.
- GET/HEAD/DELETE and replayable PUT bodies have up to three attempts with jittered
  backoff for transient status/transport failures. Multipart initiation/completion
  POST is never automatically replayed. Actual attempts count against the S3
  request budget, including retries. Logs contain safe status/code/ray/timing and
  queue/active counters, never credentials or object contents.
- Pack read hosts and ingest read-ahead abort and drain outstanding work on close.
  Their owners await shutdown. Expected cancellation is distinct from a storage
  failure, and speculative reads cannot outlive final idx writes or responses.
- The admin/dev-only `/_diag/io/e2e/<run>/` probe uses real signed storage plus
  controlled failures. It checks GET/PUT retry, non-replayed POST, a queued fifth
  request behind four body owners, cancellation, lease release and drained close.
- The remote recovery fixture now uses the existing Stage 3 drill's measured
  75-second margins on both sides of its PITR point and polls pending completion.
  Its former 1.25-second margin produced a separate, reproduced history-not-ready
  501 on a newly created repository.

The conservative body-owning budget also works with runtimes that count only
connections waiting for headers. The service-binding call chain shares the
[platform connection limit](https://developers.cloudflare.com/workers/platform/limits/#simultaneous-open-connections).

### Remote verification (2026-11-08)

Both development scripts were deployed with `--environment dev` using a fresh
private temporary directory and mode-0600 secrets JSON. The directory and filtered
compactor secrets file were removed immediately after deployment. The final
versions stayed unchanged between the two consecutive full runs:

- Public: `8de69f91-bf3c-4ce8-b47a-31ff1db23723`.
- Compactor: `b1cadc3e-1ad3-4246-9de4-52174d904797`.

| Validation | Result |
| --- | --- |
| `mise run check` | Pass |
| Local I/O regression probe | Pass |
| Local full suite | 89 passed, 0 failed, 0 skipped |
| Local journey | 9 passed, 0 failed |
| Local and remote automatic compaction after data-only RPC change | Pass |
| Remote Stage 4 group | 14 passed, 0 failed, 0 skipped |
| Full remote run 1 | 78 passed, 0 failed, 8 local-only skips |
| Full remote run 2, consecutive on the same versions | 78 passed, 0 failed, the same 8 skips |
| Final remote journey | 9 passed, 0 failed, 0 skipped; stored-clone header confirmed |

The eight remote skips are existing local-storage inspection, local restart,
barrier, and PITR fault-image simulations. Real remote PITR ran in both full
suites. The final compactor version's tail recorded 84 calls, all `ok`, with
durations from 223 ms to 11,858 ms including the large corpus. No failed range,
host-close fatal, or header timeout recurred in the two final runs.

Evidence is under `/tmp/litegit-remote-debug.j5eWTu/`: `baseline-stage4.log`,
`baseline-full.log`, `direct-r2.log`, sanitized `tail-main.log` and
`tail-compaction.log`, `rpc-lifetimes.json`, `final-full-1.log`,
`final-full-2.log`, and `final-journey.log`. The final journey transcript is
`worker/.wrangler/journeys/64b9b2b3-f80a-4973-8554-65d683771ea2.json`.
Both tail sessions were closed after validation. The user's detailed range and
side-band diagnostics, plus the dev-deployment option, were preserved.
