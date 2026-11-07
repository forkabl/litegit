# Core

Platform-independent Rust, built natively for tests and as Wasm for the Worker.
`Sha1Hasher` accepts byte chunks and consumes itself on `finalize()`. It retains
only hash state and a partial SHA-1 block, never the full request body.

Run `mise run build:core` from the repo root. Generated Wasm, JavaScript, and types
live in the ignored `core/pkg/` directory. The wasm-bindgen crate and CLI are both
pinned to 0.2.130; update them together.

We use wasm-bindgen's `--target web` and call `initSync({ module })` once with the
`.wasm` module imported by Wrangler. This uses Wrangler's precompiled
`WebAssembly.Module` without fetching or compiling bytes at runtime. The default
`bundler` output expects Wasm exports directly from its import instead.

- [Wrangler Wasm imports](https://developers.cloudflare.com/workers/runtime-apis/webassembly/javascript/)
- [wasm-bindgen output modes](https://wasm-bindgen.github.io/wasm-bindgen/reference/deployment.html)
