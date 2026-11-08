# Dogfood integration results

Integrated on 2026-11-08 from `040f112`, in the requested order:

| Branch tip | Merge commit |
| --- | --- |
| Durability `dedbf01` | `b881c5d` |
| Mirror `f992e53` | `b345fdb` |
| Production tooling `933a3f8` | `80a8efa` |

Conflicts were in the task list, private Worker entrypoint, Repository restore
tables, and deployment/configuration scripts. Both sides' behavior is retained.

## Integration decisions

- SQL migrations 7 and 8 are applied individually. Class migration
  `v3-durability` joins the existing Repository and RepositoryAuth migrations.
- `durableMutation` records mirror ref changes after installing its final
  monotonic version, inside the same transaction. Git pushes and committed API
  updates request that hook; compaction-only stamps do not. Restore/recovery
  schedules reconciliation after its new stamp.
- Mirror reads always use the durability pin methods. Pin release waits for
  lookup/pin RPCs and S3 reads to finish or cancel.
- One private entrypoint handles compaction, durability, and mirroring with
  shared resource admission. Both profiles derive its external Repository and
  RepositoryDurability bindings from the public Worker's name.
- `--bootstrap` deploys the public classes before the private script binds them,
  then restores the public service binding. It is required for the first rollout
  of the new namespace. No existing namespace or repository was deleted.
- `GITHUB_MIRROR_TOKEN` is optional and routed only to the private Worker.
  Production rejects dev mode and the dev-only `--mirror-test-url` option.
  Plans list every binding, migration, secret key name, and observability setting.
  Production-mode configurations enable logs and sampled traces on both scripts.
- The recovery and mirror-lag sections of [the runbook](dogfood.md) link the
  detailed [durability](dogfood-durability.md) and [mirror](dogfood-mirror.md)
  contracts. Secret-file examples read values from the environment rather than
  passing them as process arguments.

## Verification

| Gate | Local | litegit-dev |
| --- | --- | --- |
| `mise run check` | Pass | n/a |
| Full E2E | 114 pass, 1 skip | 98 pass, 14 skips |
| `e2e:mirror` | 14 pass | 8 pass, 6 skips |
| `e2e:durability` | 10 pass | 10 pass |
| `e2e:dogfood` | 3 pass, 1 skip | 4 pass |
| `e2e:journey` | 9 pass | 9 pass |
| Smoke | 6 pass in production mode | 6 pass in dev mode |
| Deployment-profile CLI plans | Pass for dev and prod | Dev plan used for rollout |

All final gates have zero failures. The local smoke wrapper additionally executes real
snapshot and GC jobs with dev hooks disabled. The new inspection/restart hooks
require dev mode in the HTTP route and both Durable Object methods; production
smoke verifies they return 404. These are E2E checks, not new unit tests.

Local skips are the actual platform PITR drill. Remote skips are eight existing
local-only security simulations and six mirror fixture controls: ref rejection,
outage/restart, early response, wrong credentials, held-response race, and
checkpoint restore. Those mirror cases pass locally.

### R2 and restart evidence

- GC scanned 1,024 objects in its first bounded run and four in the continuation
  run, using 1,028 and five S3 requests. A pack/index pair straddled a page boundary;
  refreshing the missing counterpart prevented premature deletion. After virtual
  aging it was collected, while the live repository still cloned and passed fsck.
- A lost DELETE acknowledgement left a pending job and its gate durable. The
  ledger was aborted and a new in-memory session was confirmed. Its alarm
  completed the same job without a retry POST; the first remote probe finished
  about 61 seconds after the restart.
- Actual Cloudflare PITR restored a repository after compaction. The test verified
  a new Repository session, an increasing outside-PITR sequence, unchanged older
  retirement timestamps, protection of a freshly retired post-restore pack, and
  a clean restored clone. GC aging uses the dev clock override; PITR itself uses
  the real remote history service.

The focused remote dogfood run repeated these checks successfully. No lifecycle
rule was added to expire packs by LastModified.

### Deployment and cleanup

Only `litegit-dev` and `litegit-dev-compaction` were deployed, using the dev
profile, `--bootstrap`, and `--environment dev`. Secrets came from the workspace
mise environment, through fresh mode-0600 JSON files removed immediately after
each deployment. The remote mirror target was an authenticated `git http-backend`
behind a temporary Cloudflare tunnel. Its public error bodies never reflected
credentials. No real GitHub repository was changed.

After verification, a normal dev rollout removed the temporary target URL. The
temporary mirror secret was deleted from the private Worker. Live secret metadata
confirmed that neither script retains it and only the public script has the admin
token. Then the remote
journey and smoke ran successfully. The tunnel and its local repository were
removed. No production deployment, production migration, or Git push of this
branch was performed. GitHub-specific PAT permissions, rulesets, PR transitions,
and Actions behavior remain production setup checks.

Evidence logs are `/tmp/litegit-dogfood-final-*.log`. Local and remote journey
transcripts are under ignored `worker/.wrangler/journeys/`, with run IDs
`05b90a80-5a25-4060-83bc-5312dbd969d0` and
`a4ae7e2d-49ec-4234-b205-35ed21a5c0b5`.
