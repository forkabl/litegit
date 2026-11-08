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

Below, `LITEGIT=https://litegit.<account-subdomain>.workers.dev`.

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
admin token under 32 bytes, a non-https endpoint, a relative path, a file inside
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
LITEGIT_TOKEN=<any token of the repo> mise run e2e:smoke -- --target "$LITEGIT" --repo litegit
# Also clone and fsck:                                   ... --repo litegit --clone
# Fresh deployment: create a smoke-<time> repo, push, clone (needs ADMIN_TOKEN): --create
# Against litegit-dev deployed with --environment dev, add --dev-hooks.
```

## One-time setup

1. Create the repository and a write token with the admin token. The token is
   shown once.

   ```sh
   curl -fsS -H "Authorization: Bearer $LITEGIT_PROD_ADMIN_TOKEN" \
     -H 'Content-Type: application/json' -d '{"id":"litegit"}' "$LITEGIT/api/v1/repos"
   curl -fsS -H "Authorization: Bearer $LITEGIT_PROD_ADMIN_TOKEN" \
     -H 'Content-Type: application/json' \
     -d '{"access":"write","expires_at":"2027-02-01T00:00:00Z"}' \
     "$LITEGIT/api/v1/repos/litegit/tokens" | jq -r .token | pbcopy
   ```

2. Copy the full history from GitHub and verify it (see [Migration](#migration)),
   then [configure the mirror](dogfood-mirror.md#configuration) for both heads and tags.
3. Store the token in the macOS keychain through Git's credential helper:

   ```sh
   git config --global credential.helper osxkeychain
   read -rs TOKEN   # paste, then Enter
   printf 'protocol=https\nhost=%s\nusername=litegit\npassword=%s\n\n' \
     "${LITEGIT#https://}" "$TOKEN" | git credential approve
   unset TOKEN
   ```

4. Point the checkout at Litegit and make GitHub fetch-only:

   ```sh
   git remote rename origin github
   git remote set-url --push github DISABLED
   git remote add origin "$LITEGIT/litegit.git"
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

## Agents

Give each agent a short-lived write token limited to its branches:

```sh
curl -fsS -H "Authorization: Bearer $LITEGIT_PROD_ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"access":"write","ref_prefixes":["refs/heads/agent/"],"expires_at":"<RFC 3339>"}' \
  "$LITEGIT/api/v1/repos/litegit/tokens"
```

With Git, keep the token in the environment, never in a URL or `.git/config`:

```sh
git -c credential.helper= \
  -c credential.helper='!f() { echo username=agent; echo "password=$LITEGIT_TOKEN"; }; f' \
  clone "$LITEGIT/litegit.git"
```

Without a checkout, use the [TypeScript SDK](../sdks/typescript) (or the
[API](../api/openapi.yaml)):

```ts
import { Litegit } from "@litegit/sdk";
const litegit = new Litegit({ baseUrl: LITEGIT, token: process.env.LITEGIT_TOKEN });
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

## When the mirror lags or fails

Litegit keeps accepting pushes; only GitHub (PRs and CI) falls behind. Compare:

```sh
git ls-remote origin refs/heads/main; git ls-remote github refs/heads/main
```

A lag of a few seconds is normal. If GitHub stays behind, check the mirror's
[mirror status, retry codes, and configuration](dogfood-mirror.md), then catch GitHub up from Litegit with your own GitHub
credentials. Litegit always wins:

```sh
tmp=$(mktemp -d) && git clone -q --bare "$LITEGIT/litegit.git" "$tmp/l.git"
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
| Token lost or leaked | `DELETE /api/v1/repos/litegit/tokens/<id>`, create a new one, then `git credential reject` and `approve` again. Revocation is immediate. |
| Bad commit on `main` | Prefer `git revert`. Otherwise `git push --force-with-lease origin <good>:main`; the mirror follows. |
| Refs damaged within 30 days | [Point-in-time restore](stage3-access.md#fenced-resumable-restore) of the repository; tokens are not rewound. |
| Repository metadata lost, bucket intact | `POST /api/v1/repos/litegit/admin/recover` restores the latest verified bucket snapshot under the durable fence. Preserve the auth and durability namespaces. |
| Object table inconsistent | `POST /api/v1/repos/litegit/admin/rebuild-objects` re-indexes live packs. |
| Deployment, bucket, or account lost | GitHub has every branch and tag: deploy, create a fresh repository, and run the [migration](#migration) with GitHub as the source. |

## Migration

`mise run migrate` copies every branch and tag into an empty repository in one
push, then verifies them against the source:

```sh
LITEGIT_TOKEN=<write token> mise run migrate -- \
  --source git@github.com:forkabl/litegit.git --target "$LITEGIT/litegit.git"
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
