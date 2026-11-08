# GitHub mirror

Litegit is authoritative. The mirror sends the selected heads and tags to GitHub
after committed Git pushes, agent API commits, and restore/recovery release.
GitHub hosts PR review and Actions. Merge by pushing the reviewed result to
Litegit `main`; normal GitHub branch rules still apply to the mirror credential.
No GitHub API, webhook receiver, or local Git executable runs in a Worker.

## Configuration

Admin bearer authentication is required on `/api/v1/repos/{id}/mirror`:

- `PUT` saves `{ "url": "https://github.com/owner/repo.git", "refs": ["refs/heads/*", "refs/tags/*"] }` and returns status.
- `GET` returns configuration and delivery status, including when disabled.
- `DELETE` returns 204 and disables future deliveries. It leaves target refs
  intact. A push already accepted by the target can still finish.

Only those two scopes are supported; either or both may be selected. Within the
selected scopes, the target becomes exactly equal to Litegit, including forced
updates and deletions. Other target refs are untouched. Restrict GitHub write
access to the mirror identity; direct GitHub writes are not imported into Litegit.
Concurrent writes to the same target from multiple source repos are unsupported.

The URL must be an exact HTTPS GitHub `.git` URL without credentials, query,
fragment, custom port, or encoded path. HTTP redirects are rejected. In explicit
`ENVIRONMENT=dev` only, `GITHUB_MIRROR_TEST_URL` can allow one exact fixture URL.
Both Workers must have that trusted var. Production ignores it.

Set `GITHUB_MIRROR_TOKEN` on the private background Worker. It is a fine-grained
PAT scoped to the mirror repository, used as the HTTP Basic password with user
`x-access-token`. Give it Contents read/write and Workflows write when mirroring
`.github/workflows` changes. Allow the mirror identity to perform the intended
updates under branch protection/rulesets, including force updates if required.
See GitHub's [PAT guide](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)
and [repository permission reference](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens).

The existing two-Worker deploy script accepts the optional PAT in its secrets
JSON and filters it into the private Worker only. It never gives the PAT to the
public Worker. Without it, delivery reports `mirror_credential_missing`; existing
repositories and compaction still work. Local `mise run dev` reads the ignored
`worker/.dev.vars` and applies the same role filtering. Never put credentials in
the mirror URL, API body, committed config, or shell command arguments.

The SDK exposes `configureMirror(id, config)`, `mirror(id)`, and
`deleteMirror(id)`. The OpenAPI schema describes the response.

## Delivery and recovery

Repository migration 8 adds `mirror_state`. The ref transaction records its
desired version before returning success. A two-second alarm coalesces bursts.
The alarm shares its earliest deadline with compaction and calls the private
Worker's `mirror(repoId)` RPC. Git transport and pack generation run there, never
in the Repository DO. Private Worker admission is shared with compaction.

RepositoryAuth's independent `mirror_authority` table stores configuration and
the exclusive delivery lease outside PITR. A new restore generation invalidates
old delivery status and reconciles the restored refs. Config changes have their
own epoch. Callbacks from an old epoch/session cannot acknowledge a new one.

The client reads the target's receive-pack advertisement, computes old/new ref
commands, and requests `report-status` plus `side-band-64k` and `atomic` when
offered. Updates use the advertised old OID as a compare-and-swap. An uncertain
POST is retried by rediscovering refs, never by blindly resending its body.
Targets without atomic support may accept a subset; retry reconciles the rest.
This follows Git's [HTTP](https://git-scm.com/docs/gitprotocol-http),
[pack protocol](https://git-scm.com/docs/gitprotocol-pack), and
[capability](https://git-scm.com/docs/gitprotocol-capabilities) specifications.

The existing Rust PackGenerator receives changed nonzero tips as wants and target
tips present in Litegit's object table as haves. The resulting pack has no thin
delta bases. Compressed entries stream through the existing coalescing S3 reader
to the HTTP request with backpressure. Delete-only deliveries send no pack.

Limits: 4,096 advertised/source refs, 1,024 updates per delivery, 1 MiB command
section, 2 MiB advertisement/status, 100,000 objects, two concurrent range reads,
4 MiB read cache, and a checked 64 MiB Wasm ceiling. Core live data and metadata
budgets are 32 MiB and 16 MiB. At most 3,000 logical host calls reserve room for
S3 retries and control RPCs within the 10,000-subrequest budget. The overall
five-minute timeout cancels and drains reads before releasing pack pins. A
15-minute durable lease prevents overlap across retries or isolate loss.

After the durability branch is integrated, every object lookup pins its source
pack through `pinDurabilityPacks("mirror:<run-id>", ids)` before returning ranges.
Completion releases pins only after all I/O is closed. Expired crash leases reap
pins even if the mirror was disabled. The mirror-only branch has no GC; the same
hooks activate automatically when the durability methods are present.

Failures back off from two seconds to five minutes. The status contains
`desired_ref_version`, `last_mirrored_ref_version`, `lag`, `state`, `last_error`,
`next_retry_at`, `last_attempt_at`, and per-ref results. Lag is a version distance,
not a count of missed commits; it is null until a confirmed delivery and after
restore. A running delivery's next retry time is its lease recovery deadline.
Remote error bodies, hook messages, progress text, and credentials are never
logged or returned. Failures use stable `mirror_*` codes. Protected-ref rejection
keeps a visible lag until the GitHub policy is corrected.

## Acceptance checks

```sh
mise run e2e:mirror -- --target local
mise run e2e -- --target local
mise run e2e:journey -- --target local
```

Local E2E starts an authenticated `git http-backend` fixture, isolated Git config,
S3, and both Workers. It verifies initial branches and annotated tags, streamed
packs, strict clone fsck, scoped/delete-only delivery, incremental/forced refs,
per-ref rejection, API commits, outage recovery across a Worker restart, early
HTTP cancellation, credential recovery, a held-response race, restore to before
mirror setup, and disabling the mirror.
No real GitHub repository is contacted.

Remote E2E uses the usual Worker/S3 variables plus `E2E_MIRROR_URL` and
`E2E_MIRROR_TOKEN` for direct Git verification. The background Worker must already
have the matching `GITHUB_MIRROR_TOKEN`. Use an empty, disposable target, never
the real source or production mirror. GitHub URLs work directly; another host
needs the explicit dev URL var on both Workers. Outage, credential, early
response, ref-policy, barrier, and checkpoint cases are honestly skipped remotely. The suite disables
its mirror at the end and leaves the throwaway target's refs for inspection.

## Integration with durability

Migration 8 is reserved for the mirror; durability uses 7. Missing schema versions
are applied individually so these branches can merge in either order. When
merging durability's `durableMutation` wrapper, run the mirror `changed` hook
after its final monotonic `ref_version` stamp, inside the same transaction, for
actual ref changes only. Compaction-only stamps must not enqueue a mirror run.
Keep the restore/recovery hook after the restored state receives its new stamp.
Keep the private Worker's durability binding when combining config generators.
