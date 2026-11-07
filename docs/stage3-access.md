# Stage 3: tokens, restore, rebuild, and failure tests

Routes follow [the contract](contract-stage3.md). The merged Stage 2 OpenAPI
spec and SDK include tokens, restore and rebuild. The Stage 2 commit/file/ref
server implementation is still separate; this integration covers Git clone/fetch.

## Repository tokens

A token is `lgt_<16 hex id>_<43 base64url characters>` from 256 random bits.
Repository schema migration 3 adds a `tokens` table holding only the SHA-256 of
each token, its access, ref prefixes, expiry, and creation time. Verification
finds the row by the embedded ID, then compares digests with
`crypto.subtle.timingSafeEqual`, doing the same work for unknown IDs.

Tokens are checked only in their own repository's Durable Object. A token used
on another repository, or on one that does not exist, gets the same 401 as a
wrong token. Expired and revoked tokens fail on the next request.

| Request | Admin | Write token | Read token |
| --- | --- | --- | --- |
| `info/refs?service=git-upload-pack`, `git-upload-pack` | yes | yes | yes |
| `info/refs?service=git-receive-pack`, `git-receive-pack` | yes | yes, within `ref_prefixes` | 403 |
| `GET /api/v1/repos/{id}` | yes | yes | yes |
| Repository creation, tokens, restore, rebuild | yes | 403 | 403 |

`commitPush` enforces `ref_prefixes` inside its transaction. A push with any ref
outside the prefixes applies nothing; those refs report
`ng <ref> permission denied` and the others `atomic push rejected`. The Stage 2
commit API and its idempotency actor are not on this branch.

## Restore

`POST /api/v1/repos/{id}/admin/restore {"at": "<RFC 3339>"}` uses the
[Durable Object PITR API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api):

1. Record the current token IDs.
2. `ctx.storage.getBookmarkForTime(at)`, then
   `ctx.storage.onNextSessionRestoreBookmark(bookmark)`, which returns an undo
   bookmark.
3. `ctx.abort()` restarts the object, which restores its storage.
4. On a new stub, delete tokens absent from step 1, so tokens revoked after the
   restore point are not revived. Tokens created after it disappear.

The response includes the bookmark, the undo bookmark, removed token count, and
the restored refs. Writes accepted between steps 2 and 3 are lost. A revived
token could work for the moment between steps 3 and 4. Packs registered after the
restore point stay in the bucket, unreferenced. PITR is not available locally, so
local runs return 501 `restore_unavailable`.

Measured on Cloudflare: a new object's PITR history becomes available about 30
to 60 seconds after its writes. Earlier requests return 501 with "This database
has no history" or "Requested time is before this database existed". Restore
points should be at least a minute old.

## Rebuild

`POST /api/v1/repos/{id}/admin/rebuild-objects` re-indexes every live pack from
the bucket with `indexStoredPack`, which shares the Rust indexer, range reads,
and classification with ingest, and requires the result to match the stored
`.idx` byte for byte. The Durable Object then replaces the object table in one
transaction, in pack registration order, recomputes peeled tags, and checks that
every ref target exists with a valid type. If the pack set changed meanwhile it
returns 409 `conflict`; any verification failure rolls back and returns 500.
All rows go to the object in one call, which suits POC-sized repositories.

## Development hooks

`wrangler.jsonc` sets `ENVIRONMENT=production`. Only an env file can set
`ENVIRONMENT=dev`, as the local acceptance suite does. Then, with the admin token:

- `GET /_diag/repos/{id}/objects`: row count and SHA-256 of the object table.
- `POST /_diag/repos/{id}/objects/wipe`: deletes every object row.
- `POST /_diag/repos/{id}/faults/drop_response_after_commit`: arms a one-shot
  fault. The next successful push commits, then its response body fails.

Otherwise these paths return 404, and receive-pack never consults faults.

## Failure handling

When pack ingest fails, receive-pack discards the rest of the upload, up to
95 MiB, before replying, so Git reports `remote unpack failed: <reason>` rather
than a broken pipe. Rejected pack files are deleted.

## Checks

`mise run e2e:stage3 -- --target local|remote` runs the `Stage3:` group:

| Check | Needs |
| --- | --- |
| Token lifecycle and immediate revocation | |
| Read token lists refs but cannot push | |
| `ref_prefixes` limit pushes, atomically | |
| Wrong-repo and expired tokens are rejected | |
| Dev hooks are off unless `ENVIRONMENT=dev` | local |
| `rebuild-objects` restores the object table | dev hooks |
| Restore returns refs to an earlier time | remote; local checks the typed 501 |
| Oversized object and pack via git push are rejected cleanly | |
| Malformed and missing-base packs leave nothing visible | raw receive-pack |
| Lost commit response is resolved by reading refs | dev hooks |
| Read token can clone | clone |
| Fetch after a lost response sees the commit | clone |

Remote deployments without `ENVIRONMENT=dev` skip the dev-hook checks and print
why. Concurrent pushes are covered by the Git group.
