# Stage 2 server: the agent API

Routes follow [the contract](contract-stage2.md) and [access rules](stage3-access.md).
Handlers live in `worker/src/agent-api.ts`.

| Route | Access |
| --- | --- |
| `GET /api/v1/repos/{id}/refs` | admin, read or write token |
| `GET /api/v1/repos/{id}/files?ref=&path=` | admin, read or write token |
| `POST /api/v1/repos/{id}/commits` | admin, or write token within `ref_prefixes` |
| `GET /api/v1/repos/{id}/operations/{key}` | the actor that committed it |

## Commits

1. Authenticate; read tokens get 403 `forbidden`. Validate the
   `Idempotency-Key` (400) and read at most 32 MiB of body (413; an oversized
   body is drained so the client reads the reply).
2. The idempotency actor is the token ID, or `admin`. A stored operation with
   the same SHA-256 request hash replays its 201 body; another hash gets 422
   `idempotency_key_reused`. Replays do no further work.
3. Validate the JSON (400), base64 (400, checked linearly) and file sizes (413
   above 8 MiB, before decoding). A branch outside the token's `ref_prefixes`
   gets 403 `ref_forbidden`.
4. Read the branch head from the Durable Object; a mismatch with
   `expected_head` gets 409 with `current_head`.
5. Read the parent commit from storage and take its tree from there, never
   from the client. The Rust `CommitBuilder` requests each tree along the
   changed paths; the Worker answers from storage. Path rules and conflicts
   from the builder become 400s.
6. Ingest the built pack through `S3PackIngest`, the same path as a push, which
   writes the pack, its idx, and object rows.
7. `Repository.commitApi` runs the receive-pack transaction body with the
   expected old value, re-checks the idempotency key, and records the operation
   in the same transaction. A concurrent loser gets 409; a concurrent duplicate
   key gets the stored replay. Author and committer times are server time in
   UTC.

A lost response is resolved with `GET operations/{key}` using the same token,
or by reading refs. Packs from requests that lose a race stay unregistered,
like rejected pushes.

## Object reads

`worker/src/git/pack-read-host.ts` answers the core's lookup and range protocol
from the Durable Object and S3, shared by clone/fetch (`S3PackSource`) and object
reads. `worker/src/git/object-reader.ts` drives the core's host-driven
`ObjectReader` and `PathLookup` (`core/src/read`) through that host.

File reads resolve the ref (peeling annotated tags with `ObjectReader`), resolve
the path with `PathLookup(commit, path)` to a blob ID and mode, then read the blob
with `ObjectReader`. Missing paths, directories, and gitlinks are 404; a commit ID
with no stored object is 404. Responses carry `X-Litegit-Commit`,
`X-Litegit-Blob`, and `X-Litegit-Mode`. Commits read the parent commit and then
each tree the `CommitBuilder` requests with `ObjectReader`, which returns the
original binary tree serialization.

## Extended read API

Commit metadata, paginated history, trees, comparisons and merge bases follow
[the read contract](contract-read-api.md). The [Worker boundary](read-api.md)
explains revision resolution, private caching, cursor storage and the Rust host
protocol. Existing `commit()` SDK writes remain unchanged; reads use `getCommit()`.
