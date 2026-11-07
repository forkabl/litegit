import { initSync, PackMerger } from "../../core/pkg/litegit_core.js";
import coreModule from "../../core/pkg/litegit_core_bg.wasm";
import { type CompactJob, MAX_MERGED_BYTES } from "./compaction-policy";
import { devHooksEnabled } from "./dev";
import { packKeys } from "./git/pack";
import { PackReadHost } from "./git/pack-read-host";
import { reachableObjectCount } from "./git/pack-source";
import { idxEntries } from "./pack-ingest";
import { isRestoreInProgress } from "./restore-state";
import { S3Client } from "./s3";

const wasm = initSync({ module: coreModule });
const WINDOW = 2 * 1024 * 1024;
const MERGER_LIMITS = {
  max_packs: 64,
  max_objects: 120000,
  max_unique_objects: 100000,
  max_delta_depth: 128,
  max_metadata_bytes: 16 * 1024 * 1024,
  read_window_bytes: WINDOW,
  max_pending_output_bytes: 4 * 1024 * 1024,
  max_output_bytes: MAX_MERGED_BYTES,
};
// Conservative JS reservations: multipart parts 20 MiB, read cache 4 MiB,
// network/answers/output 12 MiB, idx 3 MiB, rows 16 MiB, RPC copy 8 MiB.
const JS_BUDGET = 63 * 1024 * 1024;
const WASM_CEILING = 48 * 1024 * 1024;
class MergeS3 extends S3Client {
  requests = 0;
  readBytes = 0;
  override request(
    method: string,
    key: string,
    query: Record<string, string> = {},
    init: RequestInit = {},
    timeout: "headers" | "total" = "headers",
  ): Promise<Response> {
    if (method !== "DELETE" && this.requests >= 8000)
      throw new Error("Compaction S3 request budget exceeded");
    this.requests++;
    return super.request(method, key, query, init, timeout);
  }
}
async function bodyBytes(
  response: Response,
  length: number,
): Promise<Uint8Array> {
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("Compaction storage request failed");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing storage body");
  const bytes = new Uint8Array(length);
  let used = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (used + value.length > length)
        throw new Error("Storage body too long");
      bytes.set(value, used);
      used += value.length;
    }
    if (used !== length) throw new Error("Storage body truncated");
    return bytes;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function executeCompaction(
  repoId: string,
  id: string,
  env: CompactionEnv,
  ctx: ExecutionContext,
): Promise<CompactJob | null> {
  const repo = env.REPOSITORIES.getByName(repoId);
  const job = await repo.claimCompaction(id, crypto.randomUUID());
  if (!job) return null;
  const s3 = new MergeS3(env);
  // The shared uploader can keep four parts in flight. Reserve two of the
  // six connections for coalesced source reads while producing the next part.
  const reads = new PackReadHost(repoId, env, repo, {
    s3,
    concurrency: 2,
    maxFetchBytes: WINDOW,
    cacheBytes: 4 * 1024 * 1024,
  });
  const outputId = crypto.randomUUID();
  const keys = packKeys(repoId, outputId);
  let merger: PackMerger | undefined;
  let result: ReturnType<PackMerger["finish"]> | undefined;
  let idx: Uint8Array | undefined;
  let summary: Record<string, number | string> | undefined;
  let commitStarted = false;
  let uploaded = false;
  let sourceError: unknown;
  const started = performance.now();
  let peak = wasm.memory.buffer.byteLength;
  const sample = () => {
    peak = Math.max(peak, wasm.memory.buffer.byteLength);
    if (peak > WASM_CEILING) throw new Error("Compaction Wasm budget exceeded");
  };
  const cleanup = async () => {
    const results = await Promise.allSettled(
      [keys.key, keys.idxKey].map(async (key) => {
        const r = await s3.request("DELETE", key, {}, {}, "total");
        await r.body?.cancel();
        if (!r.ok && r.status !== 404) throw new Error("Cleanup failed");
      }),
    );
    if (results.some((r) => r.status === "rejected"))
      console.error(
        JSON.stringify({ event: "compaction-output-cleanup-failed", id }),
      );
  };
  try {
    if (
      job.repoId !== repoId ||
      job.sources.length > 64 ||
      job.sources.some((p) => p.size > MAX_MERGED_BYTES)
    )
      throw new Error("Invalid compaction sources");
    const limits = { ...MERGER_LIMITS };
    if (devHooksEnabled(env) && (await repo.takeFault("compact_unique_limit")))
      limits.max_unique_objects = 1;
    if (job.sources.reduce((n, p) => n + p.objectCount, 0) > limits.max_objects)
      throw new Error("Compaction input metadata limit exceeded");
    merger = new PackMerger(JSON.stringify(limits));
    for (const pack of job.sources) {
      reads.addPack(pack.id, pack.size);
      const expected = 1072 + 28 * pack.objectCount;
      if (expected > 1072 + 28 * MERGER_LIMITS.max_unique_objects)
        throw new Error("Source idx exceeds limit");
      const index = await bodyBytes(
        await s3.request("GET", pack.idxKey),
        expected,
      );
      s3.readBytes += index.length;
      merger.add_pack(pack.size, index);
      sample();
    }
    const uniqueObjects = merger.seal();
    const read = async (packIndex: number, offset: number, length: number) => {
      const pack = job.sources[packIndex];
      if (
        !pack ||
        offset < 12 ||
        length <= 0 ||
        length > WINDOW ||
        offset + length > pack.size - 20
      )
        throw new Error("Invalid merger range");
      return reads.ranges([{ pack_id: pack.id, offset, length }]);
    };
    const stream = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            if (!merger) throw new Error("Merger unavailable");
            for (;;) {
              const request = merger.next_request();
              sample();
              const pending = merger.take_output();
              sample();
              if (pending.length) {
                controller.enqueue(pending);
                return;
              }
              if (request === undefined) {
                result = merger.finish();
                sample();
                idx = result.idx();
                summary = JSON.parse(result.summary());
                const tail = result.tail();
                result.free();
                result = undefined;
                merger.free();
                merger = undefined;
                if (tail.length) controller.enqueue(tail);
                controller.close();
                return;
              }
              const q: { pack: number; offset: number; length: number } =
                JSON.parse(request);
              merger.provide(await read(q.pack, q.offset, q.length));
              sample();
            }
          } catch (error) {
            sourceError = error;
            controller.error(error);
          }
        },
      },
      { highWaterMark: 0 },
    );
    const upload = await s3.upload(keys.key, stream, ctx);
    reads.close();
    uploaded = true;
    if (!idx || !summary || upload.bytes !== summary.output_bytes)
      throw new Error("Merged upload length mismatch");
    const put = await s3.request("PUT", keys.idxKey, {}, { body: idx });
    await put.body?.cancel();
    if (!put.ok) throw new Error("Merged idx upload failed");
    if (Number(summary.objects) !== uniqueObjects)
      throw new Error("Merger count changed after admission");
    const mergeEnd = performance.now();
    let cloneSafe = false;
    const live = await repo.listPacks();
    let attestationRequests = 0,
      attestationReadBytes = 0;
    const tips =
      live.length === job.sources.length && job.tipCount
        ? await repo.compactionTips(job.id, job.fence)
        : null;
    if (tips?.length) {
      try {
        const attestation = await reachableObjectCount(
          repoId,
          env,
          repo,
          tips,
          8000 - s3.requests,
        );
        cloneSafe = attestation.objects === summary.objects;
        attestationRequests = attestation.s3Requests;
        attestationReadBytes = attestation.s3ReadBytes;
      } catch {
        cloneSafe = false;
        console.error(
          JSON.stringify({ event: "clone-pack-attestation-failed", id }),
        );
      } finally {
        // A failed optional attestation can fall back, but it cannot swallow
        // the isolate's resource guard before allocating the swap payload.
        sample();
      }
    }
    if (
      devHooksEnabled(env) &&
      (await repo.takeFault("compact_pause_before_swap"))
    ) {
      await repo.compactionPhase(job.id, job.fence, "ready");
      const until = Date.now() + 10_000;
      while (!(await repo.takeFault("compact_release"))) {
        if (Date.now() > until)
          throw new Error("Compaction test barrier timed out");
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
    const rows = idxEntries(idx, upload.bytes);
    const metrics = {
      ...summary,
      s3Requests: s3.requests + attestationRequests,
      s3ReadBytes: s3.readBytes + reads.s3ReadBytes + attestationReadBytes,
      attestationRequests,
      attestationReadBytes,
      wasmLinearMemory: peak,
      combinedBudgetBytes: peak + JS_BUDGET,
      uniqueObjectLimit: MERGER_LIMITS.max_unique_objects,
      inputObjectLimit: MERGER_LIMITS.max_objects,
      metadataLimitBytes: MERGER_LIMITS.max_metadata_bytes,
      mergeWallMs: mergeEnd - started,
      wallMs: performance.now() - started,
    };
    commitStarted = true;
    const applied = await env.REPOSITORIES.getByName(repoId).commitCompaction(
      job.id,
      job.fence,
      {
        id: outputId,
        ...keys,
        objectCount: Number(summary.objects),
        size: upload.bytes,
        state: "live",
      },
      rows,
      cloneSafe,
      metrics,
      job.generation,
    );
    if (!applied || applied.state === "abandoned") ctx.waitUntil(cleanup());
    return applied;
  } catch (error) {
    await repo
      .failCompaction(
        job.id,
        job.fence,
        String(sourceError ?? error).slice(0, 200),
      )
      .catch(() => {});
    // Never delete an output after an uncertain commit outcome. It may already
    // be registered. Unregistered completed outputs remain invisible for GC.
    if (!commitStarted || isRestoreInProgress(error)) ctx.waitUntil(cleanup());
    console.error(JSON.stringify({ event: "compaction-failed", id, uploaded }));
    throw error;
  } finally {
    reads.close();
    result?.free();
    merger?.free();
  }
}
