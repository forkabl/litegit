# Read API Worker boundary

The [contract](contract-read-api.md) is implemented in `worker/src/read-api/`.
Repository read/write tokens and admin credentials use the existing auth path;
another repository's token is rejected before object access. Missing revision
parameters never default to HEAD. Short refs follow Git's disambiguation order
(tags before heads), and annotated tags peel to commits. Explicit HEAD resolves
the repository's HEAD symref. Arbitrary revision expressions are not accepted.

Commit metadata and tree listings use the existing ObjectReader protocol. Tree
walks preserve stored Git order, include directories in recursive results, and
stop at 10,000 entries. Blob sizes are gathered in batches without retaining all
file contents. Submodule objects are never fetched, and symlinks are not followed.
Tree paths must be UTF-8; commit messages use replacement decoding.

## Rust boundary

The adapter uses this wasm-bindgen export from `core/src/history/`:

```ts
new ReadSession(queryJson: string, limitsJson?: string, cursor?: Uint8Array);
next_event(): string;
provide_lookup(rowsJson: string): void;
provide_ranges(bytes: Uint8Array): void;
take_cursor(): Uint8Array;
free(): void;
inspect_history_cursor(bytes: Uint8Array): string;
```

Events are lookup/ranges requests, or
`{kind: "done", result, summary, work, cursor_size}`. The host supplies DO
locations and coalesced S3 ranges through the existing PackReadHost. It checks
reply lengths, frees each session, and aborts/drains storage work before returning.
File comparisons hint up to 128 upcoming changes (256 blob IDs) so location
lookups and range reads are batched without changing Git output order.
Dependent history reads also cache at most 4,096 object locations per request.
A small lookup can return up to 256 neighboring locations using the existing
DO pack-offset index, in the same synchronous read. The cache holds locations
only and adds no persistent state. Retired packs retain the existing reader
grace period. Other Git and maintenance hosts keep their previous lookup path.
The native/Wasm E2E suite checks the lookup count on 3,000 distinct blobs.
No request data or I/O handles are kept in module globals.

The Worker sends resolved object IDs in these queries:

- `{op: "history", oid, repo, rev, path?, limit}` plus separate cursor bytes.
- `{op: "compare", base, head, path?, patch}`.
- `{op: "merge_base", a, b}`.

The Rust and Worker implementations are integrated. Missing exports fail the
Worker build instead of producing a runtime 501.

## Caching and cursors

Successful OID-only requests return
`Cache-Control: private, max-age=31536000, immutable` and `Vary: Authorization`.
Named refs and errors use no-store. History pages that use or return a hosted
cursor also use no-store: a one-hour token cannot live in a year-long cached page.
The outer API handler supplies no-store only when a handler has not set a policy.

Core state up to 1,536 bytes is base64url encoded and authenticated with a
domain-prefixed HMAC using the admin secret. Rotating that secret invalidates
inline cursors. Larger state receives a random token in Repository SQLite.
Both forms bind repo ID, the original rev string, path, and resolved commit;
the core binding is inspected again before resumption. A moved/deleted branch,
tampered token or mismatched binding returns `400 invalid_cursor`.

SQL migration 9 adds `read_cursors` and chunked BLOB storage. Accepted hosted
states expire after one hour. The existing Repository alarm prunes expired
states and preserves the earliest compaction/mirror/cursor deadline. Reads also
prune expired records. Cache writes do not move refs, stamp versions, or schedule
snapshots. JSON dev restore images discard this derived binary cache; real PITR
restores SQLite and normal expiry/binding checks apply.

## Bounds and errors

| Bound | Value |
| --- | ---: |
| Response JSON, checked before stringify | 8 MiB |
| Retained tree traversal bytes | 16 MiB |
| Fallback object-reader tracked memory | 32 MiB |
| Analytical core tracked memory / metadata | 56 MiB / 16 MiB |
| Sampled Wasm linear-memory ceiling | 64 MiB |
| Host range cache / concurrency | 4 MiB / 2 |
| Host location cache | 4,096 rows per request |
| Storage and lookup request budget, including retries | 8,000 plus a bounded in-flight retry batch |
| Read deadline | 60 seconds |
| Cursor state | 2 MiB |
| Hosted cursor capacity per repository | 128 states / 64 MiB, no eviction before expiry |

Stored-pack offsets allow up to 2 GiB minus one, independently of the ingress
body limit. Reader object-count allocation is bounded by the repository's live
object count. The core enforces the contract's graph/diff limits; the HTTP layer
also enforces file, changed-line and patch-byte caps before serialization.
Size/work failures return 422 `too_large` with a stable `limit` name. Storage or
corrupt-object failures return a generic 502, never raw object/backend messages.

Analytical reads take exclusive admission in the public Worker against each
other and existing ingest, commit-building, object-reading and pack-generation
requests. Busy admission returns 503 `core_busy` with Retry-After 1. Leases last
through response EOF/cancellation. Metadata/auth/health routes stay available.
Existing write-to-write concurrency is unchanged; this is not a stage 5 load or
fragmentation proof. Private background jobs retain their separate admission.

## SDK

New methods use the HTTP query names directly:

```ts
await client.getCommit(repoId, oid);
await client.log(repoId, { rev: "main", path: "src", limit: 30, cursor });
await client.tree(repoId, { rev: oid, path: "src", recursive: true });
await client.compare(repoId, { base: "main", head: "feature", patch: true });
await client.mergeBase(repoId, { a: "main", b: "feature" });
for await (const commit of client.logIterator(repoId, { rev: "main" })) {
  // Consume each commit. logPages() yields complete pages instead.
}
```

`commit(repoId, input)` still writes. Iterators follow empty work-limited pages,
preserve the original rev/path binding, and reject a non-advancing cursor. A
branch move is surfaced rather than silently mixing histories. New read calls
use a 90-second per-attempt timeout and at most three attempts for transport
failure or busy admission. Other HTTP errors, including invalid_cursor, are not
retried. Existing write behavior is unchanged.

The reference behavior comes from Git's [revision syntax](https://git-scm.com/docs/gitrevisions),
[tree listing](https://git-scm.com/docs/git-ls-tree),
[history simplification](https://git-scm.com/docs/git-log), and
[diff format](https://git-scm.com/docs/git-diff) specifications.

## Validation

- `mise run check`: formatting, lint, types, existing Rust checks and SDK drift.
- `mise run e2e:read-api -- --target local|remote`: real-Git metadata, history,
  trees, diffs, renames, patches, merge bases, auth, cache and cursor checks.
- `mise run e2e:history`: native and Wasm comparisons against Git, including
  hostile hosts, pagination, limits and the large normalized Git corpus. Wasm
  linear memory is asserted below 64 MiB.
- `LITEGIT_READ_MEMORY_CORPUS=core/target/e2e-history/git-large.git mise run e2e:read-memory -- --target local|remote`:
  imports that self-contained history through bounded receive-pack requests,
  then measures history pages, hosted cursors, path filtering and a 205-file
  tree comparison inside the actual Worker. A full-graph comparison verifies
  bounded rejection rather than relaxing storage or time limits. Results go to `worker/.wrangler/read-memory/`.
  The full E2E suite also runs this measurement when that variable is set.

For authenticated admins with `ENVIRONMENT=dev` only, successful read responses
include `X-Litegit-Read-Tracked-Bytes`, `X-Litegit-Read-Wasm-Bytes`, and
`X-Litegit-Read-Lookup-Rpcs` (actual location RPCs, including read-ahead). They report
the maximum tracked core allocation across object and analytical sessions and
Wasm linear-memory capacity sampled during the request. Failed reads expose
only Wasm capacity because they have no completed tracked-allocation summary.
Wasm does not shrink,
so the latter includes prior operations in the same isolate. Neither metric is
total JavaScript heap or process RSS. The large Worker measurement requires at
least 4 MiB of Wasm headroom below 64 MiB. Production and repository-token
responses omit these diagnostic headers.

CLI read commands are deferred: its current configuration assumes an admin
credential, so a read-token interface deserves a separate change.

## Integration measurements (2026-11-10)

Integrated `read-core` at `14fcac2`, `read-api` at `df4034d`, and `read-e2e` at
`a40cdc7` in that order. The contract was the only merge conflict. The final
contract includes hosted-cursor cache policy and the shared Git/JSON semantics.

The first remote run exposed serial location lookups: the 3,000-file diff made
3,001 lookup requests. Batching reduces that to 25 (native and Wasm checked).
The remote compare-limit group now passes in 7.30 seconds. The filtered large
history also exceeded the deadline before bounded location read-ahead; it now
passes without increasing the 60-second deadline or memory/storage limits.

The Worker probe uses the normalized Git corpus with 13,306 commits and 90,196
original reachable objects. It also creates a direct child of the tip using the
tree from 100 first-parent commits earlier, producing a 205-file comparison.
It also compares the two real commits, combining the ancestry walk and diff.
Both histories and comparison metadata are checked against real Git.

| Remote request | Location RPCs | Time | Peak tracked core | Peak Wasm |
| --- | ---: | ---: | ---: | ---: |
| history, 100 commits | 5 | 0.993 s | 16.66 MiB | 29.00 MiB |
| history, hosted cursor | 7 | 1.038 s | 16.8 MiB | 51.50 MiB |
| history, path README.md | 118 | 22.490 s | 36.5 MiB | 51.50 MiB |
| history, path Documentation | 32 | 6.818 s | 34.88 MiB | 51.50 MiB |
| history, path missing | 120 | 14.625 s | 36.51 MiB | 51.50 MiB |
| compare, parent | 14 | 3.623 s | 29.34 MiB | 51.50 MiB |
| compare, large tree change | 48 | 13.787 s | 48.35 MiB | 51.50 MiB |
| compare, real ancestor | 152 | 17.868 s | 52.63 MiB | 51.50 MiB |
| compare, full graph (bounded rejection) | Not reported | 20.703 s | Not reported on failure | 53.63 MiB |

The remote Worker probe peaks at 53.63 MiB Wasm, leaving more than 10 MiB below
64 MiB, including the bounded 422 `max_work` response. Successful requests peak
at 52.63 MiB tracked core memory. The local Worker probe peaks at 53.06 MiB
Wasm; native/Wasm history checks peak at 55.38 MiB. All pass the 64 MiB
assertion; Worker measurements also require at least 4 MiB of margin. Wasm
capacity includes earlier work in the serving isolate, explaining warm-isolate
measurements for small pages. These are core tracking and Wasm capacity, not
total JavaScript heap/RSS. Raw measurement transcripts are gitignored under
`worker/.wrangler/read-memory/` and `core/target/e2e-history/results.json`.

The full remote run also exposed a pre-existing CLI race: recovery can schedule
an automatic snapshot before a following maintenance request. `--wait` now
waits for a confirmed competing job before scheduling its own, sharing one
timeout across both phases. Unknown repositories still fail immediately and
commands without `--wait` keep their existing behavior. Concurrent real CLI
processes exercise this case in the E2E suite. No Worker change was needed.

### Final verification

| Command | Result |
| --- | --- |
| `mise run check` | Passed |
| `mise run e2e -- --target local` | 141 passed, 0 failed, 2 skipped |
| `mise run e2e:read-api -- --target local` | 12 passed, 0 failed |
| `mise run e2e:history` | 410 native/Wasm checks passed |
| `mise run e2e:journey -- --target local` | All 9 steps passed |
| `mise run e2e:read-api -- --target remote` | 12 passed, 0 failed |
| `mise run e2e -- --target remote` | 115 passed, 0 failed, 24 skipped |
| Large Worker memory probe, local and remote | Passed, including the real-ancestor comparison |

The local skips are real remote PITR and the opt-in memory probe, which ran
separately. Remote skips comprise 8 local-only security scenarios, 15 mirror
checks needing a throwaway target/local fixture, and the separately run memory
probe. All 4 remote health checks passed with the synchronized monitor secret.
The full remote suite also verified pagination/pair handling in GC, alarm retry
across restart, and real PITR after compaction without resetting retirement clocks.

Deployment used `--profile dev --environment dev` with protected temporary
secret files, removed immediately afterward. Public Worker version:
`afebfd41-8336-4855-b42c-128cb5b6079c`; private Worker version:
`4222d854-f576-4f8c-8796-bd598f599007`. Worker code is at `543a324`; the subsequent
CLI fix does not require redeploying either Worker. Production was not changed.
