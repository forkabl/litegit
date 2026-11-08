# Litegit

> [!IMPORTANT]
> **The GitHub copy of this repository is a read-only mirror.** The source of
> truth is Litegit at `https://litegit.arhmjn.workers.dev/litegit.git`. Push
> branches there. Pull requests and CI run on GitHub, and a pull request is
> merged by pushing to Litegit `main`. Anything pushed or merged on GitHub is
> overwritten by the mirror. See [dogfooding](docs/dogfood.md).

Self-hosted Git on Cloudflare Workers and Durable Objects, with packs in any
S3-compatible bucket (R2 by default). Deploy it into your own account with one
command and use it with ordinary Git clients and an agent API. Built for agent
scale, without organizations, seats, or servers.

- [What we are building](docs/plan.md)
- [POC plan](docs/poc.md) and [results](docs/decisions/0002-poc-results.md)
- [Two-Worker deployment and compaction budgets](docs/stage4-compaction.md#deploy-both-workers)
- [Dogfooding](docs/dogfood.md): Litegit hosts its own repository, with a
  read-only GitHub mirror for review and CI
- [`litegit` admin CLI](cli/README.md): repositories, tokens, mirror,
  maintenance jobs, and one-screen status (`mise run -q litegit -- --help`)

The POC supports Git push/clone/fetch, the agent API and SDK, repository tokens,
and stored-pack compaction. See [server boundaries](docs/stage1-server.md),
[agent API](docs/stage2-server.md), [access and recovery](docs/stage3-access.md),
and [compaction](docs/stage4-compaction.md).

## Local development

With Docker running (Colima on macOS), run from this repo root:

```sh
mise trust
mise install
cp worker/.dev.vars.example worker/.dev.vars
mise exec -- docker-compose --env-file worker/.dev.vars up -d
mise run check
mise run dev
```

`check` builds the Wasm core, installs npm dependencies from the lockfile, and
checks formatting, lint, types, and native Rust tests. Behaviour is verified by
the end-to-end suite below.
`dev` serves on `http://127.0.0.1:8787`. After Rust changes, run
`mise run build:core` to regenerate the Wasm module. See [core](core/README.md).

Admin API and diagnostic routes require `Authorization: Bearer <ADMIN_TOKEN>`.
`GET /api/v1/health` uses a separate optional monitor token; see
[alerting and setup](docs/dogfood.md#alerting).
Git routes use HTTP Basic with any username and the token as password.
Configured tokens shorter than 32 UTF-8 bytes fail closed. Local configuration
is in ignored `worker/.dev.vars`; the example contains local-only values.
Wrangler declares the six required configuration keys and generates their types.
The three `S3_ENDPOINT`, `S3_REGION`, and `S3_BUCKET` values may also be Worker vars.

| Diagnostic route | Contract |
| --- | --- |
| `POST /_diag/sha1` | Raw bytes in; `{sha1, bytes}` out |
| `PUT /_diag/objects/<key>` | Raw stream in; `{key, bytes, parts}` out |
| `GET`, `HEAD`, `DELETE /_diag/objects/<key>` | S3 object access; GET supports Range |
| `PUT`, `GET /_diag/repos/<repoId>/kv/<key>` | UTF-8 string in; `{key, value}` out |

Object keys must start with `e2e/`, contain only ASCII letters, digits, `._~-`
and `/`, and be at most 1024 bytes. Empty, `.` and `..` segments are rejected.
Repository IDs match `[a-z0-9-]{1,64}`; KV keys match `[a-zA-Z0-9_-]{1,128}`.
Values must be valid UTF-8 and at most 64 KiB. Unsupported methods on known paths
return JSON 405 with `Allow`; repository failures return generic JSON 502.

Streams smaller than 5 MiB use one PutObject, including empty bodies, and report
`parts: 1`. Larger streams upload 5 MiB parts, numbered in stream order, with no
empty trailing part. At most four part buffers (20 MiB) are shared by the part
being filled and the parts in flight, so uploads use at most four of the six
simultaneous connections a Worker request may open. A failed part stops reading, lets
in-flight parts settle, and schedules multipart abort with `ctx.waitUntil`; the
bucket's multipart lifecycle rule remains a backstop only. No R2 bindings.

Pack ingest pass 2 runs after the upload completes and reads 1 MiB windows with
three windows in flight ahead of the core, beside an eight-window cache. The
diagnostic pack response reports `timings` (`uploadMs`, which includes pass 1;
`pass1Ms` inside the core; `pass2Ms`; `pass2ReadWaitMs`; `classifyMs`;
`indexWriteMs`; `totalMs`). Receive-pack and API commit responses carry the same
phases plus `do-commit` in a `Server-Timing` header.

S3 requests allow 30 seconds to receive headers. Streaming GET bodies have no
total deadline. Small initiate, complete, and abort requests have a 25-second
total timeout, leaving room within the `waitUntil` lifetime for abort cleanup.

Remote probes of `litegit-dev` confirmed that Cloudflare's edge buffers the whole
request body before invoking the Worker. A 30 MiB chunked upload finished sending
at 3.55 seconds and invoked the Worker at 3.57 seconds; held-open uploads never
invoked it. Client disconnects during upload therefore do not exercise Worker
multipart abort remotely. Local Wrangler delivers chunks while the request is
still arriving, so the local abort check remains useful.

The edge enforces about 100 MB by counting bytes as they arrive, rather than
rejecting an oversized declared Content-Length up front. Remote probes verified
that a 95 MiB chunked upload passes and a 110 MiB chunked upload receives HTML 413
mid-stream. The POC accepts this documented limit; chunked imports across multiple
requests are deferred until after the POC. HTTP chunked transfer encoding does
not bypass the limit.

We use [SeaweedFS 4.52](https://github.com/seaweedfs/seaweedfs/releases/tag/4.52),
pinned by digest, because [MinIO community is no longer maintained](https://github.com/minio/minio)
and SeaweedFS provides maintained images with multipart uploads and Range reads.
Compose creates `litegit-dev` on startup and exposes only S3 on loopback port 8333.
Stop the development server with Ctrl-C and S3 with:

```sh
mise exec -- docker-compose --env-file worker/.dev.vars down
```

## Acceptance suite

```sh
mise run e2e -- --target local
```

The suite starts its own Compose project and Wrangler on unused ports, with
random credentials and isolated state. It checks auth, streamed storage,
independent S3 reads, aborted uploads, repository isolation, and Wasm hashes.
Local checks also restart Wrangler with the same state directory to verify
durability and use a delayed S3 HTTP fixture to test streaming past 30 seconds.
The suite prints latencies and sweeps all objects and multipart uploads under
its run prefix, including on failure or interruption. It removes its containers,
volumes, and temporary files, and leaves
`worker/.dev.vars` and any existing development stack untouched. Requires curl
with `--aws-sigv4` and `shasum`.

For an existing remote deployment, export `E2E_BASE_URL`, `ADMIN_TOKEN`,
`S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, and
`S3_SECRET_ACCESS_KEY`, then run the same suite:

```sh
mise run e2e -- --target remote
```

Remote mode provisions nothing. Every run uses unique `e2e/<run-id>/` object keys
and repository IDs. Remote diagnostic KV rows remain in those unique repositories.
The remote DO check proves isolation and read-after-write, not eviction durability.
The remote disconnect check sends 6 MiB with chunked encoding, holds the request
open for five seconds, disconnects, then checks direct S3 listings for ten seconds
to confirm that neither an object nor a multipart upload appears. A separate
edge-limit check streams up to 101 MiB without Content-Length, using 1 MiB writes
with backpressure and a 120-second timeout. It stops writing and destroys the
request as soon as a response arrives, and requires HTTP 413.

### Git checks

The suite ends with Stage 1 Git checks ([contract](docs/contract-stage1.md)),
which drive the real `git` CLI. To run only these after the same startup:

```sh
mise run e2e:git -- --target local
```

Git runs with an isolated `HOME` and config, no system config or credential
helpers, `GIT_TERMINAL_PROMPT=0`, and an askpass script that reads the admin
token from its environment. The checks cover repository creation, Basic auth
challenges, empty clones, push and clone of a synthetic repository (deltas,
binary, executable, symlink, nested paths, branches, tags), incremental fetch,
stale and concurrent pushes, force-push, deletion, and corpus pushes of this
repository and the sibling `limitless` checkout. Set `E2E_GIT_CORPUS` to
colon-separated paths to choose other corpus repositories; those whose packs
exceed 95 MiB are skipped. Remote runs leave their uniquely named repositories.

For R2, use `S3_REGION=auto` and
`S3_ENDPOINT=https://<account_id>.r2.cloudflarestorage.com`.
Verification credentials need ListObjectsV2, GetObject, DeleteObject,
ListMultipartUploads, ListParts, and AbortMultipartUpload permissions in the test
bucket. Remote probes verified that R2 Object Read & Write account tokens allow
ListMultipartUploads and ListParts. The suite's listing and cleanup checks use
direct S3 access; the local disconnect check also exercises ListParts.

### POC demo journey

```sh
mise run e2e:journey -- --target local
# With the remote environment variables above:
mise run e2e:journey -- --target remote
```

Runs [demo steps 1 to 9](docs/poc.md#demo-journey) in order: create a repository
and write token, push, clone and fsck, fetch a second push, read and commit through
the API and SDK, fetch those commits, race Git against the API, interrupt a real
Git push, then compact and clone. Each step prints its outcome and duration as it
finishes, followed by a summary table. The recording is the demo. A redacted JSON
transcript is saved under ignored `worker/.wrangler/journeys/<run-id>.json`,
including on failure.

Missing Stage 2 or Stage 4 endpoints (HTTP 404 or 501) produce explicit SKIPs;
step 6 also skips if step 5 could not create a commit. Other failures stop the
journey and exit nonzero. The interrupted push is held after 6 MiB by a local
proxy, then its Git process is killed. Local runs first confirm an active S3
multipart upload; remote runs exercise the edge's request buffering. Both require
unchanged refs, no pending multipart upload, and a clean clone without the killed
commit.

Step 9 waits for the asynchronous compaction job to finish and requires the
clone response to include `X-Litegit-Pack-Source: clone`. Local resources are
removed after the run.
The write token expires after one hour and is revoked on completion. Remote runs
retain the unique repository and its packs, since there is no repository-delete
API. The transcript contains token IDs, never token values.

## Dogfood durability

[GC and bucket recovery](docs/dogfood-durability.md) add daily, bounded pack-file
collection with a 31-day grace and live-registration checks. Debounced ref/HEAD/
pack-set snapshots in S3 retain the latest plus daily history for 31 days.
Admin recovery rebuilds lost repository metadata from those snapshots and packs;
tokens remain in the separate authorization object. Recovery normally loses at
most the last few seconds of ref changes, with a longer gap during background
admission delays or storage failure. `mise run e2e:durability -- --target local`
exercises deletion races, retention and metadata-loss recovery.

## Agent API and SDK

[`api/openapi.yaml`](api/openapi.yaml) is the OpenAPI 3.1 contract for the
agent API ([Stage 2 contract](docs/contract-stage2.md)). Redocly CLI lints it
with the `recommended-strict` rules.

[`sdks/typescript`](sdks/typescript) generates types with `openapi-typescript`
and calls the API through `openapi-fetch`; both are small, maintained, and need
no runtime code generation. A thin `Litegit` class adds base64 encoding of file
content, a required idempotency key, and typed `ConflictError` and
`IdempotencyKeyReusedError` errors. After changing the spec, run:

```sh
mise run sdk:generate
```

`mise run check` lints the spec, fails if the generated types differ from the
spec, and builds the SDK. The agent API checks run with the acceptance suite;
to run only them after the same startup:

```sh
mise run e2e:api -- --target local
```

They use the SDK, except for malformed requests, and use the real `git` CLI to
check that API commits and pushes interoperate, with fsck on every clone.

## Recovery and request limits

Repository tokens and the durable restore fence now live in a separate
`RepositoryAuth` object. Existing token hashes move lazily on first access, once;
no reset is needed. Restore never rewinds authorization. A restore needs an
`Idempotency-Key`. A preparation failure before scheduling releases the fence
and returns an error (501 when PITR/history is unavailable). 202 means scheduling
may have happened: retry the same key and `at`, or DELETE the restore endpoint
with `?operation=<key>` to recover the pre-restore state through a verified
restart. Authenticated requests receive 503 while fenced; invalid credentials
remain 401. See [the recovery contract](docs/contract-stage3.md).

JSON inputs have structural budgets before parsing. Commits allow 1,024 changes,
a 1 MiB message, and 8 MiB decoded file content in total, within a 12 MiB wire
limit. Insignificant whitespace is capped at 64 KiB. API responses always use `Cache-Control: no-store`.

## GitHub mirror

The admin mirror API asynchronously sends selected heads and tags to GitHub after
Git pushes, API commits, and restores. Litegit remains authoritative. Delivery
runs in the private background Worker using an optional `GITHUB_MIRROR_TOKEN`
secret, durable retry state, and streamed Rust-generated packs.

See [mirror configuration, status, limits, and E2E](docs/dogfood-mirror.md).
`mise run e2e:mirror -- --target local` uses an authenticated local Git target.

Dogfood integration and local/remote verification: [results](docs/dogfood-integration.md).
