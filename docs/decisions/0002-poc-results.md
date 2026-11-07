# 0002: POC results, stages 0 to 4

**Result: the design works end to end.** Recorded 2026-11-08. Stage 5 (scale and
cost) is not started.

Ordinary Git and an agent API share one repository on Cloudflare Workers,
Durable Objects, and an S3-compatible bucket (R2), with no servers to run.

## Demo journey on the deployed Worker

`mise run e2e:journey -- --target remote` against `litegit-dev` with R2:

| Step | Result | Time |
| --- | --- | --- |
| 1. Create a repository and a write token | Pass | 2.1 s |
| 2. Push a new repository with Git | Pass | 2.1 s |
| 3. Clone elsewhere; refs, files, and `fsck` match | Pass | 2.2 s |
| 4. Push again and fetch the change | Pass | 2.8 s |
| 5. Read and commit through the API and TypeScript SDK | Pass | 4.2 s |
| 6. Fetch the API commits with Git and check out files | Pass | 2.5 s |
| 7. Race Git and API updates on one head; exactly one wins | Pass | 3.2 s |
| 8. Kill a push midway; nothing becomes visible | Pass | 3.6 s |
| 9. Compact, then clone from the stored pack | Pass | 5.2 s |

Step 10 of the plan (many repositories and one busy repository) belongs to
stage 5.

## Acceptance results

| Gate | Local | Remote |
| --- | --- | --- |
| Full end-to-end suite | 89 passed | 78 passed in two consecutive runs; 8 local-only simulations skipped |
| Git push, clone, fetch, races, corpora | 14 passed | 14 passed |
| Agent API and SDK | Passed | 12 passed |
| Tokens, restore, rebuild, failure cases | Passed | Passed, including real point-in-time restore |
| Compaction and stored clone packs | Passed | 14 passed |
| Rust core: indexer, reader, commit builder, merger | Native and Wasm | Not applicable |

Every generated `.idx` is byte-identical to `git index-pack`, every clone passes
`git fsck --full --strict`, and generated packs pass `git index-pack --strict`.

## Measurements

Remote, for the 92.7 MiB git v2.35.0..v2.52.0 pack (90,197 objects):

| Operation | Result |
| --- | --- |
| Push ingest | 18.8 s Worker wall, 12.4 s CPU, 119 S3 calls, 26 MiB Wasm |
| Same, before read amplification and I/O fixes | 227 s wall, 1,240 S3 calls |
| Clone pack generation (15 MiB git slice, local) | 17 range reads, bytes read equal to output |
| Compaction, 4 packs to 1 (local) | 1.9 s, 46 S3 calls, 24 MiB Wasm |

## What the platform taught us

- The edge buffers the whole request body before the Worker runs, and rejects
  bodies over about 100 MB by counting bytes.
- Durable Object point-in-time history becomes available about 30 to 60 seconds
  after writes.
- R2 occasionally returns transient 500s on range reads; storage reads need
  bounded retries.
- Local Wrangler hides several of these, so every gate was checked remotely.

## Reviews

Independent reviews covered the Rust indexer, the Worker storage path, the API,
tokens and restore, and compaction. Every P1 and P2 finding was fixed and
re-verified, including:

- CPU amplification through hash clustering and padded zlib streams.
- Restores reviving revoked tokens. Tokens now live in a separate Durable Object
  that restore never rolls back, behind a durable, fail-closed restore fence.
- Unbounded JSON allocation, an idempotency race, and restart verification.
- Compaction isolation: a private RPC compaction Worker with tight limits and no
  admin token.

## Known limits and next steps

- Stage 5: concurrent isolates, many repositories, a busy repository, and cost.
- Thin pushes and chunked imports for initial pushes over about 100 MB, as
  planned in [the POC plan](../poc.md#planned-after-the-poc).
- Garbage collection of retired and unregistered packs, aware of the 30-day
  restore window.
- Protocol v2 for fetch, shallow and partial clone, LFS, and SHA-256.
- Push events for CI and a mirror-to-GitHub mode.
