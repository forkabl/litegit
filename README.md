# Litegit

Litegit is a planned lightweight Git backend using Cloudflare Workers and S3-compatible object storage, with minimal repository access control.

This repository currently contains planning only. No Git server, cloud resources, or deployment exists yet. Cloudflare R2 is the provisional interpretation of the requested storage name; confirm it before provisioning.

## Direction

Support ordinary Git clients and a deliberately small feature set. A candidate architecture uses a Worker for transport and authentication, immutable object or pack storage in R2, and coordinated mutable refs. Workers resource limits and Git protocol requirements must be tested before choosing the Git engine or promising supported repository sizes.

Minimal access control still requires scoped, revocable read/write credentials and checks on every transport endpoint. Object storage is one component of a Git server, not a complete implementation.

## Next phase

Read the [feasibility plan](docs/PLAN.md) and the shared [architecture research](https://github.com/forkabl/limitless/blob/main/docs/ARCHITECTURE.md).

[Limitless](https://github.com/forkabl/limitless) coordinates workspaces and sessions. [Litelist](https://github.com/forkabl/litelist) owns shared tasks. GitHub remains the authoritative source host during bootstrap and feasibility testing.

Development tooling is shared through the sibling Limitless repository. See its [environment guide](https://github.com/forkabl/limitless/blob/main/docs/ENVIRONMENT.md).
