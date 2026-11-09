# Litegit

Litegit is self-hosted Git over HTTPS, with an HTTP API and TypeScript SDK for
reading and committing without a checkout. Cloudflare Workers run the Rust/Wasm
Git core, Durable Objects hold metadata, and R2 (or another S3-compatible store)
holds the data. There is no persistent Git server to operate.

**Status: early, in production for our own repositories (dogfooding).** Litegit
hosts its own repository at `https://litegit.arhmjn.workers.dev/litegit.git`;
[forkabl/litegit on GitHub](https://github.com/forkabl/litegit) is a read-only
mirror for pull requests and CI. We do not yet recommend it for other teams:
[stage 5 scale and cost testing was skipped](docs/decisions/0002-poc-results.md),
and the [limits below](#limits) still apply.

```mermaid
flowchart TB
    Clients["Git clients and agents"] --> Public["Public Worker: litegit<br/>HTTP API, Git, Rust/Wasm"]
    Public <-->|RPC| Repo["Repository<br/>refs and object locations"]
    Public --> Auth["RepositoryAuth<br/>tokens and restore fence"]
    Repo --> Auth
    Repo --> Ledger["RepositoryDurability<br/>versions, snapshots and GC pins"]
    Repo -->|alarms / RPC| Private["Private Worker: litegit-compaction<br/>compaction, GC, snapshots and mirroring"]
    Ledger -->|alarms / RPC| Private
    Public <-->|S3 API| R2[("R2: packs, indexes and snapshots")]
    Private <-->|S3 API| R2
    Private -->|Git HTTPS| GitHub["GitHub mirror<br/>pull requests and CI"]
```

The three repository objects use SQLite. Authorization and retirement clocks
live outside the Repository object so restoring it cannot rewind them.

## Using a repository

### Token and keychain

Ask an operator for a **repository token**: read for clone/fetch, write for
pushes, optionally restricted to ref prefixes. Developers do not need the admin
token. Examples below use our `litegit` repository.

On macOS, store it in the keychain with these origin-specific settings. Elsewhere,
use your platform's secure [Git credential helper](https://git-scm.com/docs/git-credential).

```sh
export LITEGIT_URL=https://litegit.arhmjn.workers.dev
git config --global --replace-all credential."$LITEGIT_URL".helper ''
git config --global --add credential."$LITEGIT_URL".helper osxkeychain
git config --global credential."$LITEGIT_URL".username litegit
printf 'Litegit repository token: ' >&2
read -rs LITEGIT_TOKEN
printf '\n' >&2
printf 'url=%s/litegit.git\nusername=litegit\npassword=%s\n\n' \
  "$LITEGIT_URL" "$LITEGIT_TOKEN" | git credential approve
unset LITEGIT_TOKEN
```

Git uses HTTP Basic auth with any username. **If asked for a password, enter the
Litegit repository token, not your GitHub password.** Replace expired, revoked,
or wrong-repository tokens through the same storage step. A denied push may need
write access or a grant covering that ref.

### Remotes

For a new checkout:

```sh
git clone "$LITEGIT_URL/litegit.git"
cd litegit
git remote add github https://github.com/forkabl/litegit.git
git remote set-url --push github DISABLED
git config remote.pushDefault origin
```

For an existing GitHub checkout, instead run:

```sh
git remote rename origin github
git remote set-url --push github DISABLED
git remote add origin "$LITEGIT_URL/litegit.git"
git config remote.pushDefault origin
git fetch origin
git branch --set-upstream-to=origin/main main
```

`origin` is Litegit; `github` is fetch-only. **Never push or merge on GitHub**:
the mirror overwrites its selected heads and tags to match Litegit.

### Push, review, merge

Use GitHub's `gh` CLI with access to `forkabl/litegit` for PRs and CI:

```sh
git switch main
git pull --ff-only origin main
git switch -c my-change
# Edit files, then review and commit your changes.
git diff
git add --all
git commit -m "Describe the change"
git push --set-upstream origin my-change
```

Wait until the mirrored branch has the same commit as your local branch, then
open the PR:

```sh
git rev-parse HEAD
git ls-remote github refs/heads/my-change
gh pr create --repo forkabl/litegit --head my-change --base main
```

Before merging, update the branch on Litegit:

```sh
git fetch origin
git rebase origin/main
git push --force-with-lease origin my-change
```

Wait for the mirror again, and get approval and passing CI on **that exact
commit**. A maintainer then fast-forwards Litegit `main`:

```sh
gh pr checks my-change --repo forkabl/litegit --watch
git push origin my-change:main
git push origin --delete my-change
git switch main
git pull --ff-only origin main
```

If main moved, the push rejects: fetch and repeat the review/CI cycle. GitHub
marks the PR merged when its head reaches mirrored `main`. Rebase or squash
before the final CI run. See [daily operations](docs/dogfood.md#daily-commands).

## Agents: HTTP API and SDK

Export `LITEGIT_URL` (the Worker origin) and `LITEGIT_TOKEN` (a repository token)
in the agent environment. API calls use `Authorization: Bearer <token>`. Prefer short-lived write tokens limited to
`refs/heads/agent/`; prefixes restrict writes, not reads.

| Operation | HTTP interface |
| --- | --- |
| Read refs | `GET /api/v1/repos/{id}/refs` |
| Read file bytes | `GET /api/v1/repos/{id}/files?ref=main&path=README.md` |
| Commit changes | `POST /api/v1/repos/{id}/commits`, with `expected_head` in JSON and an `Idempotency-Key` header |
| Resolve a lost commit response | `GET /api/v1/repos/{id}/operations/{key}`, using the same token |

The [extended read API](docs/contract-read-api.md) adds commit metadata, paginated
history, trees, comparisons with renames/patches, and merge bases. See the
[Worker and SDK guide](docs/read-api.md) for cursor, caching, and build requirements.

Pass curl's bearer header through stdin:

```sh
printf 'header = "Authorization: Bearer %s"\n' "$LITEGIT_TOKEN" |
  curl --config - --fail-with-body "$LITEGIT_URL/api/v1/repos/litegit/refs"
printf 'header = "Authorization: Bearer %s"\n' "$LITEGIT_TOKEN" |
  curl --config - --fail-with-body --get "$LITEGIT_URL/api/v1/repos/litegit/files" \
    --data-urlencode ref=main --data-urlencode path=README.md
```

HTTP commits take `branch`, `expected_head`, `message`, `author`, and `changes`.
A put uses `{op: "put", path, content_base64}`; a delete uses `{op: "delete", path}`.
The [OpenAPI contract](api/openapi.yaml) defines the complete request and response.

Build the checked-in SDK with `mise run sdk:build`. First create an agent branch
from main using Git, or ask a developer to do so:

```sh
git fetch origin
git push origin origin/main:refs/heads/agent/example
```

Then use the [TypeScript SDK](sdks/typescript) from a script in the checkout root:

```ts
import { Litegit, type CommitInput } from "./sdks/typescript/dist/index.js";

const { LITEGIT_URL, LITEGIT_TOKEN } = process.env;
if (!LITEGIT_URL || !LITEGIT_TOKEN) {
  throw new Error("Set the URL and repository token");
}
const api = new Litegit({ baseUrl: LITEGIT_URL, token: LITEGIT_TOKEN });
const branch = "agent/example";
const { refs } = await api.refs("litegit");
const head = refs.find(ref => ref.name === `refs/heads/${branch}`)?.oid;
if (!head) throw new Error("Create the agent branch from main first");
const file = await api.readFile("litegit", { ref: head, path: "README.md" });
console.log(new TextDecoder().decode(file.bytes));

const input: CommitInput = {
  idempotencyKey: crypto.randomUUID(),
  branch,
  expectedHead: head,
  message: "Add an agent note",
  author: { name: "Agent", email: "agent@example.com" },
  changes: [
    { op: "put", path: "agent-note.txt", content: "Updated through the API.\n" },
  ],
};
// Persist input before sending; reuse it unchanged if the response is lost.
const result = await api.commit("litegit", input);
console.log(result.commit);
```

The SDK handles base64 and maps `expectedHead` / `idempotencyKey` to the HTTP
fields above. `expected_head: null` creates a new branch with no parent.

| Outcome | What to do |
| --- | --- |
| `201` | Commit created, or the original result replayed. |
| `409 conflict` / `ConflictError` | Read the new head, reconcile changes, and submit a new operation. The SDK exposes `currentHead`. |
| Lost response | Retry the same key and identical body, or call `api.operation("litegit", input.idempotencyKey)`. Keys are scoped to the token and repository. |
| `422 idempotency_key_reused` | The key was used with a different body. Do not change the body of a retry. |

Open a PR for the mirrored agent branch and use the same review/merge workflow.

## Operators

### Deploying

From a checkout, deploy with a profile that pins names, bindings, and the bucket:

| Profile | Public / private Workers | Bucket | Mode |
| --- | --- | --- | --- |
| `dev` | `litegit-dev` / `litegit-dev-compaction` | `litegit-dev` | `production` by default; `--environment dev` enables test hooks |
| `prod` | `litegit` / `litegit-compaction` | `litegit-prod` | Always `production`, with test hooks disabled |

Set `LITEGIT_SECRETS_FILE` to an absolute path outside the repository: a
mode-0600 **JSON** file owned by you, not a symlink. It needs `ADMIN_TOKEN`,
`S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID`, and `S3_SECRET_ACCESS_KEY`.
`S3_BUCKET` is optional but must match the profile. Use HTTPS and, for R2,
region `auto`. Unknown keys are rejected.

Optional secrets are `GITHUB_MIRROR_TOKEN` (private Worker only) and
`MONITOR_TOKEN` (public only). Admin and monitor tokens need at least 32 bytes
and must differ. Prod requires the file; omitted optional secrets are preserved.

```sh
: "${LITEGIT_SECRETS_FILE:?Set an absolute path to the prepared deployment JSON}"
mise run deploy -- --profile prod \
  --secrets-file "$LITEGIT_SECRETS_FILE" --plan
mise run deploy -- --profile prod \
  --secrets-file "$LITEGIT_SECRETS_FILE"
```

`--plan` validates without deploying. **Add `--bootstrap` on the first rollout
or when adding a Durable Object class**, so public namespaces exist before the
private Worker binds them. Test deployments use `--profile dev --environment dev`
and separate credentials. Follow [bucket setup, deployment and smoke checks](docs/dogfood.md#production-deployment).

### Admin CLI

Load `LITEGIT_ADMIN_TOKEN` from your secret manager, then configure the CLI:

```sh
mise run cli:build
alias litegit="node \"$PWD/cli/dist/main.js\""
export LITEGIT_URL=https://litegit.arhmjn.workers.dev
litegit --help
litegit status litegit
litegit repo show litegit
litegit token list litegit
litegit mirror status litegit
```

The CLI also accepts `--secrets-file /absolute/path/admin.env`: mode-0600
**dotenv** with `LITEGIT_ADMIN_TOKEN` or `LITEGIT_PROD_ADMIN_TOKEN`, unlike deployment
JSON. See [CLI configuration](cli/README.md).

| Task | Command |
| --- | --- |
| Create a repository | `litegit repo create example` |
| Store your new write token in the configured Git helper | `litegit token create litegit --access write --expires 90d --keychain` |
| Issue an agent token, printed once | `litegit token create litegit --access write --ref-prefix refs/heads/agent/ --expires 7d` |
| Revoke a token | `litegit token revoke litegit <token-id>` |
| Set the mirror | `litegit mirror set litegit https://github.com/forkabl/litegit.git --refs heads,tags` |
| Compact packs | `litegit compact litegit --wait` |
| Collect eligible pack files | `litegit gc litegit --wait` |
| Publish a snapshot now | `litegit snapshot litegit --wait` |
| Rebuild object locations from live packs | `litegit rebuild-objects litegit` |
| Recover metadata from the latest bucket snapshot | `litegit recover litegit --yes --wait` |
| Inspect a point-in-time restore | `litegit restore status litegit <operation-key>` |

Compaction, GC, and snapshots run automatically. GC protects live/snapshot-pinned
packs and gives retired packs at least 31 days. Bucket recovery reaches the latest
published snapshot, which can lag. Preserve the auth and durability namespaces.

Start point-in-time restore through the admin API or SDK; the CLI only inspects
it. The 30-day restore window fences access without rewinding tokens or GC clocks.
Follow [restore/abort](docs/stage3-access.md#fenced-resumable-restore) and
[bucket recovery](docs/dogfood-durability.md) procedures.

### Mirror, monitoring, and alerts

Mirroring uses the private Worker's `GITHUB_MIRROR_TOKEN`.
`litegit mirror status litegit` reports lag and error codes;
[mirror operations](docs/dogfood-mirror.md) explains configuration and retries.

`GET /api/v1/health` accepts only `MONITOR_TOKEN`, which cannot use Git or admin
routes. With that secret loaded:

```sh
LITEGIT_HEALTH_URL="$LITEGIT_URL/api/v1/health" node scripts/health-check.mjs
```

[Production health](.github/workflows/health.yml) runs at minutes 17 and 47 UTC and on
manual dispatch. It checks storage/DO reachability, mirror and snapshot lag, and
jobs. Non-ok reports fail the run; GitHub's failed-workflow notifications provide
alerts, subject to notification settings and scheduling delays. See
[setup and rotation](docs/dogfood.md#alerting); diagnose with `litegit status litegit`.

## Limits

Current bounds, alongside [GitHub's published guidelines](https://docs.github.com/en/repositories/creating-and-managing-repositories/repository-limits):

| Area | Litegit today | GitHub |
| --- | --- | --- |
| File/object size | 8 MiB per object | 100 MB enforced limit in the repository guidelines |
| Push size | About 95 MiB; the edge rejects bodies over about 100 MB | 2 GB enforced limit |
| Repository size | About 100,000 objects as a practical ceiling: pack processing, generation, and compaction are bounded | 10 GB compressed `.git` size recommended maximum, not an object-count limit |
| Clone/fetch tips | 16,384 wants or haves per negotiation, including ref tips requested by a clone | 5,000 branches recommended; not an equivalent negotiation limit |
| API commit | 1,024 changes, 8 MiB decoded content total, 12 MiB JSON body | Different API; not directly comparable |
| Access | Per-repository read/write tokens, expiry, revocation, optional literal write `ref_prefixes` | Repository permissions and [branch/tag rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/about-rulesets) |

GitHub's more specific guides describe [100 MiB files](https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-large-files-on-github)
and [2 GiB pushes](https://docs.github.com/en/get-started/using-git/troubleshooting-the-2-gb-push-limit).
Object counts and compressed byte sizes are not interchangeable. Litegit's
mirror additionally caps advertisements at 4,096 refs; snapshots cap refs at
16,000. See [Git negotiation](docs/stage1-server.md#protocol-behavior),
[mirror limits](docs/dogfood-mirror.md#delivery-and-recovery), and
[snapshot bounds](docs/dogfood-durability.md#ref-snapshots-and-recovery-point).

Not supported yet: SSH transport, Git LFS, protocol v2 (requests fall back to v0),
shallow/partial clones, thin pushes, SHA-256 repositories, or a web UI. Scale and
cost validation, thin pushes, and resumable chunked imports remain ahead. See
[the roadmap](docs/poc.md#planned-after-the-poc) and [design](docs/plan.md).

## Development

Use Docker, or Colima on macOS, and `mise`. From the checkout:

```sh
colima start                       # macOS, if using Colima
mise trust
mise install
cp -n worker/.dev.vars.example worker/.dev.vars
mise exec -- docker-compose --env-file worker/.dev.vars up -d
mise run check
mise run dev
```

SeaweedFS and both Workers run locally; HTTP is at `http://127.0.0.1:8787`.
Credentials stay in ignored `worker/.dev.vars`. Stop Wrangler with Ctrl-C, then
`mise exec -- docker-compose --env-file worker/.dev.vars down`.
Use `mise run build:core` after Rust edits and `mise run sdk:generate` after
OpenAPI edits. [mise.toml](mise.toml) pins the tools and tasks.

```sh
mise run e2e -- --target local
mise run e2e:journey -- --target local
```

E2E starts and cleans up an isolated stack. The journey prints each step and
records a redacted transcript. Focused suites:

| Task | Coverage |
| --- | --- |
| `e2e:git`, `e2e:api` | Real Git push/clone/fetch, agent API/SDK, conflicts and replays |
| `e2e:stage3`, `e2e:stage4` | Access, restore/failure paths, compaction and stored clone packs |
| `e2e:mirror`, `e2e:durability`, `e2e:dogfood` | Mirror delivery, GC/recovery, pagination, alarm restarts and real remote PITR |
| `e2e:cli`, `e2e:health` | Admin CLI, credential handling, health reports and alerts |
| `e2e:smoke:local` | Production-mode local stack, smoke checks and maintenance |
| `e2e:core`, `e2e:read`, `e2e:commit`, `e2e:compact` | Native and Wasm indexer, object/pack reader, commit builder and merger against Git |

For example: `mise run e2e:api -- --target local`. Native/Wasm tasks and
`e2e:smoke:local` take no target; `e2e:smoke` takes a deployment URL. Remote suites
use `--target remote` against `litegit-dev` and create test repositories. Set
`E2E_BASE_URL`, `ADMIN_TOKEN`, all five `S3_*` settings above (including
`S3_BUCKET`), and `MONITOR_TOKEN` for health checks. See [mirror verification](docs/dogfood-mirror.md#acceptance-checks)
for its additional target credentials.
Real PITR is remote-only. Do not run the full acceptance suite on production.

Contribute through the Litegit-first workflow above. `mise run check` covers
formatting, lint, Rust checks/tests, Worker types, OpenAPI/SDK drift and CLI build;
E2E covers behavior.

## Documentation index

Design and POC documents retain their historical context; use the operating
runbook and access/durability docs for current procedures.

| Document | Contents |
| --- | --- |
| [Dogfooding runbook](docs/dogfood.md) | Production setup, daily workflow, monitoring, migration and recovery. |
| [Admin CLI](cli/README.md) | Configuration, every command, keychain behavior, output and exit codes. |
| [API contract](api/openapi.yaml) | OpenAPI schemas for repositories, content, tokens, maintenance and health. |
| [TypeScript SDK](sdks/typescript) | Typed client, generated API types and build scripts. |
| [Rust core](core/README.md) | Host-driven native/Wasm interfaces, limits and pack algorithms. |
| [Design](docs/plan.md) | Original architecture, data ownership and product boundary. |
| [POC plan](docs/poc.md) | Stages, demo journey, failure tests and deferred work. |
| [Stage 0 decision](docs/decisions/0001-stage-0.md) | Wasm feasibility, pack-index measurements and go/no-go evidence. |
| [POC results](docs/decisions/0002-poc-results.md) | Stages 0-4 results, reviews, limits and the unrun scale/cost stage. |
| [Prior art](docs/research/prior-art.md) | Continuity, git-on-cloudflare, dgit and gitoxide research. |
| [Stage 1 contract](docs/contract-stage1.md) | Repository creation and Git HTTP protocol behavior. |
| [Stage 1 server](docs/stage1-server.md) | Pack ingest/source boundaries, transactions and negotiation. |
| [Stage 2 contract](docs/contract-stage2.md) | Agent refs, files, commits, idempotency and errors. |
| [Stage 2 server](docs/stage2-server.md) | Commit building and object reads through the Rust core. |
| [Read API contract](docs/contract-read-api.md) | History, commits, trees, compare/diff, merge bases and cursors. |
| [Read API boundary](docs/read-api.md) | Worker limits, Wasm adapters, caching, cursor storage and SDK methods. |
| [Stage 3 contract](docs/contract-stage3.md) | Tokens, restore, rebuild and failure handling. |
| [Stage 3 access](docs/stage3-access.md) | Authorization, restore fencing, JSON bounds and security checks. |
| [Stage 4 compaction](docs/stage4-compaction.md) | Pack merging, clone eligibility, resource budgets and I/O findings. |
| [GitHub mirror](docs/dogfood-mirror.md) | Configuration, smart-HTTP delivery, retries, status and verification. |
| [Durability](docs/dogfood-durability.md) | GC grace, snapshots, outside-PITR clocks and bucket recovery. |
| [Integration results](docs/dogfood-integration.md) | Combined deployment, merge decisions and local/remote evidence. |
