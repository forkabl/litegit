import { ZERO_OID } from "./git/types";
import { MirrorClient } from "./mirror-client";
import { mirrorPack } from "./mirror-pack";
import {
  MIRROR_TIMEOUT,
  type MirrorEnvironment,
  MirrorError,
  type MirrorResult,
  validMirrorConfig,
} from "./mirror-state";
import { isRestoreInProgress } from "./restore-state";

export async function executeMirror(
  repoId: string,
  env: CompactionEnv & MirrorEnvironment,
) {
  const repo = env.REPOSITORIES.getByName(repoId);
  const run = await repo.claimMirror();
  if (!run) return { idle: true };
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), MIRROR_TIMEOUT);
  let pack: Awaited<ReturnType<typeof mirrorPack>> | undefined;
  let result: MirrorResult = {
    ok: false,
    error: "mirror_dispatch_failed",
    refs: [],
  };
  try {
    if (!validMirrorConfig(run.config, env))
      throw new MirrorError("mirror_target_unavailable");
    const client = new MirrorClient(
      run.config,
      env.GITHUB_MIRROR_TOKEN ?? "",
      abort.signal,
    );
    const remote = await client.discover();
    const updates = client.updates(run.refs, remote.refs);
    if (updates.length) {
      const wants = [
        ...new Set(
          updates.filter((r) => r.newOid !== ZERO_OID).map((r) => r.newOid),
        ),
      ];
      if (wants.length) {
        const candidates = [...new Set(remote.refs.values())];
        const haves: string[] = [];
        for (let i = 0; i < candidates.length; i += 128) {
          abort.signal.throwIfAborted();
          const rows = await repo.mirrorObjectLocations(
            run.id,
            run.generation,
            candidates.slice(i, i + 128),
          );
          for (const row of rows) if (row) haves.push(row.oid);
        }
        abort.signal.throwIfAborted();
        pack = await mirrorPack(
          repoId,
          env,
          repo,
          run,
          wants,
          haves,
          abort.signal,
        );
      }
      if (!(await repo.mirrorLeaseValid(run.id, run.generation)))
        throw new MirrorError("mirror_stale");
      const refs = await client.push(
        updates,
        remote.capabilities,
        pack?.stream ?? null,
      );
      result = {
        ok: refs.every((r) => r.ok),
        error: refs.every((r) => r.ok) ? null : "mirror_ref_rejected",
        refs,
        ...pack?.metrics,
      };
    } else result = { ok: true, error: null, refs: [] };
  } catch (error) {
    result = {
      ok: false,
      error: abort.signal.aborted
        ? "mirror_timeout"
        : error instanceof MirrorError && error.code !== "mirror_unreachable"
          ? error.code
          : pack?.error()
            ? (pack.error()?.code ?? "mirror_storage_error")
            : isRestoreInProgress(error)
              ? "mirror_stale"
              : error instanceof MirrorError
                ? error.code
                : "mirror_storage_error",
      refs: [],
    };
  } finally {
    abort.abort();
    clearTimeout(timer);
    await pack?.close();
  }
  await repo.finishMirror(run.id, result);
  return { id: run.id, ok: result.ok };
}
