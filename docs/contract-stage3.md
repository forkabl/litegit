# Litegit Stage 3 contract (orchestrator-defined)

## Repository tokens (admin token required for management)
- POST /api/v1/repos/{id}/tokens {"access": "read"|"write", "ref_prefixes"?: ["refs/heads/agent/"], "expires_at"?: RFC 3339}
  -> 201 {"id", "token" (returned once), "access", "ref_prefixes", "expires_at", "created_at"}
- GET /api/v1/repos/{id}/tokens -> 200 {"tokens": [{id, access, ref_prefixes, expires_at, created_at}]} (never secrets)
- DELETE /api/v1/repos/{id}/tokens/{token_id} -> 204; revocation is immediate for every later request.
- Tokens are high-entropy random secrets with a recognizable prefix (lgt_), stored only as SHA-256 hashes in the repository's separate auth Durable Object; compare in constant time.
- Accepted as Bearer (API) or Basic password (Git). A token only works for its own repository (404 or 401 for others, without revealing existence).
- read: info/refs + upload-pack, GET refs/files/operations. write: everything read can, plus receive-pack and POST commits. ref_prefixes (write only) restrict which refs may be created, updated, or deleted; violations get per-ref "ng <ref> permission denied" in report-status, or 403 {"error":"ref_forbidden"} from the API; nothing in the same push is applied (atomic).
- Expired tokens -> 401. Admin token keeps full access to every repo.
- Idempotency actor = token id ("admin" for the admin token).

## Restore and rebuild (admin only)
- POST /api/v1/repos/{id}/admin/restore {"at": RFC 3339} -> restores the repository's Durable Object to that point using point-in-time recovery (getBookmarkForTime, onNextSessionRestoreBookmark, then restart the object). Remote-only (PITR is not available locally).
- POST /api/v1/repos/{id}/admin/rebuild-objects -> rebuilds the objects table by re-indexing every registered pack from the bucket with the same ingest code, then verifies the table; returns counts.

## Recovery and input hardening update

- Tokens live in a separate `RepositoryAuth` SQLite DO, paired by the Repository
  object ID. Legacy hashes are imported once, lazily, without resetting data.
  PITR never restores authorization: revoked tokens stay revoked and tokens
  created after the restore point remain valid.
- Restore POST requires `Idempotency-Key: <1-128 chars [A-Za-z0-9._:-]>`.
  Same key and timestamp resumes/replays; another timestamp returns 422
  `idempotency_key_reused`. Another active restore returns 503.
- Restore 200 includes `status: "complete"`, `operation_id`, `phase: "complete"`,
  `at`, `bookmark`, `undo_bookmark`, `previous_session`, `session`,
  `tokens_removed: 0`, and `refs`. Session IDs must differ.
- Restore 202 includes `status: "pending"`, `operation_id`, `at`, `phase`,
  `action`, `scheduled` (`no`, `unknown`, or `yes`), and an optional stable error:
  `restore_unavailable`, `schedule_unconfirmed`, `restart_unconfirmed`,
  `verification_failed`, or `restore_failed`. Unknown/scheduled failures stay fenced.
- A preparation failure proven not to have scheduled anything releases the fence
  and returns 501 `restore_unavailable` (including local PITR or history not ready)
  or 502 `restore_failed`, with `status: "failed"` and `scheduled: "no"`.
  The same key may retry the failed attempt; another key is also allowed.
- GET `/repos/{id}/admin/restore?operation=<Idempotency-Key>` returns the operation:
  200 for complete/failed/aborted, 202 for pending, 404 for unknown. Admin only.
- DELETE that URL aborts a pending operation by scheduling its pre-restore
  recovery bookmark, restarting, and verifying before clearing the fence. It
  returns 200 `status: "aborted"` or 202 pending. Completed aborts replay;
  POST of an aborted key is 409 `restore_aborted`. DELETE on an already failed
  or complete operation is 409 `restore_not_pending`. Legacy unknown operations
  lacking a saved recovery point preserve and verify current state instead.
- During restore authenticated access to other repository routes returns JSON
  503 `restore_in_progress`. Missing/malformed/invalid/revoked/expired credentials
  remain 401, so the fence does not reveal repository existence. Malformed
  credentials do not touch either DO. Writes reject old generations after release.
- Restore/rebuild errors never return raw backend messages. Rebuild errors are
  409 `rebuild_conflict`, 500 `rebuild_verification_failed`, or 502
  `rebuild_storage_failed`.
- API responses have `Cache-Control: no-store`. JSON inputs are structurally
  bounded before parsing: depth 8, 16,384 nodes, bounded strings, no duplicate
  keys, no unknown top-level fields, and at most 64 KiB of insignificant whitespace.
  Commit JSON has a 12 MiB wire limit with 8 MiB decoded content. Budget violations return 413
  `json_limit_exceeded` (or `payload_too_large` for the byte limit).
