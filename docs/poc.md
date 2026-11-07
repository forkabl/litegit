# POC plan

**Approved on 2026-11-07. Stages 0 to 4 completed on 2026-11-08; stage 5 is not
started. See [the results](decisions/0002-poc-results.md).**

The POC proves that the [design](plan.md) works end to end: ordinary Git and an
agent API sharing one repository on Workers, Durable Objects, and an
S3-compatible bucket. It does not
prove performance on very large repositories.

## The questions it answers

1. Can a Rust core compiled to Wasm, driven from TypeScript, parse, validate,
   and generate Git packs within Worker memory, CPU, and subrequest limits?
2. Do pushes, fetches, and API commits stay correct under races and failures?
3. What do throughput and cost look like for many small repositories and for one
   busy repository?

## Demo journey

All stages build toward this journey, run against a real deployment.

```mermaid
flowchart LR
    subgraph GIT["Plain Git"]
        direction TB
        S1["1. Create repo and token"] --> S2["2. Push a new repo"]
        S2 --> S3["3. Clone: everything<br/>matches"]
        S3 --> S4["4. Push again,<br/>fetch the change"]
    end
    subgraph API["Agent API"]
        direction TB
        S5["5. Read and commit<br/>via API and SDK"] --> S6["6. Fetch the API<br/>commit with Git"]
    end
    subgraph CON["Correctness"]
        direction TB
        S7["7. Race on one head:<br/>exactly one wins"] --> S8["8. Kill a push midway:<br/>nothing visible"]
    end
    subgraph SCALE["Scale"]
        direction TB
        S9["9. Compact, then clone<br/>from the stored pack"] --> S10["10. Many repos and<br/>one busy repo"]
    end
    GIT --> API --> CON --> SCALE
```

## Stages

```mermaid
flowchart LR
    ST0{"0. Wasm Git<br/>go / no-go"} --> ST1["1. Push, clone,<br/>fetch"]
    ST1 --> ST2["2. API, SDK,<br/>conflicts"]
    ST2 --> ST3["3. Failures<br/>and access"]
    ST3 --> ST4["4. Compaction,<br/>clone packs"]
    ST4 --> ST5["5. Scale and<br/>cost"]
    ST5 --> REV{"Review"}
```

| Stage | Build | Done when | Journey steps |
| --- | --- | --- | --- |
| 0 | Spike: a TypeScript Worker streams corpus packs through the Rust core and uploads them through the S3 API to R2; `wrangler dev` with MinIO locally; review git-on-cloudflare and dgit | Memory, CPU, bundle size, Wasm boundary overhead, and S3 latency are within limits, and reuse or build is decided. Otherwise stop and revisit the design | - |
| 1 | Receive-pack into the bucket and the Durable Object; upload-pack with generated packs | Pushes, clones, and incremental fetches match with real Git and pass `git fsck` | 1-4 |
| 2 | OpenAPI contract, generated TypeScript SDK, idempotency keys | An SDK commit is fetched by Git; repeated and stale requests behave correctly | 5-7 |
| 3 | Failure handling, tokens, restore drill | Every failure test below passes | 8 |
| 4 | Geometric merging, clone packs, alarms | Full clones stream stored bytes; pack count stays bounded | 9 |
| 5 | Load tests | Throughput, latency, and cost recorded | 10 |

Keep the whole journey so far passing at the end of every stage.

## Failure tests

```mermaid
flowchart LR
    F1["Push cut off<br/>mid-upload"] --> V
    F2["Commit call<br/>times out"] --> V
    F3["Concurrent writes<br/>on one head"] --> V
    F4["Malformed or<br/>oversized pack"] --> V
    F5["Missing base<br/>object"] --> V
    F6["Revoked or<br/>wrong-repo token"] --> V
    V(["After each, check:<br/>acknowledged changes<br/>are all present, and<br/>nothing else is visible"])
```

Also restore a repository's Durable Object to an earlier point in time, and
rebuild its object table from the pack indexes in the bucket.

## Measurements

Per operation: wall time, Worker CPU and peak memory, Durable Object time, S3
requests, bytes transferred, and cost.

- **Many repositories:** create and push 10,000 small repositories. Record cost
  per repository while active and while idle.
- **One busy repository:** concurrent pushes and fetches until errors appear.
  Compare with Cursor's reported figure of about 120 pushes per second on S3
  Standard, which has not been independently reproduced.

Corpus: this repository and Limitless first, then `git/git` for deep history and
delta-heavy packs.

## Out of scope for the POC

Protocol v2 beyond what clients require, shallow and partial clone, LFS, SHA-256
repositories, push events, GitHub mirroring, garbage collection, and repositories
larger than the corpus.

## Planned after the POC

- **Thin pushes.** The POC advertises `no-thin`, so every pushed pack is
  self-contained. Thin pushes save bandwidth for small edits to large files. The
  indexer will fetch missing delta bases from existing packs through the same
  host range reads, then append them so stored packs stay self-contained.
- **Chunked imports.** The edge rejects request bodies over about 100 MB. Large
  initial imports will upload a pack in resumable pieces.

## Deliverable

A recorded run of the full journey, the failure test results, the measurements,
and a short list of observed limitations. At the review we use those results to
choose what to build next.
