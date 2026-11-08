import { initSync, PackGenerator } from "../../core/pkg/litegit_core.js";
import coreModule from "../../core/pkg/litegit_core_bg.wasm";
import { PackReadHost, type Range, type Repo } from "./git/pack-read-host";
import { MirrorError, type MirrorRun } from "./mirror-state";
import { S3Client, type StorageEnv } from "./s3";

const wasm = initSync({ module: coreModule });
type Event =
  | { kind: "lookup"; oids: string[] }
  | { kind: "ranges"; ranges: Range[] }
  | { kind: "chunk"; length: number }
  | { kind: "done" };

/** Same coalescing host and Rust generator as upload-pack. The adapter pins
 * every lookup result before any S3 read, even across a concurrent compaction. */
export async function mirrorPack(
  repoId: string,
  env: StorageEnv,
  repo: Repo,
  run: MirrorRun,
  wants: string[],
  haves: string[],
  signal: AbortSignal,
) {
  const s3 = new S3Client(env);
  const lookups = new Set<Promise<unknown>>();
  const host = new PackReadHost(
    repoId,
    env,
    {
      lookupObjectLocations: (oids) => {
        signal.throwIfAborted();
        const pending = repo.mirrorObjectLocations(
          run.id,
          run.generation,
          oids,
        );
        lookups.add(pending);
        return pending.finally(() => lookups.delete(pending));
      },
    },
    {
      s3,
      concurrency: 2,
      cacheBytes: 4 * 1024 * 1024,
      requestBudget: 3000,
    },
  );
  // 3,000 logical host calls, each at worst a lookup plus auth/pin RPCs or
  // three S3 attempts. Reserve 1,000 of the Worker's 10,000 subrequests.
  const count = await repo.packReadObjectCount();
  const generator = new PackGenerator(
    JSON.stringify(wants),
    JSON.stringify(haves),
    JSON.stringify({
      max_objects: Math.min(
        100000,
        Math.max(count, wants.length + haves.length, 1),
      ),
      max_compressed_bytes: 2 ** 31 - 1,
      max_memory_bytes: 32 * 1024 * 1024,
      max_metadata_bytes: 16 * 1024 * 1024,
    }),
  );
  let live = true;
  let closing: Promise<void> | undefined;
  let failure: MirrorError | undefined;
  const metrics = {
    bytes: 0,
    storageRequests: 0,
    wasmBytes: wasm.memory.buffer.byteLength,
  };
  const sample = () => {
    signal.throwIfAborted();
    metrics.wasmBytes = Math.max(
      metrics.wasmBytes,
      wasm.memory.buffer.byteLength,
    );
    if (metrics.wasmBytes > 64 * 1024 * 1024)
      throw new MirrorError("mirror_limit");
  };
  const close = () => {
    closing ??= (async () => {
      live = false;
      generator.free();
      await host.close();
      // A lookup can still be installing a durable pack pin after S3 reads
      // have stopped. Drain it before finishMirror releases those pins.
      await Promise.allSettled([...lookups]);
      metrics.storageRequests = s3.requests;
      signal.removeEventListener("abort", aborted);
    })();
    return closing;
  };
  const aborted = () => {
    void close();
  };
  signal.addEventListener("abort", aborted, { once: true });
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          for (;;) {
            if (!live) return;
            sample();
            const event: Event = JSON.parse(generator.next_event());
            sample();
            if (event.kind === "lookup") {
              const rows = await host.lookup(event.oids);
              if (!live) return;
              generator.provide_lookup(rows);
            } else if (event.kind === "ranges") {
              const bytes = await host.ranges(event.ranges);
              if (!live) return;
              generator.provide_ranges(bytes);
            } else if (event.kind === "chunk") {
              const bytes = generator.take_chunk();
              sample();
              if (bytes.length !== event.length || bytes.length > 1024 * 1024)
                throw new MirrorError("mirror_limit");
              metrics.bytes += bytes.length;
              controller.enqueue(bytes);
              return;
            } else if (event.kind === "done") {
              await close();
              controller.close();
              return;
            } else throw new MirrorError("mirror_protocol_error");
          }
        } catch (error) {
          // An early HTTP response cancels this reader deliberately. That
          // cancellation is not a generator error and must not mask the HTTP
          // status that caused it. Still drain all pending I/O in close().
          if (!live) return;
          failure =
            error instanceof MirrorError
              ? error
              : new MirrorError(
                  signal.aborted ? "mirror_timeout" : "mirror_storage_error",
                );
          await close();
          controller.error(failure);
        }
      },
      cancel: close,
    },
    { highWaterMark: 0 },
  );
  return { stream, close, metrics, error: () => failure };
}
