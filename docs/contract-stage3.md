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
