# Working on Litegit

Current scope is planning and repository bootstrap. Read README.md and docs/PLAN.md. Do not implement product handlers or provision/deploy Cloudflare resources until the next phase is explicitly requested.

Preserve standard Git interoperability. Treat R2, the Git engine, ref coordination, supported sizes, and authentication as design decisions pending the feasibility gate. Do not describe S3-compatible object storage alone as a working Git backend.

Keep credentials and local state out of Git. Use a worktree only when an independent checkout is needed. Reproduce bugs end to end with ordinary Git clients before fixing them. Fix observed relevant test and lint failures.

Prefer quality, simplicity, robustness, scalability, and maintainability. Never use an em dash, add an agent commit co-author, or manually edit CHANGELOG.md or generated files. Generate lockfiles with their owning tools.
