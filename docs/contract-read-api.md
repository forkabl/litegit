# Litegit read API contract (orchestrator-defined)

All endpoints are under /api/v1/repos/{id}, require a read or write repository token (or the admin token), and return JSON errors {"error": "<snake_case>", "message": "..."}. A "rev" is a branch name, full ref, or 40-hex commit ID; tags peel to their commit. Responses for requests that name only commit IDs are immutable and must send `Cache-Control: private, max-age=31536000, immutable`; responses that resolve a branch must send `Cache-Control: no-store` and report the resolved commit. Results must match real Git exactly (same object IDs, ordering rules stated below).

## Commits
- GET /commits/{oid} -> {oid, tree, parents[], author{name,email,time,tz}, committer{...}, message} (raw message bytes decoded as UTF-8 with replacement; also return message_encoding if the commit declares one).
- GET /commits?rev=<rev>&path=<path?>&limit=<1..100, default 30>&cursor=<opaque?> -> {resolved: <oid>, commits: [same shape as above], next_cursor: <opaque|null>}. Order: Git's default `git log` order (reverse chronological by committer time, as `git rev-list <rev>` produces). With `path`, return exactly the commits that `git log <rev> -- <path>` returns, using Git's default history simplification. Bounded work per page; if the walk budget is exhausted before `limit` matches, return what was found plus a cursor.

## Trees
- GET /tree?rev=<rev>&path=<dir, default root>&recursive=<bool, default false> -> {resolved, path, entries: [{name, path, type: blob|tree|commit(submodule)|symlink, mode, oid, size (blobs only)}], truncated: bool}. Recursive listings cap at 10,000 entries (truncated=true beyond). Ordering: Git tree order.

## Compare and diff
- GET /compare?base=<rev>&head=<rev>&patch=<bool, default false>&path=<prefix?> -> {base, head, merge_base, ahead, behind, files: [{status: added|modified|deleted|renamed|type_changed, path, old_path?, old_oid, new_oid, old_mode, new_mode, binary: bool, additions, deletions, patch?}], truncated: bool, limits: {...}}.
  - Diff is between merge_base and head (three-dot semantics, like `git diff base...head`).
  - Renames: detect exact and similarity renames like `git diff -M` (default 50% similarity); file status and paths must match `git diff --name-status -M base...head`.
  - additions/deletions must match `git diff --numstat -M`; patch must be a unified diff matching `git diff -M --no-color` hunks for that file (headers may be normalized), Myers algorithm, 3 lines of context.
  - Binary detection like Git (NUL byte in the first 8,000 bytes): binary files get no patch and additions/deletions 0.
  - Limits (GitHub-like): at most 300 files, 20,000 changed lines and 1 MiB of patch in total, 500 KiB per file patch; beyond that set truncated=true and omit patches for the remaining files, but still list files up to 3,000.
- GET /merge-base?a=<rev>&b=<rev> -> {a, b, merge_base: <oid|null>} (Git's single best common ancestor, as `git merge-base a b`).

## Limits and errors
- Unknown rev or path -> 404 not_found; invalid input -> 400; work budget exceeded for a single object read -> 422 too_large with the limit named.

## Decisions

- Times are Unix seconds (integers); `tz` is the `+HHMM`/`-HHMM` string Git records.
- Recursive trees include directory entries, in `git ls-tree -r -t` order.
- `size` is reported for blobs and symlinks, and omitted for trees and submodules.
- Cursors are opaque, inline or server-side, and bound to the repository, rev string,
  path, and resolved commit. A cursor used with anything else, or after its branch
  moved, is `400 invalid_cursor`.

## How the E2E checks read this contract

`mise run e2e:read-api -- --target local|remote` (tests/e2e/read-api.mjs) holds the
server to these readings, each compared with real Git on pushed fixtures:

- Messages are the raw bytes after the header, decoded as UTF-8 with replacement,
  including trailing newlines; `message_encoding` is present only when declared.
- `git merge-base` output is matched exactly, including Git's choice among
  criss-cross bases. Unrelated histories give `merge_base: null`; `/compare` on
  them may return that with 200, or a JSON 400/404/422.
- File order, statuses, paths, object IDs and modes match
  `git diff --raw -M <merge_base> <head>`. Absent sides may be `null` or zeros.
- Patches are compared from the first `@@` line, with `diff --git` headers removed.
  A type change is two Git patches (deletion, then addition); its patch holds both.
  Files without hunks (exact renames, mode changes) may omit the patch.
- With `patch=false`, no file carries a patch.
- When a single file exceeds 500 KiB of patch, that file has no patch and
  `truncated` is true; later files are not asserted.
- A token for another repository, an unknown token, or none gives 401
  `unauthorized`. A missing `rev`, `base`, `head`, `a` or `b` is 400.
