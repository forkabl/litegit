# litegit admin CLI

Administers a Litegit deployment through the [TypeScript SDK](../sdks/typescript):
repositories, tokens, the GitHub mirror, maintenance jobs, and status.

```sh
mise run -q litegit -- --help          # builds the SDK and CLI when sources change
node cli/dist/main.js --help           # after mise run cli:build
alias litegit="node $PWD/cli/dist/main.js"
```

## Configuration

| Setting       | Source                                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------ |
| Worker origin | `--url` or `LITEGIT_URL`, for example `https://litegit.arhmjn.workers.dev`                                   |
| Admin token   | `LITEGIT_ADMIN_TOKEN`, or `--secrets-file <dotenv>` with `LITEGIT_PROD_ADMIN_TOKEN` or `LITEGIT_ADMIN_TOKEN` |

The admin token is never a command-line argument and never printed. A secrets
file must be a regular file with mode 0600; `KEY=value`, `export`, quotes, and
comments are accepted. `mise run` executes from the repository root, so pass an
absolute `--secrets-file` path.

## Commands

```sh
litegit repo create <repo>
litegit repo show <repo>                     # remote URL, HEAD, every ref
litegit token create <repo> --access read|write [--ref-prefix refs/heads/agent/]... [--expires 90d|<RFC 3339>] [--keychain]
litegit token list <repo>                    # never shows secrets
litegit token revoke <repo> <token-id>
litegit mirror set <repo> https://github.com/<owner>/<repo>.git [--refs heads,tags]
litegit mirror status <repo>
litegit mirror disable <repo>                # GitHub refs stay as they are
litegit compact <repo> [--mode all|geometric] [--wait]
litegit gc <repo> [--wait]
litegit snapshot <repo> [--wait]
litegit recover <repo> --yes [--wait]        # replace metadata with the latest bucket snapshot
litegit rebuild-objects <repo>               # re-index live packs into the object table
litegit restore status <repo> <operation-key>
litegit status <repo>                        # refs, packs, snapshot, mirror, latest jobs
```

`token create` prints the secret once, alone on stdout, so it can be piped; the
details go to stderr. With `--keychain` it instead stores the token with Git's
configured credential helper (the macOS keychain with `osxkeychain`) for the
deployment's host as user `litegit`, reads it back to confirm, and prints no
secret. If no helper stores it, the token is revoked and the command fails.

Job commands return the queued job; `--wait` follows it until it finishes
(default timeout 600 seconds, `--timeout <seconds>`). For GC, snapshots and
recovery, `--wait` also waits for an existing maintenance job of another kind
before scheduling its own. Scheduling and execution share the same timeout.
Without `--wait`, a busy ledger still returns `maintenance_unavailable`.
A failed job exits 1.

## Output and errors

Output is concise text; `--json` prints the API's JSON on stdout. Errors go to
stderr as `litegit: <message> [<code>]`, or `{"error", "message", "status"}`
with `--json`. Codes are the API's `error` field (for example `not_found`,
`unauthorized`, `repository_exists`) or one of the CLI's own: `usage`,
`missing_url`, `invalid_url`, `missing_admin_token`, `insecure_secrets_file`,
`unreadable_secrets_file`, `network_error`, `keychain_failed`, `job_failed`,
`wait_timeout`.

| Exit code | Meaning                      |
| --------- | ---------------------------- |
| 0         | Success                      |
| 1         | Request or job failure       |
| 2         | Usage or configuration error |

## Tests

`mise run e2e:cli -- --target local` runs every command as a separate process
against the local stack, including the mirror against a real Git fixture and
`--keychain` with an isolated `git credential-store` helper. It checks that the
admin token never appears in any output and that each token secret appears only
in its one-time print.
