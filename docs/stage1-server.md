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
  idx: Uint8Array;
  size: number;
}
interface PackSource {
  generate(
    wants: readonly string[],
    haves: readonly string[],
  ): Promise<ReadableStream<Uint8Array>>;
}
type ReadPackRange = (offset: number, length: number) => Promise<Uint8Array>;
interface PackIndexer {
  push(chunk: Uint8Array): void;
  resolve(readRange: ReadPackRange): Promise<void>;
  finish(): { objects: ObjectRow[]; idx: Uint8Array };
  dispose(): void;
}
```

`S3PackIngest` takes a repo ID, S3 client, execution context, and optional indexer
factory. Without the factory it accepts only an empty stream (delete-only push)
and explicitly rejects any pack. Connect the Rust adapter at its construction
in `git/service.ts`; no Rust code is implemented here.

With an adapter, each input chunk is indexed and uploaded under the same
backpressure. A generated UUID names the immutable pair:
`repos/<repo-id>/packs/<pack-id>.pack` and `.idx`. After upload, `resolve` drives
the Rust second pass using S3 ranges of at most 5 MiB. `finish` returns verified
objects and idx v2 bytes, which are uploaded before refs can move. Failed ingest
schedules deletion of unregistered files. Packs left by a rejected ref transaction
remain unregistered and invisible, pending the planned garbage collector.

`ObjectRow` has `oid`, `offset` (byte offset from the pack start), and `type`
(`commit`, `tree`, `blob`, or `tag`). Annotated tag ref targets also need a verified
`peeledOid` naming the final non-tag object so advertisements can include `^{}`.
The core adapter must validate pack checksums, object hashes, and delta resolution;
the DO checks that every new ref target is present in the new pack or its object
table. Returned idx bytes must describe exactly those objects and offsets.

`PackSource` receives unique wants and known common commit OIDs. It must stream a
self-contained pack. Pack generation is deliberately unimplemented. Opening an
unavailable source returns a Git `ERR` before any pack data is sent.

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
