# Litegit read API contract

All routes below are under `/api/v1/repos/{id}`. A read or write repository token,
or the admin token, is required. Missing, invalid, and wrong-repository credentials
return `401 unauthorized` before object access. Errors are JSON
`{"error":"<snake_case>","message":"..."}`; resource-limit errors also name `limit`.

A revision is a branch name, tag name, full ref, explicit HEAD, or full 40-hex
object ID. Tags peel to commits. Abbreviated IDs and revision expressions are
not supported. Required `rev`, `base`, `head`, `a`, and `b` parameters never
implicitly default to HEAD; omission is 400. Results match real Git's IDs and
ordering rules below.

## Cache policy

- Successful requests naming only commit/object IDs send
  `Cache-Control: private, max-age=31536000, immutable`.
- Requests resolving named refs send `Cache-Control: no-store` and report the
  resolved commit IDs. This includes movable tag refs and explicit HEAD.
- History pages using or returning a hosted cursor always send `no-store`, even
  for an OID revision, because that cursor expires after one hour.
- Read responses vary on `Authorization`. Errors are no-store.

## Commits and history

`GET /commits/{oid}` returns:

```text
{oid, tree, parents[], author{name,email,time,tz}, committer{...}, message,
 message_encoding?}
```

Times are integer Unix seconds. `tz` retains the `+HHMM` or `-HHMM` string Git
records. Message bytes after the commit header are decoded as UTF-8 with
replacement, including trailing newlines. `message_encoding` is present only
when an encoding header is declared; the message is not transcoded through it.

`GET /commits?rev=<rev>&path=<path?>&limit=<1..100>&cursor=<opaque?>` returns
`{resolved, commits: [commit metadata], next_cursor: <opaque|null>}`. Limit defaults
to 30. Order matches `git rev-list <rev>` (Git's date-priority traversal, including
its handling of skewed dates and ties). Path filtering matches Git's default
history simplification, as `git log <rev> -- <path>` does. A missing filter path
can yield an empty history. Work is bounded per page; short or empty pages may
still carry a cursor. Continue until `next_cursor` is null.

Cursors bind repository, the original rev string, path, and resolved commit.
Changing any binding, moving/deleting a named ref, using malformed state, or
using an expired hosted token returns `400 invalid_cursor`. Page limit may change.
Core state of at most 1,536 bytes is authenticated and inline as base64url.
Larger state is stored in Repository under a random token for one hour and is
pruned by its existing alarm. Clients must treat both forms as opaque.

## Trees

`GET /tree?rev=<rev>&path=<directory>&recursive=<bool>` returns:

```text
{resolved, path, entries:[{name,path,type,mode,oid,size?}], truncated}
```

Path defaults to root (the empty string); recursive defaults to false. Types are
`blob`, `tree`, `commit` (submodule), and `symlink`. Modes are six-digit octal
strings. Sizes are uncompressed bytes for blobs and symlinks, omitted for trees
and submodules. Symlinks and submodules are not traversed. Recursive output
includes directory entries in `git ls-tree -r -t` order. The listing stops at
10,000 entries with `truncated=true` if more remain. Paths are UTF-8. Unknown
requested directories return `404 not_found`.

## Compare and merge base

`GET /compare?base=<rev>&head=<rev>&patch=<bool>&path=<prefix?>` returns:

```text
{base, head, merge_base, ahead, behind,
 files:[{status,path,old_path?,old_oid,new_oid,old_mode,new_mode,
         binary,additions,deletions,patch?}], truncated, limits:{...}}
```

- Diff is between the single selected merge base and head, like
  `git diff base...head`. Ahead/behind count commits reachable from one side only.
- File order, statuses and paths match `git diff --raw -M <merge_base> <head>`.
  Status is `added`, `modified`, `deleted`, `renamed`, or `type_changed`.
  Absent OIDs/modes are null. Renames use Git's default 50% similarity threshold.
- Line counts match `git diff --numstat -M`. Myers unified patches have three
  context lines and match Git's hunks; file headers may be normalized. A type
  change contains the deletion block followed by the addition block.
- A NUL byte in the first 8,000 bytes marks binary data. Binary files have no
  patch and report zero additions/deletions. `patch=false` never returns patches.
- Patches are bounded to 300 files, 20,000 changed lines, 1 MiB total, and 500 KiB
  per file. Beyond a bound, set `truncated=true` and omit further patches, but
  continue listing metadata up to 3,000 files. A single over-limit file gets no
  partial patch. An empty path filter result is allowed.

`GET /merge-base?a=<rev>&b=<rev>` returns `{a,b,merge_base:<oid|null>}` and matches
Git's exact single choice, including criss-cross merges. Unrelated histories have
no merge base. Compare may return that fact with 200 or a JSON 400/404/422 error.

## Bounds and SDK

Unknown revisions and requested directories return 404; invalid input returns
400; exceeded read budgets return `422 too_large` with the limit named. Busy
Wasm admission returns `503 core_busy` and `Retry-After: 1`; authentication comes
first. Restore fences retain their existing 503 behavior.

The SDK exposes `getCommit(repoId, oid)`, `log`, `tree`, `compare`, and `mergeBase`.
Query methods take `(repoId, params)` with the HTTP snake_case parameter names.
`logPages` iterates pages and `logIterator` iterates commits, including across
empty work-limited pages. Existing `commit(repoId, input)` still creates commits.
