# Litegit feasibility plan

Current phase: planning and repository setup only. The next implementation phase is a bounded compatibility and resource spike, not production hosting.

## Questions to settle

- Confirm Cloudflare R2 as the intended S3-compatible storage.
- Select a Git engine that can meet Worker runtime limits, or explicitly choose a separate Git execution service behind a Worker gateway.
- Define supported protocol capabilities, repository sizes, push limits, and read/write credentials.
- Specify immutable object publication, conditional ref updates, in-flight operation handling, garbage collection, and recovery.

## Acceptance gate

Use standard Git clients to prove clone, fetch, push, branches and tags. Test stale concurrent ref updates, truncated uploads, malformed packs, missing objects, revoked credentials, and namespace separation. Measure representative pack sizes, delta chains, CPU, peak memory, and storage operations.

A successful ref update must not expose unavailable content. A failed push must not corrupt refs. Before adoption, demonstrate backup/restore and recovery, document supported limits, and test against real development repositories.

Keep GitHub authoritative until this gate passes. No Cloudflare resources are required for the current planning phase.

See the shared [research and primary sources](https://github.com/forkabl/limitless/blob/main/docs/ARCHITECTURE.md) and [overall plan](https://github.com/forkabl/limitless/blob/main/docs/PLAN.md).
