# Dogfood durability: GC and bucket recovery

Repository migration 7 adds write reservations and bounded recovery staging.
`RepositoryDurability` is a new SQLite Durable Object, migration `v3-durability`,
paired with Repository by its object ID. Like RepositoryAuth, it lives outside
Repository PITR. It owns retirement clocks, monotonic state versions, pins,
maintenance jobs, and its own alarm; the existing compaction/mirror alarm is
independent. The private background Worker's new `durability` RPC shares its
resource admission with compaction. No public internal endpoint or admin token
is used by background dispatch. Alarm retries are idempotent; Cloudflare runs
[one alarm handler per object at a time](https://developers.cloudflare.com/durable-objects/api/alarms/#alarm),
while foreground RPCs can interleave with it.

## Garbage collection

- First run is due a day after repository creation, then daily. A run scans at
  most two S3 pages of 512 objects under `repos/<id>/packs/`; its continuation
  cursor is durable. Four pack IDs form a delete batch. Each member of a pack/
  idx pair must be old enough, including pairs straddling a listing page. All
  responses are consumed or cancelled through the existing S3 connection budget.
- A registered pack becomes eligible only 31 days after it was last unregistered
  or retired. These timestamps are outside PITR. Re-registering clears the clock;
  a later retirement starts it again. If recording a retirement was interrupted,
  the next snapshot/GC observes it and starts a later, conservative clock.
- On first rollout, unknown files receive an additional bootstrap grace from
  ledger initialization. Existing retired registrations without a timestamp
  start their clock on first GC observation; their old LastModified is never
  treated as the retirement time. This intentionally delays initial reclamation.
- Never-registered outputs, including losing pushes, use bucket LastModified.
  Completed abandoned compaction outputs are also retained for the grace period.
  Incomplete/invalid upload cleanup and multipart abort are unchanged.
- Retained snapshots and explicit reader pins exclude packs from collection.
  The Repository rechecks current live registrations and its clone marker just
  before each batch. Registration reserves/protects new IDs before its SQL commit;
  pins or registration of a deleting/deleted ID fail closed.
- A durable GC gate in RepositoryAuth blocks starting PITR or bucket recovery
  while a GC job has outstanding deletion work. Ordinary pushes still proceed.
  Delete intents survive invocation loss; retries finish the same idempotent
  deletes. If Repository metadata disappears mid-job, only an already-authorized delete
  batch resumes before releasing the recovery gate. The gate has no unsafe time expiry. A storage outage can therefore
  defer restore until GC successfully resumes. A finished job's leftover gate
  is released on retry or before restore/recovery begins.
- Latest plus one snapshot per UTC day within the last 31 days is retained.
  Obsolete snapshot objects are deleted before their pins are removed, at most
  32 per run/publication. Keep 32 finished durability jobs and 32 completed recovery operation receipts; active jobs remain.
  Old deletion tombstones, abandoned reservations, and unused retired pack rows
  are reaped. Live object contents are not pruned from live packs: this is file
  GC, not Git's unreachable-object pruning.

## Ref snapshots and recovery point

State changes reserve a monotonic version outside PITR before committing refs or
pack registration. A short-lived SQL write intent and a version CAS fence an
interrupted or reordered reservation. Snapshot export refuses in-flight writers.
A barrier captured before export means acknowledging an old snapshot cannot
clear a newer mutation's dirty flag. Compaction and restore release also advance
the state version, so a snapshot name is never reused after a pack swap or PITR.

`repos/<id>/snapshots/<ref_version>.json` contains format version 1, repository,
ref_version, generation, created_at, HEAD, refs and the entire live pack set
(keys, indexes, sizes, counts). It contains no tokens. The latest state is
exported about five seconds after the first pending change; later changes
coalesce without pushing out that deadline. Published versions are immutable.

RPO is the latest successfully published snapshot: normally a few seconds of
ref changes. It is asynchronous, not a promise of zero data loss. Private Worker
admission can add a 30-second retry and storage failures retry after 60 seconds;
prolonged failure increases the recovery gap. Missing metadata suspends export
until recovery; it never publishes an empty replacement or leaves a retry job
permanently blocking recovery. `latestSnapshot` and the job error
are observable via the admin endpoint. RPO does not rely on continuous traffic.
The packs of every retained snapshot stay pinned, even if a newer state retires
them. PITR still covers its independent 30-day window.

Recovery discovers the highest numeric snapshot from S3 listing, not an in-memory
or ledger latest pointer. Under the authorization object's durable generation/
restore fence, it verifies and re-indexes every listed pack with the same core as
`rebuild-objects`, requires byte-identical stored indexes, stages rows in batches
of 500, and atomically replaces repository metadata. Every ref must name an
existing object; branch targets must be commits and tags must peel. Failure
preserves the previous metadata transaction. Authorization state, token grants,
revocations and expirations stay in RepositoryAuth. Recovery then gets a fresh
monotonic version; it initially uses generated fetch packs until another
compaction attests a stored clone pack.

Bounds: snapshots are at most 4 MiB, 16,000 refs and 1,024 packs. Recovery discovers
at most four listing pages and admits at most 200,000 total input object rows.
It holds only one pack's index rows at a time, staging 500 rows per RPC. Source
packs remain immutable. Recovery restores refs/HEAD/object locations, not old
API idempotency receipts or maintenance jobs. Preserve RepositoryAuth and
RepositoryDurability namespaces: the bucket snapshot does not contain secrets,
revocations or historical retirement clocks.

## Admin operations and verification

All endpoints require the admin bearer token, return no-store JSON, and schedule
heavy work in the private Worker. POST returns 202 `{job}`; GET on the same path,
optionally `?job=<id>`, returns `{job, latestSnapshot, retainedJobs, cursor}`.
Snapshot records and their pins are prepared atomically. Recovery writes an
installation receipt in the metadata transaction; uncertain install/release
replies retry the same job and release its reader pins before acknowledging it.
Jobs report queued/running/pending/complete/failed, a bounded error and a result
report. Pending GC is resumed by repeating POST. A busy different maintenance
kind returns 409. Failed recovery is terminal; repeating POST starts a new job.

| Endpoint | Action/result |
| --- | --- |
| `/api/v1/repos/{id}/admin/gc` | Scan/delete eligible pack pairs; deleted/scanned/pruned/S3 request counts and whether another page remains |
| `/api/v1/repos/{id}/admin/snapshot` | Force an export; snapshot version, pack count and pruning count |
| `/api/v1/repos/{id}/admin/recover` | Recover even if Repository metadata is absent; recovered version, pack and object counts |

No body is needed. Only with `ENVIRONMENT=dev`, GC accepts `{now: <epoch-ms>}`
to simulate grace-period aging. Admin-authenticated dev hooks can wipe Repository
metadata or re-register a retired pack; no hook touches RepositoryAuth or its
namespace. The production profile cannot enable these by request.

```sh
mise run check
mise run e2e:durability -- --target local
mise run e2e -- --target local
mise run e2e:journey -- --target local
```

The durability group exercises real Git pushes/clones/fsck and signed S3 I/O:
automatic publication without a foreground trigger, API/ref-only mutations,
31-day aging, legacy retirement backfill, orphan pairs, snapshot-pinned compaction inputs, live clone
protection, a push plus re-registration during GC, lost DELETE acknowledgement
with a restore attempt, invalid-snapshot rollback, metadata wipe and bucket-only
recovery with token preservation, lost install/completion replies with pin cleanup, and
bounded history/jobs.

For the first rollout of the new namespace, use the existing deploy task's
`--bootstrap` option (main without service binding, private Worker, then main
with the binding). The private Worker's new external DO binding needs the main
Worker's new namespace to exist first. A normal subsequent rollout remains
private Worker then main. Coordinate the production profile with the other
agents; no production deployment was performed by this change.

Remote verification after integration: run durability plus the full suite and
journey on litegit-dev; verify the new migration/bindings and private RPC path,
R2 ListObjectsV2 continuation/pair HEAD behavior, alarm retries across a Worker
restart, actual PITR after compaction (retirement clocks must not rewind), and
snapshot publication without another foreground request. The new E2E fixtures
use virtual aging; do not configure bucket lifecycle rules to expire pack files
by LastModified, which would bypass live-registration and pin checks.

## Local results

| Gate | Result |
| --- | --- |
| `mise run check` | Pass: Rust, formatting/lint, Worker types, OpenAPI and SDK drift/build |
| `mise run e2e:durability -- --target local` | 10/10, 27.7 seconds |
| `mise run e2e -- --target local` | 98/98, 223.9 seconds |
| `mise run e2e:journey -- --target local` | 9/9, 11.8 seconds |

No unit tests were added. No remote or production deployment was performed.
