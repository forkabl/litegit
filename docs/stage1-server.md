# Stage 1 server foundation

Routes follow [the contract](contract-stage1.md). Admin API calls use Bearer auth;
Git calls use Basic auth with any username and the admin token as the password.
The diagnostic routes remain available with Bearer auth.

Repository creation is explicit. Diagnostic KV access and lookups of unknown
repository IDs do not create a Git repository. SQLite schema migrations are
recorded in `schema_migrations`, independently of Wrangler class migrations.
`commitPush(packMeta, objectRows, refUpdates)` checks expected old OIDs,
connectivity, branch target types, and ref namespace conflicts before writing.
Pack registration, object locations, and all ref changes share one synchronous
SQLite transaction. A rejected push changes none of them.

## Pack boundaries

The interfaces live in `worker/src/git/pack.ts`:

```ts
interface PackIngest {
  ingest(stream: ReadableStream<Uint8Array>): Promise<IngestedPack>;
}
interface IngestedPack {
  packId: string | null;
  objects: ObjectRow[];
  size: number;
}
interface PackSource {
  generate(
    wants: readonly string[],
    haves: readonly string[],
  ): Promise<ReadableStream<Uint8Array>>;
}
```

`S3PackIngest(repoId, env, ctx)` adapts `ingestPack` in `worker/src/pack-ingest.ts`,
the single pack ingest path, which also backs the `/_diag/packs/` route. An empty
stream is a delete-only push and stores nothing. Otherwise the Rust core indexes
each chunk while it uploads, resolves deltas from S3 range reads, and writes idx v2
bytes. A generated UUID names the immutable pair
`repos/<repo-id>/packs/<pack-id>.pack` and `.idx`. Failed ingest schedules
deletion of both files. Packs left by a rejected ref transaction remain
unregistered and invisible, pending the planned garbage collector.

`ObjectRow` has `oid`, `offset` and `endOffset` (entry start and end, as byte
offsets from the pack start), `type` (`commit`, `tree`, `blob`, or `tag`), and an
optional `tagTarget`. The core exports the idx, summary counts, and a compact pack-order logical type
vector (bit 7 marks a stored delta). `ingestPack` reads OIDs and offsets from the
idx it produced; each entry ends where the next begins, or at pack size minus
the 20-byte trailer. Types come directly from the validated Rust delta graph,
which avoids a second header scan.
For a non-deltified annotated tag, the tag's `object` line gives `tagTarget`.

`commitPush` fully peels annotated tags through new rows and stored objects and
stores `peeled_oid` in the same transaction as the pack, objects, and refs, so
advertisements can include `^{}`. A ref may not point to a tag whose chain cannot
be peeled, which today includes deltified tags. The DO checks that every new ref
target is present in the new pack or its object table, and that branch targets
are commits.

`PackSource` receives unique wants and known common commit OIDs. It must stream a
self-contained pack. `S3PackSource` in `worker/src/git/pack-source.ts` drives the
Rust `PackGenerator`: lookup events use repository-scoped batched SQL RPCs;
range events use an 8 MiB cache of coalesced S3 reads, at most 2 MiB per GET and
six concurrent GETs. Replies preserve the core's requested order and exact byte
length. Each stream owns its generator/cache and frees them on completion,
failure or cancellation. Backpressure advances the core only as chunks are read.
The repository's live object count bounds generator metadata allocation.

Upload-pack wraps raw output in side-band-64k only when negotiated, emits band-2
progress unless `no-progress` is selected, and reports late stream failures on
band 3. Without sideband, a late failure errors the stream so Git cannot accept
a partial pack. HTTP errors use the shared JSON error shape; Git protocol errors
use pkt-line `ERR` framing. The single ingest path and token/restore/rebuild
behavior are preserved.

## Protocol behavior

- Receive-pack advertises exactly `report-status delete-refs ofs-delta no-thin
  side-band-64k quiet agent=litegit/0`. Its status report is side-banded only when
  requested. Delete-only requests contain no pack; create/update requests must
  contain one, even when the encoded pack has zero objects.
- Upload-pack advertises `multi_ack_detailed side-band-64k ofs-delta no-progress
  agent=litegit/0` plus `symref=HEAD:refs/heads/main`. Protocol 1 requests receive
  its version line; requests for version 2 fall back to v0. No thin packs,
  shallow requests, filters, or unadvertised wants are accepted.
- Negotiation is stateless. Common commits get `ACK ... common` in detailed mode;
  otherwise only the first common commit is acknowledged. The server waits for
  `done`, without claiming early graph readiness or advertising `no-done`.
- Ref names are valid full `refs/...` names encoded as UTF-8, capped at 1024 bytes.
  Commands are capped at 1 MiB, pushes at 1024 ref updates, and negotiation lists
  at 16384 wants or haves. pkt-line length is at most 65520 bytes including its
  prefix; side-band payloads reserve another byte for the channel. V2 delimiter
  packets, truncated packets, unknown capabilities, and malformed commands fail
  explicitly.

Git specifications:
[HTTP](https://git-scm.com/docs/gitprotocol-http),
[pack protocol](https://git-scm.com/docs/gitprotocol-pack),
[capabilities](https://git-scm.com/docs/gitprotocol-capabilities),
[common framing](https://git-scm.com/docs/gitprotocol-common).
