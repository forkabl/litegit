import { initSync, PackIndexer } from "../../core/pkg/litegit_core.js";
import coreModule from "../../core/pkg/litegit_core_bg.wasm";
import { S3Client } from "./s3";

const wasm = initSync({ module: coreModule });
const CHUNK_BYTES = 64 * 1024;
const WINDOW_BYTES = 1024 * 1024;
const CACHE_WINDOWS = 8;
export const MAX_PACK_BYTES = 95 * 1024 * 1024;

export interface PackIngestResult {
  packKey: string;
  idxKey: string;
  objects: number;
  packChecksum: string;
  packBytes: number;
  timings: {
    pass1Ms: number;
    pass2Ms: number;
    indexWriteMs: number;
    totalMs: number;
  };
  peakTrackedMemory: number;
  wasmLinearMemory: number;
  s3Requests: number;
  rangeRequests: number;
  rangeBytes: number;
}
interface Summary {
  objects: number;
  pack_checksum: string;
  pack_bytes: number;
  peak_tracked_memory: number;
}

export class PackIngestError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}
function coreError(error: unknown): PackIngestError | undefined {
  if (typeof error !== "string") return;
  try {
    const value: { code?: unknown; message?: unknown } = JSON.parse(error);
    if (typeof value.code !== "string" || typeof value.message !== "string")
      return;
    const status = ["InvalidState", "InvalidLimits"].includes(value.code)
      ? 500
      : ["HostRange", "RangeChecksum"].includes(value.code)
        ? 502
        : /Limit$|TooLarge$|Allocation$/.test(value.code)
          ? 413
          : 400;
    return new PackIngestError(value.code, value.message, status);
  } catch {
    return;
  }
}

// The existing S3 upload implementation uses this overridable entry point for
// every signed request. There are no retries, so the counter measures fetches.
class IngestS3 extends S3Client {
  requests = 0;
  uploadId: string | undefined;
  override request(
    method: string,
    key: string,
    query: Record<string, string> = {},
    init: RequestInit = {},
    timeout: "headers" | "total" = "headers",
  ): Promise<Response> {
    if (query.uploadId) this.uploadId = query.uploadId;
    if (method !== "DELETE" && this.requests >= 8000) {
      throw new PackIngestError(
        "S3RequestLimit",
        "Pack ingest exceeded its S3 request budget",
        413,
      );
    }
    this.requests++;
    return super.request(method, key, query, init, timeout);
  }
}
async function checked(response: Response, status?: number): Promise<Response> {
  if (!response.ok || (status !== undefined && response.status !== status)) {
    await response.body?.cancel();
    throw new PackIngestError("Storage", "Pack storage request failed", 502);
  }
  return response;
}
async function readRange(
  response: Response,
  offset: number,
  length: number,
  total: number,
  reusable?: Uint8Array,
): Promise<Uint8Array> {
  await checked(response, 206);
  if (
    response.headers.get("content-range") !==
    `bytes ${offset}-${offset + length - 1}/${total}`
  ) {
    await response.body?.cancel();
    throw new PackIngestError(
      "StorageRange",
      "Storage returned an incorrect Content-Range",
      502,
    );
  }
  const bytes = reusable ?? new Uint8Array(Math.min(WINDOW_BYTES, total));
  const reader = response.body?.getReader();
  if (!reader)
    throw new PackIngestError(
      "StorageRange",
      "Storage returned no range body",
      502,
    );
  let used = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (used + value.byteLength > length)
        throw new PackIngestError(
          "StorageRange",
          "Storage range body is too long",
          502,
        );
      bytes.set(value, used);
      used += value.byteLength;
    }
    if (used !== length)
      throw new PackIngestError(
        "StorageRange",
        "Storage range body is truncated",
        502,
      );
    return bytes;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Caller authenticates and registers the returned objects before moving refs.
 * Each call owns unique keys, including retries and concurrent calls sharing a prefix.
 */
export async function ingestPack(
  body: ReadableStream<Uint8Array> | null,
  keyPrefix: string,
  env: Env,
  ctx: ExecutionContext,
): Promise<PackIngestResult> {
  if (
    !keyPrefix ||
    keyPrefix.endsWith("/") ||
    keyPrefix.split("/").some((p) => !p || p === "." || p === "..")
  ) {
    throw new PackIngestError("InvalidKey", "Invalid pack key prefix", 400);
  }
  const started = performance.now();
  const packKey = `${keyPrefix}/${crypto.randomUUID()}.pack`;
  const idxKey = `${packKey.slice(0, -5)}.idx`;
  const s3 = new IngestS3(env);
  const indexer = new PackIndexer(
    JSON.stringify({ max_compressed_bytes: MAX_PACK_BYTES }),
    crypto.getRandomValues(new Uint8Array(16)),
  );
  const reader = body?.getReader();
  let sourceError: unknown;
  let output: ReturnType<PackIndexer["finish"]> | undefined;
  let packBytes = 0;
  let peakWasm = wasm.memory.buffer.byteLength;
  const sample = () => {
    peakWasm = Math.max(peakWasm, wasm.memory.buffer.byteLength);
  };
  const indexed = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const next = await reader?.read();
          if (!next || next.done) {
            indexer.end_input();
            sample();
            controller.close();
            return;
          }
          for (
            let offset = 0;
            offset < next.value.byteLength;
            offset += CHUNK_BYTES
          ) {
            indexer.push(next.value.subarray(offset, offset + CHUNK_BYTES));
            sample();
          }
          packBytes += next.value.byteLength;
          controller.enqueue(next.value);
        } catch (error) {
          sourceError = error;
          controller.error(error);
        }
      },
      async cancel(reason) {
        await reader?.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
  try {
    await s3.upload(packKey, indexed, ctx);
    const pass1End = performance.now();
    let rangeRequests = 0;
    let rangeBytes = 0;
    const windows = new Map<number, Uint8Array>();
    for (;;) {
      const json = indexer.next_request();
      sample();
      if (json === undefined) break;
      const { offset, length }: { offset: number; length: number } =
        JSON.parse(json);
      if (
        !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(length) ||
        offset < 0 ||
        length <= 0 ||
        offset + length > packBytes
      ) {
        throw new PackIngestError(
          "CoreRange",
          "Core requested an invalid pack range",
          500,
        );
      }
      const base = Math.floor(offset / WINDOW_BYTES) * WINDOW_BYTES;
      let window = windows.get(base);
      if (!window) {
        // Reuse an evicted allocation before reading: the cache owns at most
        // eight buffers, without depending on GC to reclaim MiB-sized arrays.
        let reusable: Uint8Array | undefined;
        if (windows.size === CACHE_WINDOWS) {
          const oldest = windows.keys().next().value;
          if (oldest !== undefined) {
            reusable = windows.get(oldest);
            windows.delete(oldest);
          }
        }
        const size = Math.min(WINDOW_BYTES, packBytes - base);
        if (rangeBytes + size > 2 * packBytes)
          throw new PackIngestError(
            "ReadWorkLimit",
            "S3 range-read budget exceeded",
            413,
          );
        const response = await s3.request(
          "GET",
          packKey,
          {},
          { headers: { Range: `bytes=${base}-${base + size - 1}` } },
        );
        window = await readRange(response, base, size, packBytes, reusable);
        rangeRequests++;
        rangeBytes += size;
      } else {
        windows.delete(base);
      }
      windows.set(base, window);
      if (offset + length > base + window.byteLength)
        throw new PackIngestError(
          "CoreRange",
          "Core range crosses cache window",
          500,
        );
      indexer.provide(window.subarray(offset - base, offset - base + length));
      sample();
    }
    output = indexer.finish();
    sample();
    const summary: Summary = JSON.parse(output.summary());
    const idx = output.idx();
    sample();
    const pass2End = performance.now();
    const stored = await checked(
      await s3.request("PUT", idxKey, {}, { body: idx }),
    );
    await stored.body?.cancel();
    const ended = performance.now();
    return {
      packKey,
      idxKey,
      objects: summary.objects,
      packChecksum: summary.pack_checksum,
      packBytes: summary.pack_bytes,
      peakTrackedMemory: summary.peak_tracked_memory,
      wasmLinearMemory: peakWasm,
      s3Requests: s3.requests,
      rangeRequests,
      rangeBytes,
      timings: {
        pass1Ms: pass1End - started,
        pass2Ms: pass2End - pass1End,
        indexWriteMs: ended - pass2End,
        totalMs: ended - started,
      },
    };
  } catch (error) {
    await reader?.cancel().catch(() => {});
    // Upload also schedules its own abort. Repeating an abort is safe; deleting
    // both unique object keys handles completed uploads and uncertain PUTs.
    const cleanup = async () => {
      const calls: Promise<unknown>[] = [];
      const remove = async (
        key: string,
        query: Record<string, string> = {},
      ) => {
        const response = await s3.request("DELETE", key, query, {}, "total");
        await response.body?.cancel();
        if (!response.ok && response.status !== 404)
          throw new Error("Pack cleanup failed");
      };
      if (s3.uploadId) calls.push(remove(packKey, { uploadId: s3.uploadId }));
      calls.push(remove(packKey), remove(idxKey));
      const results = await Promise.allSettled(calls);
      if (results.some((r) => r.status === "rejected"))
        console.error(
          JSON.stringify({ event: "pack-cleanup-failed", packKey }),
        );
    };
    ctx.waitUntil(cleanup());
    const cause = sourceError ?? error;
    if (cause instanceof PackIngestError) throw cause;
    const typed = coreError(cause);
    if (typed) throw typed;
    console.error(JSON.stringify({ event: "pack-ingest-failed", packKey }));
    throw new PackIngestError("Storage", "Pack ingest failed", 502);
  } finally {
    output?.free();
    indexer.free();
    reader?.releaseLock();
  }
}

export async function diagnosticPack(
  request: Request,
  keyPrefix: string,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  if (
    !keyPrefix.startsWith("e2e/") ||
    keyPrefix.length <= 4 ||
    keyPrefix.length > 960 ||
    !/^[A-Za-z0-9._~-]+(\/[A-Za-z0-9._~-]+)*$/.test(keyPrefix) ||
    keyPrefix.split("/").some((p) => p === "." || p === "..")
  ) {
    return Response.json({ error: "Invalid pack key prefix" }, { status: 400 });
  }
  if (request.method !== "POST")
    return Response.json(
      { error: "Method not allowed" },
      { status: 405, headers: { Allow: "POST" } },
    );
  const length = request.headers.get("content-length");
  if (length !== null && Number(length) > MAX_PACK_BYTES)
    return Response.json(
      { error: "Pack too large", code: "CompressedLimit" },
      { status: 413 },
    );
  try {
    return Response.json(await ingestPack(request.body, keyPrefix, env, ctx));
  } catch (error) {
    if (!(error instanceof PackIngestError)) throw error;
    return Response.json(
      { error: error.message, code: error.code },
      { status: error.status },
    );
  }
}
