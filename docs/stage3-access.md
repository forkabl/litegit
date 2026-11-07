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

1. The auth object durably records the operation, increments a restore
   generation, and closes access. Repository requests return JSON 503
   `restore_in_progress`, including token management, Git, diagnostics, rebuild,
   and compaction. Admin restore requests remain available to inspect or retry.
2. The current Repository session is fenced before preparing PITR. Ref and
   metadata writers refresh the durable fence before their synchronous
   transaction check. Requests capture a generation;
   stale requests cannot commit even after recovery has reopened the repository.
3. Prepare PITR and record the preparing session's random in-memory ID and the
   bookmarks in the auth object. Request a restart. An RPC exception alone is
   insufficient: require a different Repository session ID before proceeding.
4. Repository construction reads the auth fence under `blockConcurrencyWhile`
   before serving requests. It discards restored legacy token rows and abandons
   restored/in-flight compaction jobs. Verify repository existence, current ref
   targets, branch types, and tag peeling in the fenced session.
5. Clear the verified Repository session's fence, then atomically complete the
   auth operation and clear its fence. Old generations remain invalid.

Success returns 200 with `status: complete`, refs, bookmarks, and the old/new
session IDs. `tokens_removed` remains zero for compatibility. Any recovery failure
returns 202 with `status: pending`, its operation ID, phase, and a stable error
code; access stays fenced. Retry the same POST to continue. GET the same endpoint
with `?operation=<Idempotency-Key>` to inspect its state. Errors never include raw
backend exception text. If the underlying problem persists, so does the fence.

Real PITR is remote-only. A normal local restore remains pending with
`restore_unavailable`; test it on an isolated repository. Remote PITR history can
take 30 to 60 seconds to become available. Tokens and the fence remain outside
PITR even when a Worker or either object restarts during recovery. Reads whose
response bodies were already sent cannot be recalled.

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
content in total. The wire limit remains 32 MiB; repository creation allows 4 KiB
and other control inputs 16 KiB. Limits return a typed JSON 413. All API
responses, including files, tokens, and errors, use `Cache-Control: no-store`.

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
outside Repository. When requested by its timestamp, a new Repository session
applies that checkpoint under its constructor gate. This simulates PITR and
includes historical token rows to verify that migration cannot revive them;
it is not a substitute for the remote PITR acceptance check.

`Security:` checks cover hostile JSON, duplicate commit races, pending restores,
old API/Git grants, a body completed after recovery, token revocation, and fences
surviving a Worker restart. `Stage3:` still exercises real PITR remotely. No unit
tests are used.
