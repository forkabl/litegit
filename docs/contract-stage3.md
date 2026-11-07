# Litegit Stage 3 contract (orchestrator-defined)

## Repository tokens (admin token required for management)
- POST /api/v1/repos/{id}/tokens {"access": "read"|"write", "ref_prefixes"?: ["refs/heads/agent/"], "expires_at"?: RFC 3339}
  -> 201 {"id", "token" (returned once), "access", "ref_prefixes", "expires_at", "created_at"}
- GET /api/v1/repos/{id}/tokens -> 200 {"tokens": [{id, access, ref_prefixes, expires_at, created_at}]} (never secrets)
- DELETE /api/v1/repos/{id}/tokens/{token_id} -> 204; revocation is immediate for every later request.
- Tokens are high-entropy random secrets with a recognizable prefix (lgt_), stored only as SHA-256 hashes in the repository's Durable Object; compare in constant time.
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
- Restore 202 includes `status: "pending"`, `operation_id`, `at`, `phase`, and
  an optional stable `error`: `restore_unavailable`, `restart_unconfirmed`,
  `verification_failed`, or `restore_failed`. The fence stays closed on failure.
  A normal local restore uses this response instead of 501.
- GET `/repos/{id}/admin/restore?operation=<Idempotency-Key>` returns that 200/202
  operation, or 404. Admin only; available while fenced, as is restore POST.
- During restore all other repository routes return JSON 503
  `restore_in_progress`. Write transactions also reject the old generation
  after the fence clears. Compaction and rebuild cannot publish through a fence.
- Restore/rebuild errors never return raw backend messages. Rebuild errors are
  409 `rebuild_conflict`, 500 `rebuild_verification_failed`, or 502
  `rebuild_storage_failed`.
- API responses have `Cache-Control: no-store`. JSON inputs are structurally
  bounded before parsing: depth 8, 16,384 nodes, bounded strings, no duplicate
  keys, and no unknown top-level fields. Budget violations return 413
  `json_limit_exceeded` (or `payload_too_large` for the byte limit).
