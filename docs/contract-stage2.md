# Litegit Stage 2 contract (orchestrator-defined)

Auth: `Authorization: Bearer <token>` (admin or repository-scoped token; writes require write access). JSON errors: {"error": "<code>", "message": "..."}.

## Endpoints (prefix /api/v1)
- GET /repos/{id}/refs -> 200 {"head": "refs/heads/main", "refs": [{"name", "oid"}]}
- GET /repos/{id}/files?ref=<branch name, full ref, or 40-hex commit>&path=<path>
  -> 200 raw bytes (Content-Type: application/octet-stream) with headers X-Litegit-Commit, X-Litegit-Blob, X-Litegit-Mode (100644|100755|120000). 404 {"error":"not_found"} if ref or path is missing; 400 for invalid paths.
- POST /repos/{id}/commits, header `Idempotency-Key: <1-128 chars [A-Za-z0-9._:-]>` required
  body {"branch": "main", "expected_head": "<40-hex>" | null, "message": "...",
        "author": {"name","email"}, "committer": optional, defaults to author,
        "changes": [{"op":"put","path","content_base64","executable"?: false} | {"op":"delete","path"}]}
  - expected_head null means the branch must not exist yet (creates it; works on an empty repo).
  - 201 {"commit","tree","branch","parents":[...],"operation_id"}
  - 409 {"error":"conflict","current_head":"<oid>|null"} if the branch is not at expected_head. Never overwrites.
  - Same key + same body (same token and repo) -> replay of the original response (same commit). Same key + different body -> 422 {"error":"idempotency_key_reused"}.
  - 400 for invalid paths (empty segment, ".", "..", leading or trailing "/", ".git" segment case-insensitive, NUL, backslash, over 4096 bytes), deleting a missing path, duplicate paths in one request, put of a path whose parent is a file. 413 if the JSON body exceeds 12 MiB or a file exceeds 8 MiB.
  - Author/committer timestamps: server time, UTC.
- GET /repos/{id}/operations/{idempotency_key} -> 200 {"status":"committed","result":{...same as 201 body}} or 404 {"error":"not_found"} if no committed operation with that key exists for this token and repo.

Commits created by the API go through the same Durable Object push transaction as git pushes and are immediately visible to git fetch.

## Security integration update

- All API responses use `Cache-Control: no-store`. Authenticated requests during
  a pending restore return 503 `restore_in_progress`; invalid credentials remain
  401. The admin restore endpoint remains usable to inspect, retry, or abort.
- Commit JSON is scanned before parsing. Limits: depth 8, 16,384 nodes, 1,024
  changes, 1 MiB message, bounded strings, and 8 MiB decoded file content across
  the entire request, within a 12 MiB wire body. Insignificant whitespace is
  capped at 64 KiB; spaces inside strings count as content. Structural/content budgets
  return 413 `json_limit_exceeded`; duplicate keys and unknown fields are 400.
- The DO reads the actor's operation and branch head in one synchronous
  preflight. Replay and 422 key reuse take priority over 409. The final commit
  transaction still deduplicates concurrent requests atomically.
