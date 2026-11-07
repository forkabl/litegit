# Litegit Stage 1 contract (orchestrator-defined)

Repo IDs: [a-z0-9-]{1,64}. One Repository Durable Object per repo ID.

## Admin API (JSON, `Authorization: Bearer <ADMIN_TOKEN>`)
- POST /api/v1/repos  body {"id": "<repo-id>"}
  -> 201 {"id", "remote_url": "<origin>/<repo-id>.git"}; 409 {"error":"repository_exists", "message":"Repository already exists"} if it exists; 400 on invalid ID.
- GET /api/v1/repos/<id> -> 200 {"id", "remote_url"} or 404.

## Git smart HTTP (protocol v0/v1 framing; Git may request v2 for fetch, server may answer v0)
- GET  /<repo-id>.git/info/refs?service=git-upload-pack | git-receive-pack
- POST /<repo-id>.git/git-upload-pack
- POST /<repo-id>.git/git-receive-pack
- Auth: HTTP Basic; any username; password = a token. In Stage 1 the admin token is the only token. Missing or wrong credentials -> 401 with `WWW-Authenticate: Basic realm="litegit"`. Unknown repo -> 404.
- Empty repo: advertises no refs (capabilities^{} line) so the first push works.
- receive-pack capabilities: report-status, delete-refs, ofs-delta, no-thin, side-band-64k, quiet, agent. Ref updates are checked against the expected old value; a stale old value is rejected ("fetch first" / non-fast-forward handled by client); each ref update is all-or-nothing per push (atomic across refs in one push).
- upload-pack: wants/haves negotiation, multi_ack_detailed or simpler, side-band-64k, ofs-delta, thin-pack NOT required. Packs returned are self-contained.
- HEAD points to refs/heads/main by default (symref advertised).

## Limits
- Push body over about 100 MB is rejected by the edge (413).
