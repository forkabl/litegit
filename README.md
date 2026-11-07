# Litegit

Self-hosted Git on Cloudflare Workers and Durable Objects, with packs in any
S3-compatible bucket (R2 by default). Deploy it into your own account with one
command and use it with ordinary Git clients and an agent API. Built for agent
scale, without organizations, seats, or servers.

- [What we are building](docs/plan.md)
- [POC plan](docs/poc.md)

Stage 0a step 1: a local Worker and streaming Rust/Wasm SHA-1 core. No bindings,
auth, or deployment yet.

## Local development

Install [mise](https://mise.jdx.dev/), then run from this repo root:

```sh
mise trust
mise install
mise run check
mise run dev
```

`check` builds the Wasm core, installs npm dependencies from the lockfile, and
checks formatting, lint, types, native Rust tests, and Worker runtime tests.
`dev` serves on `http://127.0.0.1:8787`. After Rust changes, run
`mise run build:core` to regenerate the Wasm module. See [core](core/README.md).

The temporary `POST /_diag/sha1` route accepts raw bytes and returns
`{"sha1":"<hex>","bytes":<n>}`. Other routes and methods return JSON 404.

```sh
mise run e2e:sha1
```

This starts local Wrangler on port 8788, hashes a random 12 MiB file, compares
the digest with `shasum -a 1` and checks the byte count, then cleans up. Requires
`curl`, `dd`, and `shasum`. To use an existing local server instead:

```sh
E2E_BASE_URL=http://127.0.0.1:8787 mise run e2e:sha1
```
