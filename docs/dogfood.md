# Dogfooding: Litegit hosts Litegit

Litegit's own repository lives on the production deployment. GitHub keeps a
read-only mirror for review and CI.

| Where | Role |
| --- | --- |
| Litegit (`litegit` Worker, bucket `litegit-prod`) | Source of truth. Every push goes here. |
| GitHub `forkabl/litegit` | Read-only mirror of every branch and tag. Pull requests, review, and Actions CI. |
| `litegit-dev` | Test environment. Never holds real work. |

A change goes: branch pushed to Litegit, mirrored to GitHub, PR and CI on GitHub,
then merged by pushing to Litegit `main`. GitHub marks the PR merged when its head
commit reaches `main` through the mirror. Never merge, commit, or push on GitHub:
the mirror overwrites GitHub with Litegit's refs.

Below, `LITEGIT_URL=https://litegit.arhmjn.workers.dev` and `litegit` is the
[admin CLI](../cli/README.md), configured once per shell:

```sh
mise run cli:build
export LITEGIT_URL=https://litegit.arhmjn.workers.dev
alias litegit="node $PWD/cli/dist/main.js --secrets-file /absolute/path/litegit-prod.env"
```

The secrets file is a mode 0600 dotenv file with `LITEGIT_PROD_ADMIN_TOKEN`;
`LITEGIT_ADMIN_TOKEN` in the environment works too. The CLI never takes or
prints the admin token.

## Production deployment

Deployments use profiles that pin both Worker names, the private service
binding, and the bucket:

| Profile | Workers | Bucket | `ENVIRONMENT` |
| --- | --- | --- | --- |
| `dev` | `litegit-dev`, `litegit-dev-compaction` | `litegit-dev` | `production`, or `dev` with `--environment dev` |
| `prod` | `litegit`, `litegit-compaction` | `litegit-prod` | Always `production`; `--environment dev` is refused |

Production-mode configurations enable Worker logs and sampled traces on both
scripts. The deployment plan includes these settings, every binding, and every
class migration.

The secrets file is a JSON object with the keys the Worker configs declare
(`ADMIN_TOKEN`, `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID`,
`S3_SECRET_ACCESS_KEY`). `S3_BUCKET` may be omitted: the profile sets it, and any
other value fails. The deploy also fails on a missing, empty, or unknown key, an
admin or monitor token under 32 bytes, equal admin/monitor tokens, a non-https endpoint, a relative path, a file inside
the repository, a symlink, or a mode other than 0600. Prod always needs the file,
so each deploy sets every secret. Each Worker receives only its own keys.

```sh
# One time: the bucket, with a backstop for abandoned multipart uploads.
npm exec --prefix worker -- wrangler r2 bucket create litegit-prod
npm exec --prefix worker -- wrangler r2 bucket lifecycle add litegit-prod abort-multipart --abort-multipart-days 1 -y
# R2 API token: Object Read & Write, litegit-prod only.

dir=$(mktemp -d) && chmod 700 "$dir"
LITEGIT_SECRETS_FILE="$dir/secrets.json" node --input-type=module <<'NODE'
import { writeFileSync } from "node:fs";
writeFileSync(process.env.LITEGIT_SECRETS_FILE, JSON.stringify({
  ADMIN_TOKEN: process.env.LITEGIT_PROD_ADMIN_TOKEN,
  S3_ENDPOINT: "https://<account_id>.r2.cloudflarestorage.com",
  S3_REGION: "auto",
  S3_ACCESS_KEY_ID: process.env.LITEGIT_PROD_R2_ACCESS_KEY_ID,
  S3_SECRET_ACCESS_KEY: process.env.LITEGIT_PROD_R2_SECRET_ACCESS_KEY,
  ...(process.env.MONITOR_TOKEN ? { MONITOR_TOKEN: process.env.MONITOR_TOKEN } : {}),
  ...(process.env.GITHUB_MIRROR_TOKEN ? { GITHUB_MIRROR_TOKEN: process.env.GITHUB_MIRROR_TOKEN } : {}),
}), { mode: 0o600, flag: "wx" });
NODE
mise run deploy -- --profile prod --secrets-file "$dir/secrets.json" --plan   # names, bindings, bucket, key names
mise run deploy -- --profile prod --secrets-file "$dir/secrets.json" --bootstrap   # first deploy only
rm -rf "$dir"
```

The first rollout of a new class, including `v3-durability`, also needs
`--bootstrap`: main creates the Repository, RepositoryAuth and RepositoryDurability
namespaces before the private Worker binds them. The private Worker handles
compaction, snapshots, GC, recovery and mirroring; it receives only storage
credentials and the optional `GITHUB_MIRROR_TOKEN`, never `ADMIN_TOKEN`.

Include `GITHUB_MIRROR_TOKEN` in the protected JSON to configure the mirror PAT.
It is optional for deployments without mirroring and is routed only to the private
Worker. A dev-only remote fixture can be pinned with `--mirror-test-url <https .git URL>`
alongside `--profile dev --environment dev`; production rejects this option.

Later deploys without new classes omit `--bootstrap`. The dev profile keeps existing secrets when
`--secrets-file` is omitted.

After every deploy, run the smoke check. It needs no dev hooks and creates
nothing: it checks the repository lookup, 401s without or with a wrong token on
the API, admin, and Git routes, and that `git ls-remote` matches the API refs.
With `ADMIN_TOKEN` set it also checks that dev hooks answer 404.

```sh
LITEGIT_TOKEN=<any token of the repo> mise run e2e:smoke -- --target "$LITEGIT_URL" --repo litegit
# Also clone and fsck:                                   ... --repo litegit --clone
# Fresh deployment: create a smoke-<time> repo, push, clone (needs ADMIN_TOKEN): --create
# Against litegit-dev deployed with --environment dev, add --dev-hooks.
```

## One-time setup

1. Create the repository and copy the full history from GitHub with a
   short-lived write token (see [Migration](#migration)), then revoke it:

   ```sh
   litegit repo create litegit
   LITEGIT_TOKEN=$(litegit token create litegit --access write --expires 1h) \
     mise run migrate -- --source git@github.com:forkabl/litegit.git --target "$LITEGIT_URL/litegit.git"
   litegit token list litegit && litegit token revoke litegit <id>
   ```

2. Mirror heads and tags to GitHub ([details](dogfood-mirror.md#configuration)):

   ```sh
   litegit mirror set litegit https://github.com/forkabl/litegit.git --refs heads,tags
   litegit mirror status litegit
   ```

3. Create your write token straight into the macOS keychain through Git's
   credential helper. Nothing secret is printed; if no helper stores it, the
   token is revoked and the command fails.

   ```sh
   git config --global credential.helper osxkeychain
   litegit token create litegit --access write --expires 90d --keychain
   ```

4. Point the checkout at Litegit and make GitHub fetch-only:

   ```sh
   git remote rename origin github
   git remote set-url --push github DISABLED
   git remote add origin "$LITEGIT_URL/litegit.git"
   git fetch origin && git branch -u origin/main main
   ```

## Daily commands

```sh
git switch -c my-change && git commit ...
git push -u origin my-change                  # the mirror copies it to GitHub
gh pr create --repo forkabl/litegit --head my-change
git push                                      # review fixes; CI reruns

# Merge: rebase and squash, let CI pass on that exact commit, then fast-forward main.
git fetch origin && git rebase origin/main
git reset --soft origin/main && git commit -m "Title (#N)"
git push --force-with-lease
git push origin my-change:main                # GitHub marks the PR merged
git push origin --delete my-change
```

Only a fast-forward of `main` to the PR head (or a merge commit containing it)
marks the PR merged. A squash made after CI ran is untested and leaves the PR open.

`litegit status litegit` shows refs, packs, the latest snapshot, mirror state
and lag, and the latest compaction, GC, snapshot, and recovery jobs on one
screen. Compaction, snapshots, and GC run automatically; `litegit compact`,
`snapshot`, and `gc` (with `--wait`) force them.

## Agents

Give each agent a short-lived write token limited to its branches:

```sh
LITEGIT_TOKEN=$(litegit token create litegit --access write --ref-prefix refs/heads/agent/ --expires 7d)
```

With Git, keep the token in the environment, never in a URL or `.git/config`:

```sh
git -c credential.helper= \
  -c credential.helper='!f() { echo username=agent; echo "password=$LITEGIT_TOKEN"; }; f' \
  clone "$LITEGIT_URL/litegit.git"
```

Without a checkout, use the [TypeScript SDK](../sdks/typescript) (or the
[API](../api/openapi.yaml)):

```ts
import { Litegit } from "@litegit/sdk";
const litegit = new Litegit({ baseUrl: process.env.LITEGIT_URL, token: process.env.LITEGIT_TOKEN });
const { refs } = await litegit.refs("litegit");
await litegit.commit("litegit", {
  idempotencyKey: crypto.randomUUID(), // reuse it when retrying a lost response
  branch: "agent/fix-typo",
  expectedHead: null, // or the current head; a stale head is a conflict, never an overwrite
  message: "Fix a typo",
  author: { name: "Agent", email: "agent@example.com" },
  changes: [{ op: "put", path: "README.md", content: "..." }],
});
```

Then open the PR on GitHub with `gh pr create --head agent/fix-typo` once the
branch appears there. Humans merge.

## Alerting

`GET /api/v1/health` accepts only a separate `MONITOR_TOKEN` bearer secret
(at least 32 UTF-8 bytes, different from ADMIN_TOKEN). Admin and repository
credentials get 401 here. The monitor credential gets 401 on every other route,
including Git, and on non-GET methods. An unset or short secret fails closed.
Unauthorized callers receive only the generic 401, before any storage/DO probes.
The response is no-store JSON: overall `ok`, `degraded` or `failing`, timestamp,
and checks with stable codes and scalar metrics. HTTP 200 means ok; HTTP 503
means degraded/failing. No tokens, mirror URLs, raw job errors or remote bodies
appear in reports. The SDK's `health()` method returns degraded/failing reports
as data when constructed with the monitor credential.

Checks are bounded: one S3 ListObjectsV2 read under `health/` (one key, 16 KiB,
three-second deadline, no writes), registry reachability, and up to four
concurrent per-repository RPCs within a 15-second collection budget. The RPC
checks Repository, RepositoryAuth and RepositoryDurability reachability, restore
fences, mirror delivery, snapshots, and the latest 32 retained compaction/GC/
snapshot jobs. A private Worker outage becomes visible through failed/stalled
jobs and lag; the endpoint does not run compaction or a GitHub write as a probe.

| Condition | Default status/threshold |
| --- | --- |
| R2/DO unreachable, missing repository or restore fence | Failing |
| Any enabled mirror's last error | Failing immediately, stable `mirror_*` error only |
| Mirror versions pending | Ok for 120 s, degraded above 120 s, failing above 900 s |
| Snapshot behind repository state | Same 120/900 s thresholds; an old but current snapshot stays ok |
| Latest job failed or retrying with error in last 24 h | Degraded; stalled queued/running/pending work above 900 s fails |
| A later successful job after a recent failure | Ok, with recent-failure count still reported |
| Empty registry | Degraded, so an unenrolled deployment cannot look green |
| Registry above the scan cap | Failing coverage check, never silent truncation; default cap 100 |

Thresholds are main Worker vars in `worker/wrangler.jsonc`:
`HEALTH_WARN_LAG_SECONDS=120`, `HEALTH_MIRROR_LAG_SECONDS=900`,
`HEALTH_SNAPSHOT_LAG_SECONDS=900`, `HEALTH_JOB_WINDOW_SECONDS=86400`,
`HEALTH_MAX_REPOS=100` (hard maximum 500). Change the source config and deploy
the desired profile. Mirror lag seconds track the oldest still-unmirrored change,
not the last retry time. Ref-version lag is a distance, not a commit count, and
is null until a confirmed delivery.

A small registry in the existing durability namespace records repo IDs on first
metadata/job activity or mirror configuration. It is outside Repository PITR
and has no public listing. Health does not list the bucket or Cloudflare account
to discover repositories. For existing idle repositories, enroll each once by
running `litegit status <repo>` with the configured admin CLI (or reading its
mirror status API). This also repairs enrollment if the registry was lost. Each
repo with snapshots/jobs is checked even if its mirror is disabled. Dev-only scoped health queries and two-minute fault fixtures
exist for E2E; production rejects scoped queries and has no fault endpoint.

One-time production setup, **after the orchestrator deploys this code**:

```sh
umask 077
LITEGIT_MONITOR_SETUP_DIR=$(mktemp -d)
# Keep this same value in your secret manager for future rotations/deploys.
openssl rand -hex 32 | tr -d '\n' > "$LITEGIT_MONITOR_SETUP_DIR/token"
# Only the public Worker gets this optional secret. This command deploys a version.
npm exec --prefix worker -- wrangler secret put MONITOR_TOKEN \
  --config worker/wrangler.jsonc --name litegit < "$LITEGIT_MONITOR_SETUP_DIR/token"
gh secret set LITEGIT_MONITOR_TOKEN --repo forkabl/litegit < "$LITEGIT_MONITOR_SETUP_DIR/token"
# Enroll the existing source repository; repeat for any other existing idle repo.
litegit status litegit > /dev/null
MONITOR_TOKEN="$(cat "$LITEGIT_MONITOR_SETUP_DIR/token")" node scripts/health-check.mjs
rm -rf "$LITEGIT_MONITOR_SETUP_DIR"
# Run these as the owner so scheduled failure notifications go to that account.
gh workflow disable health.yml --repo forkabl/litegit
gh workflow enable health.yml --repo forkabl/litegit
gh workflow run health.yml --repo forkabl/litegit
```

Prefer a protected header file or a secret-manager wrapper when invoking curl;
never paste a real token into command text, commit it, or enable shell tracing.
The deploy profiles accept optional MONITOR_TOKEN in the mode-0600 secrets JSON,
validate its length/distinctness, and send it to main only. Omission preserves
an existing deployed monitor secret. Do not replace required credentials with it.
See Cloudflare's [secret upload/preservation semantics](https://developers.cloudflare.com/workers/configuration/secrets/#upload-secrets-alongside-code).

`.github/workflows/health.yml` runs at minutes 17 and 47 and on manual dispatch,
never on pushes or PRs. It prints a short safe summary and fails for any non-ok
report, invalid response or transport failure. Ensure your GitHub notification
settings enable failed Actions emails; [scheduled notifications](https://docs.github.com/en/actions/concepts/workflows-and-actions/notifications-for-workflow-runs)
go to the account that created/last edited the cron schedule, or re-enabled the
workflow. The owner should disable/re-enable it once as shown above. These are GitHub's workflow notifications,
not a separate mail integration. [Scheduled Actions can be delayed](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule), so this is an
operational check rather than a strict 30-minute paging guarantee.

To rotate, generate a new value, set main's MONITOR_TOKEN and GitHub's
LITEGIT_MONITOR_TOKEN to that same value, update the secret manager/protected
future-deploy JSON, then run the workflow manually. No private Worker update is
needed. A check during the short rotation window can get 401.
To silence during planned maintenance, disable Production health under GitHub
Actions (or `gh workflow disable health.yml --repo forkabl/litegit`), then enable
it again with `gh workflow enable health.yml --repo forkabl/litegit` and dispatch
one run. Do not weaken auth or remove production repos to silence an alert.
Debug a repository with `litegit status <repo>` using admin credentials; it
combines refs, packs, snapshot freshness, mirror lag and maintenance jobs on one
screen. Use `litegit mirror status <repo>` for delivery details, and
`scripts/health-check.mjs` with MONITOR_TOKEN for the protected deployment report.
The monitor token cannot call the CLI's admin status endpoint. Inspect the admin
job APIs and Worker logs for further detail; no raw error text belongs in an alert.

## When the mirror lags or fails

Litegit keeps accepting pushes; only GitHub (PRs and CI) falls behind. Check:

```sh
litegit mirror status litegit   # state, lag, last attempt, next retry, error code
git ls-remote origin refs/heads/main; git ls-remote github refs/heads/main
```

A lag of a few seconds is normal. If GitHub stays behind, look up the error in
[mirror status, retry codes, and configuration](dogfood-mirror.md). After fixing
the cause, `litegit mirror disable litegit` followed by the same `mirror set`
resets the retry backoff and delivers within seconds; repeating only `mirror set`
keeps the backoff. Otherwise catch GitHub up from Litegit with your own GitHub
credentials. Litegit always wins:

```sh
tmp=$(mktemp -d) && git clone -q --bare "$LITEGIT_URL/litegit.git" "$tmp/l.git"
git -C "$tmp/l.git" push --force --prune https://github.com/forkabl/litegit.git \
  'refs/heads/*:refs/heads/*' 'refs/tags/*:refs/tags/*'
rm -rf "$tmp"
```

## Recovery

See [GC, ref snapshots, bucket recovery, and retention guarantees](dogfood-durability.md).
RepositoryAuth and RepositoryDurability live outside Repository PITR; preserve both
namespaces to keep authorization and retirement clocks intact.

| Problem | Action |
| --- | --- |
| Token lost or leaked | `litegit token list litegit`, `litegit token revoke litegit <id>`, then `litegit token create litegit --access write --expires 90d --keychain` replaces the stored credential. Revocation is immediate. |
| Bad commit on `main` | Prefer `git revert`. Otherwise `git push --force-with-lease origin <good>:main`; the mirror follows. |
| Refs damaged within 30 days | [Point-in-time restore](stage3-access.md#fenced-resumable-restore) of the repository; tokens are not rewound. |
| Repository metadata lost, bucket intact | `litegit recover litegit --yes --wait` restores the latest verified bucket snapshot under the durable fence. Preserve the auth and durability namespaces. |
| Object table inconsistent | `litegit rebuild-objects litegit` re-indexes live packs. |
| Deployment, bucket, or account lost | GitHub has every branch and tag: deploy, create a fresh repository, and run the [migration](#migration) with GitHub as the source. |

## Migration

`mise run migrate` copies every branch and tag into an empty repository in one
push, then verifies them against the source:

```sh
LITEGIT_TOKEN=<write token> mise run migrate -- \
  --source git@github.com:forkabl/litegit.git --target "$LITEGIT_URL/litegit.git"
```

It clones the source bare (heads and tags only, so not GitHub's `refs/pull/*`)
with your own Git credentials and checks the limits below before pushing. It
refuses a target that has other refs; rerunning against an already migrated
target only verifies. Verification requires identical refs from `ls-remote`,
`HEAD` on `main`, matching peeled tags, a fresh clone that passes
`git fsck --full --strict`, and the same reachable object set as the source.

## Known limits

- 8 MiB per object, so no file over 8 MiB; API commits carry at most 8 MiB of
  decoded content in total.
- About 100,000 objects per pushed pack, and per compacted pack.
- About 95 MiB per push: Cloudflare's edge rejects request bodies over about
  100 MB. Push large histories in several steps.
- At most 1,024 ref updates per push. `HEAD` is always `refs/heads/main`.
- No shallow or partial clone, LFS, SHA-256 repositories, or thin pushes.
  Protocol v2 requests fall back to v0.

## Health verification

| Gate | Result |
| --- | --- |
| `mise run check` | Pass, including OpenAPI/SDK generation drift, Worker types and the CLI build |
| `mise run e2e:health -- --target local` | 6/6, including absent/weak secrets and RPC deadline |
| `mise run e2e -- --target local` | 129 pass, 1 skip (real PITR needs the remote history service) |
| `mise run e2e:journey -- --target local` | 9/9 |
| Health group on `litegit-dev` with `ENVIRONMENT=dev` | 5/5 on real Workers and R2 |

The dev run used a fresh temporary monitor credential; production secrets and
GitHub Actions secrets were not changed. The scheduled workflow itself can run
only after its file reaches the GitHub default branch and the owner completes
the one-time setup above. No unit tests were added.
