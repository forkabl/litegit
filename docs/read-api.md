# Read API Worker boundary

The [contract](contract-read-api.md) is implemented in `worker/src/read-api/`.
Repository read/write tokens and admin credentials use the existing auth path;
another repository's token is rejected before object access. Missing revision
parameters never default to HEAD. Short refs follow Git's disambiguation order
(tags before heads), and annotated tags peel to commits. Explicit HEAD resolves
the repository's HEAD symref. Arbitrary revision expressions are not accepted.

Commit metadata and tree listings use the existing ObjectReader protocol. Tree
walks preserve stored Git order, include directories in recursive results, and
stop at 10,000 entries. Blob sizes are gathered in batches without retaining all
file contents. Submodule objects are never fetched, and symlinks are not followed.
Tree paths must be UTF-8; commit messages use replacement decoding.

## Rust boundary

The adapter expects this wasm-bindgen export from `read-core`:

```ts
new ReadSession(queryJson: string, limitsJson?: string, cursor?: Uint8Array);
next_event(): string;
provide_lookup(rowsJson: string): void;
provide_ranges(bytes: Uint8Array): void;
take_cursor(): Uint8Array;
free(): void;
inspect_history_cursor(bytes: Uint8Array): string;
```

Events are lookup/ranges requests, or
`{kind: "done", result, summary, work, cursor_size}`. The host supplies DO
locations and coalesced S3 ranges through the existing PackReadHost. It checks
reply lengths, frees each session, and aborts/drains storage work before returning.
No request data or I/O handles are kept in module globals.

The Worker sends resolved object IDs in these queries:

- `{op: "history", oid, repo, rev, path?, limit}` plus separate cursor bytes.
- `{op: "compare", base, head, path?, patch}`.
- `{op: "merge_base", a, b}`.

This branch deliberately does not modify `core/` source. Until the read-core
exports are merged and built, history, compare and merge-base return stable
501 `not_implemented`; single commits and trees remain usable. The adapter was
checked with generated artifacts from read-core `14fcac2` and opus's read API
fixtures from `a40cdc7`, without including either branch's source changes here.

## Caching and cursors

Successful OID-only requests return
`Cache-Control: private, max-age=31536000, immutable` and `Vary: Authorization`.
Named refs and errors use no-store. History pages that use or return a hosted
cursor also use no-store: a one-hour token cannot live in a year-long cached page.
The outer API handler supplies no-store only when a handler has not set a policy.

Core state up to 1,536 bytes is base64url encoded and authenticated with a
domain-prefixed HMAC using the admin secret. Rotating that secret invalidates
inline cursors. Larger state receives a random token in Repository SQLite.
Both forms bind repo ID, the original rev string, path, and resolved commit;
the core binding is inspected again before resumption. A moved/deleted branch,
tampered token or mismatched binding returns `400 invalid_cursor`.

SQL migration 9 adds `read_cursors` and chunked BLOB storage. Accepted hosted
states expire after one hour. The existing Repository alarm prunes expired
states and preserves the earliest compaction/mirror/cursor deadline. Reads also
prune expired records. Cache writes do not move refs, stamp versions, or schedule
snapshots. JSON dev restore images discard this derived binary cache; real PITR
restores SQLite and normal expiry/binding checks apply.

## Bounds and errors

| Bound | Value |
| --- | ---: |
| Response JSON, checked before stringify | 8 MiB |
| Retained tree traversal bytes | 16 MiB |
| Fallback object-reader tracked memory | 32 MiB |
| Analytical core tracked memory / metadata | 56 MiB / 16 MiB |
| Sampled Wasm linear-memory ceiling | 64 MiB |
| Host range cache / concurrency | 4 MiB / 2 |
| Storage and lookup request budget, including retries | 8,000 plus a bounded in-flight retry batch |
| Read deadline | 60 seconds |
| Cursor state | 2 MiB |
| Hosted cursor capacity per repository | 128 states / 64 MiB, no eviction before expiry |

Stored-pack offsets allow up to 2 GiB minus one, independently of the ingress
body limit. Reader object-count allocation is bounded by the repository's live
object count. The core enforces the contract's graph/diff limits; the HTTP layer
also enforces file, changed-line and patch-byte caps before serialization.
Size/work failures return 422 `too_large` with a stable `limit` name. Storage or
corrupt-object failures return a generic 502, never raw object/backend messages.

Analytical reads take exclusive admission in the public Worker against each
other and existing ingest, commit-building, object-reading and pack-generation
requests. Busy admission returns 503 `core_busy` with Retry-After 1. Leases last
through response EOF/cancellation. Metadata/auth/health routes stay available.
Existing write-to-write concurrency is unchanged; this is not a stage 5 load or
fragmentation proof. Private background jobs retain their separate admission.

## SDK

New methods use the HTTP query names directly:

```ts
await client.getCommit(repoId, oid);
await client.log(repoId, { rev: "main", path: "src", limit: 30, cursor });
await client.tree(repoId, { rev: oid, path: "src", recursive: true });
await client.compare(repoId, { base: "main", head: "feature", patch: true });
await client.mergeBase(repoId, { a: "main", b: "feature" });
for await (const commit of client.logIterator(repoId, { rev: "main" })) {
  // Consume each commit. logPages() yields complete pages instead.
}
```

`commit(repoId, input)` still writes. Iterators follow empty work-limited pages,
preserve the original rev/path binding, and reject a non-advancing cursor. A
branch move is surfaced rather than silently mixing histories. New read calls
use a 90-second per-attempt timeout and at most three attempts for transport
failure or busy admission. Other HTTP errors, including invalid_cursor, are not
retried. Existing write behavior is unchanged.

The reference behavior comes from Git's [revision syntax](https://git-scm.com/docs/gitrevisions),
[tree listing](https://git-scm.com/docs/git-ls-tree),
[history simplification](https://git-scm.com/docs/git-log), and
[diff format](https://git-scm.com/docs/git-diff) specifications.

## Validation

- `mise run sdk:generate` and `mise run check`: pass.
- Existing `mise run e2e -- --target local`: 129 passed, zero failures, one
  remote-only PITR skip, using this branch's own core build.
- Opus's real-Git read checks (`read-e2e` at `a40cdc7`) with generated Wasm from
  `read-core` at `14fcac2`: 14 passed including cleanup, SDK iterator checks, and
  an additional hosted-cursor round trip/binding/cache/expiry-alarm check. These
  integration inputs were temporary; no Rust or E2E-branch source is included here.

CLI read commands are deferred: its current configuration assumes an admin
credential, so a read-token interface deserves a separate change. No unit tests,
deployment, or branch push was performed.
