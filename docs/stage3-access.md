# Stage 3: access and recovery

Routes follow [the contract](contract-stage3.md). The agent API is implemented
alongside Git ([Stage 2](stage2-server.md)); compaction is described in
[Stage 4](stage4-compaction.md).

## Repository tokens

`RepositoryAuth` is a separate SQLite Durable Object for each Repository object
ID. That stable ID pairs the objects even if PITR removes the repository name
row. Repository PITR never restores the auth database.

Tokens have a public 64-bit ID and a 256-bit random secret. Only SHA-256 hashes
are stored; comparisons use fixed-size digests and `timingSafeEqual`. Creation
returns the secret once. Lists contain descriptions, never secrets or hashes.
Read tokens allow Git fetch/clone and API reads. Write tokens also allow pushes
and API commits within their literal `ref_prefixes`. Every ref update, including
deletions, is checked inside the shared atomic push transaction.

Migration is lazy, with no deployment reset: Repository construction copies its
legacy token rows to the paired auth object, then deletes those rows locally.
The auth object imports exactly once in a SQLite transaction, including an empty
legacy table. Lost import responses are safe to retry. Its import marker is
outside PITR, so legacy rows restored later cannot undo revocations. Existing
valid tokens keep their IDs, hashes, access, prefixes, and expiry.

Revocation rejects subsequent requests. A request already authorized may finish
unless a restore fences it; restores also reject old write generations after
the fence has cleared. Tokens created after a restore point remain valid, and
revoked or expired tokens remain invalid: authorization is not rewound.

## Fenced, resumable restore

`POST /api/v1/repos/{id}/admin/restore` requires the admin token, an
`Idempotency-Key`, and `{ "at": "<RFC 3339>" }`. A new target must be within the
last 30 days. Repeating the same key and timestamp resumes the operation or
returns its completed result; changing the timestamp for that key returns 422.

1. The auth object records the operation, increments the generation, and closes
   authenticated access. Missing, malformed, wrong, revoked, and expired
   credentials still get 401 without revealing the fence. Malformed credentials
   return before either DO is touched. Admin recovery controls remain available.
2. Fence the Repository session, then read the requested bookmark and a current
   recovery bookmark. This preparation performs no scheduling. If it fails,
   release the unchanged session and return an error: 501 `restore_unavailable`
   for unavailable history or local PITR, otherwise 502 `restore_failed`.
3. Persist the target and recovery bookmarks in the auth object. Record
   scheduling as `unknown` before calling `onNextSessionRestoreBookmark`. An RPC
   failure here stays fenced because a bookmark may have been armed. A successful
   response records `yes`, then requests a restart.
4. Require a different in-memory Repository session ID. Construction reads the
   auth fence under `blockConcurrencyWhile`. Verify the restored repository,
   ref targets, branch types, and tag peeling before clearing the session and
   auth fences. Old write generations remain rejected.

Success returns 200 `status: complete`. A scheduling/restart/verification failure
returns 202 `status: pending`, with a stable error and scheduling knowledge.
Retry the same key and timestamp to resume. An unscheduled failure returns
`status: failed` with no fence; retrying that key starts another attempt, and a
new key is also allowed. GET the endpoint with
`?operation=<Idempotency-Key>` to inspect any outcome (200 terminal, 202 pending).

DELETE the same URL with `?operation=<Idempotency-Key>` to abort a pending
operation. It keeps the fence, schedules the captured pre-restore bookmark,
restarts, and verifies a new session before returning 200 `status: aborted`.
Thus a target before repository creation or a failed verification can be undone.
Repeat DELETE if the abort is pending or its response was lost. Repeated completed
aborts replay their result; POST of an aborted key returns 409 `restore_aborted`.
Use a new key for another restore. Aborting an already failed/complete operation
returns 409 `restore_not_pending` because it is already unfenced.

Legacy operations without explicit scheduling knowledge are treated as unknown,
never as unscheduled merely because a receipt is missing. If they have no saved
recovery bookmark, abort explicitly preserves the current bookmark and still
restarts and verifies it. A known absent repository is permitted only in that
fallback; it then serves 404 instead of remaining fenced. An actual PITR service
failure during recovery stays pending until that service is available.

Real PITR is remote-only. A normal local restore now fails and releases its fence
immediately. Remote PITR history may take 30 to 60 seconds to become available;
this is also a retryable, unfenced failure before scheduling. Neither restore
nor abort changes tokens or revocations. Reads already sent cannot be recalled.

## Rebuild

The admin rebuild endpoint re-indexes every live pack, checks its idx byte for
byte, then replaces the object table in one SQLite transaction. It checks that
the live pack set has not changed and verifies current ref targets. Failure
rolls back the replacement; refs never move. A restore generation change rejects
an in-flight rebuild. Public errors are `rebuild_conflict`,
`rebuild_verification_failed`, or `rebuild_storage_failed`.

## JSON and API boundaries

Every JSON input is scanned before `JSON.parse`: depth at most 8, at most 16,384
nodes, no duplicate keys or unknown top-level fields, and bounded strings. API
commits allow at most 1,024 changes, a 1 MiB message, and 8 MiB of decoded file
content in total. The wire limit is 12 MiB, and insignificant whitespace is
limited to 64 KiB before decoding the whole body. Whitespace inside strings is
content, not padding. Repository creation allows 4 KiB and other control inputs
16 KiB. Limits return a typed JSON 413. Mutable API
responses, existing file/token operations, and errors use `Cache-Control: no-store`.
The [extended read API](contract-read-api.md) permits private immutable caching
for commit-ID-only reads, except history pages using or returning expiring hosted
cursors. Authentication still precedes every server-side read.

The commit preflight reads an operation and its branch head together without an
await inside the DO. Replay or key reuse takes priority over a head conflict;
the final transaction still performs atomic deduplication and ref updates.

## Development hooks and E2E

Hooks require admin authentication and exact `ENVIRONMENT=dev`. The pinned
Wrangler configuration is `production`. The DO hook methods independently check
the environment, including fault consumption. Diagnostic KV keys cannot name
internal `fault:` entries.

Existing wipe, digest, lost-response, and compaction hooks remain. Additional
hooks provide API/push barriers and a one-shot `restore_restart_failure` before
the abort RPC executes. A local-only E2E fixture uses
`POST /_diag/repos/{id}/security/checkpoint` to save a small metadata checkpoint
outside Repository. A simulated scheduling RPC writes an explicit local marker;
only an armed marker is applied by a new session under its constructor gate.
Recovery images are captured before scheduling and stored outside Repository.
Fixtures can model an absent repository or an invalid ref, and a one-shot
`restore_schedule_failure` loses the response after arming the marker. This simulates PITR and
includes historical token rows to verify that migration cannot revive them;
it is not a substitute for the remote PITR acceptance check.

`Security:` checks cover hostile JSON, duplicate commit races, pending restores,
old API/Git grants, a body completed after recovery, token revocation, and fences
surviving a Worker restart, safe preparation failures, verified aborts, invalid
credential privacy/storage isolation, and bounded concurrent JSON requests. `Stage3:` still exercises real PITR remotely. No unit
tests are used.
