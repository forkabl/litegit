# What we are building

**Approved on 2026-11-07. Implementation has not started.**

Litegit is self-hosted Git that deploys into your own Cloudflare account with one
command. Ordinary Git clients push and clone over HTTPS, and agents use an API
without a checkout. There are no organizations, public repositories, seats, or
servers to run.

It applies the ideas Cursor published for Origin and its Continuity engine to
Cloudflare's primitives: immutable packs in object storage, one serialized writer
per repository, objects stored before refs move, and compaction that keeps reads
cheap. [Git at any scale](https://cursor.com/blog/git-at-any-scale)

How we prove it works: [POC plan](poc.md).

## In one picture

```mermaid
flowchart LR
    subgraph Clients
        D["Developers<br/>git push / clone"]
        A["Agents<br/>HTTP API / SDKs"]
        C["CI<br/>git fetch"]
    end
    W["Workers<br/>stateless, scale out"]
    O["Repository<br/>Durable Object<br/>one per repo"]
    R[("Object storage<br/>S3 API, R2 by default")]
    Clients -- "HTTPS" --> W
    W -- "refs" --> O
    W -- "packs over S3 API" --> R
```

| Part | Role | Holds |
| --- | --- | --- |
| **Workers** | All heavy work: auth, Git protocol, pack parsing and validation, pack generation, API | Nothing durable |
| **Repository Durable Object** | The single writer for one repository. Every ref change is one SQLite transaction | Refs, pack list, object locations, tokens, idempotency records |
| **Object storage** | Bulk storage through the S3-compatible API; R2 by default for zero egress fees | Packs, pack indexes, precomputed clone packs, backups |

Idle repositories cost only storage: their Durable Objects sleep, and Workers run
only during requests.

## How this meets our goals

| Goal | How | Risk the POC retires |
| --- | --- | --- |
| Scale like Cursor's design | Single writer per repo, immutable packs, compaction, clone packs served as stored bytes | Hot-repo push and fetch throughput |
| No GitHub overhead | Private repositories and tokens only | None |
| Simple self-hosting | `wrangler deploy` plus one S3-compatible bucket | None |
| Works with ordinary Git | Standard smart HTTP; reject unsupported features explicitly | A Rust/Wasm Git core within 128 MB |
| No per-seat pricing | Tokens are the only principals; cost is Cloudflare usage | Cost per operation, measured |
| Agent scale | One Durable Object per repository, no limit on the number of objects | Creating and storing very many repositories |

Teams leave GitHub only when review and CI have a home. After the POC, add push
events for CI and a mirror-to-GitHub mode for gradual migration.

## Product boundary

| We build | We do not build |
| --- | --- |
| Private repositories over Git HTTPS | Organizations, teams, public repositories |
| An API and SDKs for reading and committing | Pull requests, issues, built-in CI |
| Tokens for humans and agents alike | User accounts and seats |
| Deployment into your own Cloudflare account | A hosted multi-tenant service |

The first compatibility goal: change a remote URL, add a token, and keep using Git
as before.

## Where data lives

```mermaid
flowchart LR
    subgraph DO["Repository Durable Object (SQLite)"]
        REFS["refs<br/>name to commit"]
        PACKS["packs<br/>live pack set"]
        OBJ["objects<br/>ID to pack and offset"]
        TXN["transactions<br/>idempotency and results"]
        TOK["tokens<br/>hashed, scoped"]
    end
    subgraph BUCKET["Bucket (S3 API)"]
        P["packs/&lt;id&gt;.pack + .idx"]
        CL["clone packs"]
        BK["ref snapshots"]
    end
    PACKS --> P
    OBJ --> P
    REFS -.-> BK
```

```text
Bucket: repos/<repo-id>/
  packs/<pack-id>.pack, .idx     # immutable, visible only once registered in the DO
  clone/<generation>.pack        # complete pack for a full clone of a given ref state
  snapshots/<generation>.json    # periodic export of refs and the pack set
```

- **The Durable Object is the source of truth for refs.** It is durable and
  strongly consistent, with point-in-time restore for 30 days. Its object table
  can be rebuilt from the pack indexes in the bucket.
- **The bucket is the source of truth for objects.** Packs are written once and never
  modified.
- Every format carries a version number. Changes require a migration test.

Limits that shape the design: 10 GB of SQLite and a soft limit of about 1,000
requests per second per Durable Object; 128 MB of memory, 10,000 subrequests, and
6 simultaneous outgoing connections per Worker request.
[Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/),
[Workers limits](https://developers.cloudflare.com/workers/platform/limits/)

## Languages and storage access

```mermaid
flowchart LR
    subgraph TS["TypeScript"]
        direction TB
        O["Durable Object<br/>SQLite, alarms"]
        W["Worker<br/>routes, Git protocol,<br/>API, auth"]
        S3C["S3 client<br/>aws4fetch, SigV4"]
        O <-- "RPC" --> W
        W --> S3C
    end
    subgraph RS["Rust compiled to Wasm"]
        CORE["core<br/>pack parse, deltas, hashes,<br/>pack build and merge"]
    end
    W <-- "byte chunks" --> CORE
    S3C -- "HTTPS" --> B[("S3-compatible<br/>bucket")]
```

- **TypeScript for everything that touches Cloudflare.** It is the platform's
  primary language, with full support for Durable Object RPC, SQLite, and
  alarms. Rust support for Workers RPC is still experimental.
  [workers-rs](https://docs.rs/crate/worker/0.8.4/source/src/lib.rs)
- **Rust for the Git core.** It gives predictable memory under the 128 MB limit,
  reports how many compressed bytes each pack object consumed (the built-in
  `DecompressionStream` cannot), reuses gitoxide crates, and builds natively for
  tests against real Git and fuzzing of malicious packs.
  [Why packs need this](https://github.com/whatwg/compression/issues/39)
- **One coarse, streaming boundary.** TypeScript feeds byte chunks to a pack
  indexer and requests bytes from a pack writer. There are no calls per object.
  Wasm memory never shrinks, so the core streams with bounded buffers.

All object storage access goes through the S3-compatible API, never R2 bindings:

- Requests are signed with SigV4 by `aws4fetch`. Credentials are Worker secrets.
- Pushed packs have no known length up front, so they upload as multipart uploads
  in buffered parts of at least 5 MB.
- Every call is a subrequest, which bounds parallel range reads during fetch.
- Conditional writes are not needed: refs live in the Durable Object, and every
  pack has a unique ID.
- Any S3-compatible store works. R2 is the default because it has no egress fees;
  local development and tests use MinIO.

## How a push works

```mermaid
sequenceDiagram
    autonumber
    participant G as Git client
    participant W as Worker
    participant R as Bucket
    participant O as Repo DO
    G->>W: Push: ref commands and pack
    W->>O: Check token, read current refs
    W->>R: Multipart upload of pack
    Note over W: Index objects, resolve deltas,<br/>verify hashes and connectivity
    W->>R: Write .idx
    W->>O: Commit: register pack, update refs if old values match
    alt Committed
        O-->>W: ok
        W-->>G: ok
    else A ref moved
        O-->>W: conflict
        W-->>G: rejected, fetch first
    end
```

- **Objects before refs.** A pack in the bucket is invisible until the Durable Object
  registers it in the same transaction that moves the refs.
- **Heavy work stays in Workers.** The Durable Object only runs a short SQLite
  transaction, so many pushes per second fit through one repository.
- **Connectivity check.** Every object referenced by the new pack must be in the
  pack or already registered. Advertise `no-thin` so pushed packs are
  self-contained.
- **Bounded memory.** Parsing streams, and both compressed and expanded sizes
  are capped so a small malicious pack cannot exhaust memory.
- **Uncertain outcomes.** If the commit call times out, the Worker asks the
  Durable Object for the transaction's result instead of guessing.
- **Unregistered packs** from failed pushes are invisible and removed later by
  garbage collection.

## How a fetch works

```mermaid
sequenceDiagram
    participant G as Git client
    participant W as Worker
    participant O as Repo DO
    participant R as Bucket
    G->>W: Fetch or clone
    W->>O: Check token, read refs
    W-->>G: Advertise refs
    G->>W: wants and haves
    alt Full clone and a clone pack matches the refs
        W->>R: Stream stored clone pack
    else Incremental fetch
        W->>O: Locate needed objects
        W->>R: Range reads from packs
        Note over W: Build a pack of only<br/>the missing objects
    end
    W-->>G: Pack
```

Reads always ask the Durable Object for refs, so every read sees every
acknowledged push. Full clones of large repositories stream stored bytes and need
almost no CPU. Generated packs may favor simple valid encoding over optimal
compression.

## Agent API

```mermaid
sequenceDiagram
    participant A as Agent or SDK
    participant W as Worker
    participant R as Bucket
    participant O as Repo DO
    A->>W: Commit: expected head, file changes, idempotency key
    W->>O: Check token and key, read head
    W->>R: Read trees along changed paths
    Note over W: Build blobs, trees, and the commit
    W->>R: Write a small pack
    W->>O: Same commit transaction as a push
    O-->>W: New commit ID or conflict
    W-->>A: Result
```

| Operation | Contract |
| --- | --- |
| Create repository | Returns an ID and HTTPS remote URL |
| Read refs | Current refs |
| Read file | Commit and path in, bytes out |
| Commit to a branch | Expected head, file changes, message, and idempotency key in; commit ID or conflict out |
| Resolve operation | Final result of a request whose response was lost |

A stale expected head is a conflict, never an overwrite. An idempotency key is
scoped to its token and repository and bound to a hash of the request body.

The API contract is an OpenAPI spec. TypeScript and Python SDKs are generated from
it first, because most agent frameworks use those languages. SDKs are typed
wrappers with no policy of their own.

## Compaction

```mermaid
flowchart LR
    A["Small packs<br/>pile up, one per push"] --> B["Worker merges packs<br/>geometrically"]
    B --> C["Write merged pack<br/>and .idx to bucket"]
    C --> D["DO swaps the pack set<br/>in one transaction"]
    D --> E["Full merged pack<br/>is the clone pack"]
```

The Durable Object schedules compaction with an alarm. Merging copies pack entries
without recompressing, which stays within Worker memory. Full delta recompression
of very large repositories can later run as an on-demand Cloudflare Container job
with stock Git, which scales to zero. Old packs are retained until garbage
collection is proven safe against concurrent readers.

## Access

- An **admin token**, stored as a Worker secret, creates repositories and tokens.
- **Repository tokens** grant read or write, optionally limited to ref prefixes,
  with an expiry. They are stored hashed in the repository's Durable Object, so
  revocation takes effect immediately.

Git sends tokens through its normal credential mechanism. Clients never see
bucket credentials. Repositories are isolated from one another, and the server never runs
hooks or scripts supplied by a repository.

## What we take from Continuity, and what we replace

| Continuity | Litegit |
| --- | --- |
| WAL in S3 plus an index updated by compare-and-swap | Durable Object SQLite transaction |
| Primary chosen by rendezvous hashing | Cloudflare places the Durable Object |
| Stock Git on NVMe as a warm cache | Durable Object state plus packs read from the bucket |
| Replicas caught up by gossip and conditional GET | Stateless Workers reading the bucket |
| Geometric compaction | Same, in Workers; heavy repacks in on-demand containers later |
| Immutable packs, objects before refs, no external database | Same |

## Repository layout

```text
worker/            # TypeScript: routes, Git protocol, API, auth, Durable Object, S3 client
core/              # Rust: pack parsing and writing, deltas, hashing, merging
api/openapi.yaml   # API contract
sdks/              # Generated SDKs: TypeScript and Python first
tests/e2e/         # Real Git and API journeys against a deployment
```

`core` builds to Wasm for the Worker and natively for deterministic tests and
fuzzing. Rust, Node, and Wrangler versions are pinned in the workspace mise
configuration.

## Open decisions

- **Reuse or build:** study git-on-cloudflare, dgit, and gitoxide crates before
  writing pack code. POC stage 0 decides.
- **Bucket provider:** R2 by default. Other S3-compatible stores work but add
  egress fees.
- **Hot-repo reads:** every fetch asks the Durable Object for refs. If one
  repository needs more than about 1,000 requests per second, add versioned ref
  caching.
- **Cheap forks:** if they are core, cross-repository object sharing must be
  designed before the storage format is frozen.
- **CI integration:** push events through Cloudflare Queues, then webhooks.
