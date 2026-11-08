import { devHooksEnabled } from "../dev";
import { OID, REPO_ID, validRefName } from "../git/types";
import { indexStoredPack } from "../pack-ingest";
import { S3Client } from "../s3";
import { checked, list, readBounded, remove } from "./storage";
import {
  type BucketSnapshot,
  type DeleteCandidate,
  type DurabilityJob,
  packId,
  snapshotKey,
} from "./types";

function coordinator(env: CompactionEnv, id: string) {
  return env.REPOSITORY_DURABILITY.getByName(
    env.REPOSITORIES.idFromName(id).toString(),
  );
}
async function prune(
  s3: S3Client,
  ledger: ReturnType<typeof coordinator>,
  repo: string,
  now: number,
) {
  const versions = await ledger.snapshotRetention(now);
  for (const version of versions) {
    await remove(s3, snapshotKey(repo, version));
    await ledger.snapshotRemoved(version);
  }
  return versions.length;
}
async function snapshot(job: DurabilityJob, env: CompactionEnv, s3: S3Client) {
  const root = env.REPOSITORIES.getByName(job.repository);
  const ledger = coordinator(env, job.repository);
  // Capture the reservation barrier first. The export refuses in-flight writers.
  // A later reservation keeps dirty set, even if it has not committed yet.
  const barrier = await ledger.sequence();
  const state = await root.exportBucketSnapshot();
  if (!state) {
    await ledger.suspendSnapshots(barrier);
    return ledger.terminalFailure(
      job.id,
      job.owner,
      "Repository metadata absent; recover before maintenance",
    );
  }
  await ledger.observe(
    state.ref_version,
    state.generation,
    state.packs.map((p) => p.id),
    Date.now(),
    barrier,
  );
  const ready = await ledger.snapshotPrepared(state);
  if (!ready) {
    const response = await checked(
      await s3.request(
        "PUT",
        snapshotKey(job.repository, state.ref_version),
        {},
        {
          body: JSON.stringify(state),
          headers: { "Content-Type": "application/json" },
        },
      ),
    );
    await response.body?.cancel();
  }
  await ledger.snapshotPublished(state.ref_version, barrier);
  const pruned = await prune(s3, ledger, job.repository, job.now);
  return ledger.finish(job.id, job.owner, {
    snapshotVersion: state.ref_version,
    packs: state.packs.length,
    pruned,
    s3Requests: s3.requests,
  });
}
async function gc(job: DurabilityJob, env: CompactionEnv, s3: S3Client) {
  const root = env.REPOSITORIES.getByName(job.repository);
  const ledger = coordinator(env, job.repository);
  const barrier = await ledger.sequence();
  const state = await root.exportBucketSnapshot();
  if (!state) {
    // A batch authorized before metadata loss may have uncertain S3 outcomes.
    // Finish only those durable intents, then release recovery's auth gate.
    const ids = await root.resumeGarbageBatch(job.id, job.owner);
    const prefix = `repos/${job.repository}/packs/`;
    await Promise.all(
      ids.map(async (id) => {
        await remove(s3, `${prefix}${id}.pack`);
        await remove(s3, `${prefix}${id}.idx`);
      }),
    );
    if (ids.length) await root.finishGarbageBatch(job.id, ids);
    await ledger.suspendSnapshots(barrier);
    const result = await ledger.finish(
      job.id,
      job.owner,
      { deleted: ids.length, metadataAbsent: true, s3Requests: s3.requests },
      "",
    );
    await root.releaseFinishedGarbageCollection();
    return result;
  }
  await ledger.observe(
    state.ref_version,
    state.generation,
    state.packs.map((p) => p.id),
    job.now,
  );
  const pruned = await prune(s3, ledger, job.repository, job.now);
  await root.pauseForTest("gc");
  let deleted = 0,
    scanned = 0;
  const prefix = `repos/${job.repository}/packs/`;
  async function batch(candidates: DeleteCandidate[]) {
    const ids = await root.authorizeGarbageBatch(
      job.id,
      job.owner,
      candidates,
      job.now,
      state?.generation ?? 0,
    );
    // The permission and auth gate are durable. After this point do not undo
    // them on error: DELETE may already have reached S3. Retry the same batch.
    await Promise.all(
      ids.map(async (id) => {
        await remove(s3, `${prefix}${id}.pack`);
        await remove(s3, `${prefix}${id}.idx`);
      }),
    );
    if (ids.length) {
      if (
        devHooksEnabled(env) &&
        (await root.takeFault("gc_fail_after_delete"))
      )
        throw new Error("Injected delete acknowledgement loss");
      await root.finishGarbageBatch(job.id, ids);
      deleted += ids.length;
    }
  }
  if ((await ledger.pendingDeletes(job.id)).length) await batch([]);
  let cursor = (await ledger.status()).cursor;
  // Bounded listing, memory and delete work. Continue from the saved cursor on
  // the next daily/manual run. A new scan starts after reaching the end.
  for (let page = 0; page < 2; page++) {
    const result = await list(s3, prefix, cursor);
    const candidates = new Map<
      string,
      DeleteCandidate & { parts: Set<string> }
    >();
    for (const object of result.objects) {
      scanned++;
      const id = object.key.slice(prefix.length).replace(/\.(pack|idx)$/, "");
      if (!packId(id) || !/\.(pack|idx)$/.test(object.key)) continue;
      const old = candidates.get(id);
      candidates.set(id, {
        id,
        modified: Math.max(old?.modified ?? 0, object.modified),
        parts: new Set([
          ...(old?.parts ?? []),
          object.key.endsWith(".idx") ? "idx" : "pack",
        ]),
      });
    }
    const rows: DeleteCandidate[] = [];
    for (const candidate of candidates.values()) {
      if (candidate.parts.size === 1) {
        // Pair members can straddle a listing page. Do not infer the missing
        // member's age from the older one (a late idx may have just completed).
        const missing = candidate.parts.has("idx") ? "pack" : "idx";
        const response = await checked(
          await s3.request("HEAD", `${prefix}${candidate.id}.${missing}`),
          true,
        );
        await response.body?.cancel();
        if (response.ok) {
          const modified = Date.parse(
            response.headers.get("last-modified") ?? "",
          );
          if (!Number.isFinite(modified))
            throw new Error("Invalid pack modification time");
          candidate.modified = Math.max(candidate.modified, modified);
        }
      }
      rows.push({ id: candidate.id, modified: candidate.modified });
    }
    for (let start = 0; start < rows.length; start += 4)
      await batch(rows.slice(start, start + 4));
    cursor = result.next;
    if (!cursor) break;
  }
  await ledger.pruneTombstones(job.now);
  const finished = await ledger.finish(
    job.id,
    job.owner,
    { deleted, scanned, pruned, s3Requests: s3.requests, more: !!cursor },
    cursor,
  );
  await root.releaseFinishedGarbageCollection();
  return finished;
}
function validate(raw: string, repo: string): BucketSnapshot {
  const s = JSON.parse(raw) as BucketSnapshot;
  if (
    s.format !== 1 ||
    s.repository !== repo ||
    !Number.isSafeInteger(s.ref_version) ||
    s.ref_version < 1 ||
    !Number.isSafeInteger(s.generation) ||
    s.generation < 0 ||
    !Number.isFinite(Date.parse(s.created_at)) ||
    !validRefName(s.head) ||
    !Array.isArray(s.refs) ||
    s.refs.length > 16000 ||
    !Array.isArray(s.packs) ||
    s.packs.length > 1024
  )
    throw new Error("Invalid bucket snapshot");
  const packs = new Set<string>();
  let objects = 0;
  for (const p of s.packs) {
    if (
      !packId(p.id) ||
      packs.has(p.id) ||
      p.key !== `repos/${repo}/packs/${p.id}.pack` ||
      p.idxKey !== `repos/${repo}/packs/${p.id}.idx` ||
      !Number.isSafeInteger(p.size) ||
      p.size < 32 ||
      p.size >= 2 ** 31 ||
      !Number.isSafeInteger(p.objectCount) ||
      p.objectCount < 0
    )
      throw new Error("Invalid snapshot pack");
    packs.add(p.id);
    objects += p.objectCount;
  }
  if (objects > 200000) throw new Error("Recovery object budget exceeded");
  const refs = new Set<string>();
  for (const ref of s.refs) {
    if (!validRefName(ref.name) || !OID.test(ref.oid) || refs.has(ref.name))
      throw new Error("Invalid snapshot ref");
    refs.add(ref.name);
  }
  return s;
}
async function recover(job: DurabilityJob, env: CompactionEnv, s3: S3Client) {
  const root = env.REPOSITORIES.getByName(job.repository);
  const ledger = coordinator(env, job.repository);
  const operation = await root.beginBucketRecovery(job.id);
  if (operation.phase === "complete") {
    await ledger.unpin(`recovery:${job.id}`);
    return ledger.finish(job.id, job.owner, {
      ...(await root.bucketRecoveryReceipt(operation.operation_id)),
      recovered: true,
    });
  }
  if (operation.phase === "failed") {
    await ledger.unpin(`recovery:${job.id}`);
    return ledger.terminalFailure(
      job.id,
      job.owner,
      "Recovery failed; start a new recovery job",
    );
  }
  let installStarted = false,
    installed = false;
  try {
    // Discovery uses only the bucket, never the ledger's latest pointer.
    let latest = 0,
      cursor = "";
    for (let page = 0; page < 4; page++) {
      const result = await list(
        s3,
        `repos/${job.repository}/snapshots/`,
        cursor,
      );
      for (const object of result.objects) {
        const match = /\/([1-9][0-9]*)\.json$/.exec(object.key);
        const version = Number(match?.[1] ?? 0);
        if (Number.isSafeInteger(version)) latest = Math.max(latest, version);
      }
      cursor = result.next;
      if (!cursor) break;
    }
    if (cursor) throw new Error("Snapshot listing budget exceeded");
    if (!latest) throw new Error("No bucket snapshot");
    const state = validate(
      await readBounded(
        await s3.request("GET", snapshotKey(job.repository, latest)),
      ),
      job.repository,
    );
    if (state.ref_version !== latest)
      throw new Error("Snapshot version mismatch");
    await ledger.pin(
      `recovery:${job.id}`,
      state.packs.map((p) => p.id),
    );
    await root.stageBucketRecovery(operation.operation_id, null, []);
    let objects = 0;
    for (const meta of state.packs) {
      const rows = await indexStoredPack(meta.key, meta.idxKey, env);
      if (rows.length !== meta.objectCount)
        throw new Error("Recovery pack count mismatch");
      for (let offset = 0; offset < rows.length; offset += 500)
        await root.stageBucketRecovery(
          operation.operation_id,
          meta,
          rows.slice(offset, offset + 500),
        );
      objects += rows.length;
    }
    installStarted = true;
    await root.installBucketRecovery(
      state,
      operation.operation_id,
      operation.generation,
    );
    installed = true;
    await root.finishBucketRecovery(job.id, true);
    if (
      devHooksEnabled(env) &&
      (await root.takeFault("recover_after_release"))
    ) {
      await ledger.failed(
        job.id,
        job.owner,
        "Injected recovery completion loss",
      );
      return (await ledger.status(job.id)).job;
    }
    await ledger.unpin(`recovery:${job.id}`);
    return ledger.finish(job.id, job.owner, {
      recovered: true,
      snapshotVersion: latest,
      packs: state.packs.length,
      objects,
      s3Requests: s3.requests,
    });
  } catch (error) {
    // A lost install/release reply must resume behind the existing fence. The
    // receipt is written in the install transaction, so a confirmed rollback
    // can release as failure without guessing whether metadata was committed.
    if (
      installed ||
      (installStarted &&
        (await root.bucketRecoveryReceipt(operation.operation_id)))
    )
      throw error;
    await root.finishBucketRecovery(job.id, false);
    await ledger.unpin(`recovery:${job.id}`);
    return ledger.terminalFailure(job.id, job.owner, String(error));
  }
}
export async function executeDurability(
  repo: string,
  id: string,
  env: CompactionEnv,
) {
  if (!REPO_ID.test(repo)) throw new Error("Invalid durability repository");
  await env.REPOSITORIES.getByName(repo).releaseFinishedGarbageCollection();
  const ledger = coordinator(env, repo);
  const job = await ledger.claim(id);
  if (!job) return (await ledger.status(id)).job;
  const s3 = new S3Client(env);
  try {
    return job.kind === "snapshot"
      ? await snapshot(job, env, s3)
      : job.kind === "gc"
        ? await gc(job, env, s3)
        : await recover(job, env, s3);
  } catch (error) {
    await ledger.failed(job.id, job.owner, String(error));
    return (await ledger.status(job.id)).job;
  }
}
