# Tree/blob diff implementation

See [host API, limits and E2E](../history/README.md) and the
[read contract](../../../docs/contract-read-api.md).

The runtime pins `gix-imara-diff = 0.3.2` (Apache-2.0) for its in-memory Myers
algorithm and indentation postprocessing. Native and wasm32-unknown-unknown
builds execute the same code. `gix-diff = 0.70.0` with blob/wasm/sha1 features
also compiled in the research probe, but its rewrite tracker documents
[deviations from Git](https://github.com/GitoxideLabs/gitoxide/blob/main/gix-diff/src/rewrites/tracker.rs).
It also brings worktree/filesystem/process facilities the host-driven core does
not need, so it is not a runtime dependency.

The small Rust rename implementation uses Git's 64-byte/newline span scoring,
CRLF handling, exact-match basename preference, unique-basename phase at 75%,
four best candidates per destination and stable greedy 50% matching. See
[Git's delta scorer](https://github.com/git/git/blob/v2.52.0/diffcore-delta.c) and
[rename algorithm](https://github.com/git/git/blob/v2.52.0/diffcore-rename.c).
No Git C implementation is vendored. Histogram caching is bounded and uses
ordered lookups; cache eviction and scoring consume work budget.

Patches contain unified hunks with three context lines and Git's default
80-byte function-context suffixes. File headers are omitted, as permitted by
normalized headers in the contract. Custom attribute-selected function drivers
are not executed. The formatter streams UTF-8 replacement without allocating a complete
lossy copy of a long invalid line, preserves CRLF, and emits Git's missing-newline
markers. Type changes emit deletion hunks followed by addition hunks. Numstat is
computed on the original pair, including Git's zero counts for same-OID type
changes. NUL within the first 8,000 bytes makes a file binary, with zero stats
and no patch. Attributes/textconv/external diff commands are not executed.
