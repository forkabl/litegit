import { initSync, PackIndexer } from "../../core/pkg/litegit_core.js";
import coreModule from "../../core/pkg/litegit_core_bg.wasm";
import { jsonError, methodNotAllowed, snakeCase } from "./errors";
import type { ObjectType } from "./git/types";
import { S3Client, StorageCancelled, type StorageEnv } from "./s3";

const wasm = initSync({ module: coreModule });
const CHUNK_BYTES = 64 * 1024;
const WINDOW_BYTES = 1024 * 1024;
const CACHE_WINDOWS = 8;
// Pass 2 windows read ahead of the core: 3 MiB more buffers, 3 connections.
const READ_AHEAD = 3;
const MAX_TAG_COMPRESSED_BYTES = 1024 * 1024;
const TRAILER_BYTES = 20;
export const MAX_PACK_BYTES = 95 * 1024 * 1024;

/** One object of an indexed pack. `endOffset` is where its entry ends. */
export interface PackEntry {
  oid: string;
  offset: number;
  endOffset: number;
  type: ObjectType;
  /** Object named by a non-deltified annotated tag. */
  tagTarget?: string;
}
export interface PackIngestResult {
  packKey: string;
  idxKey: string;
  objects: number;
  packChecksum: string;
  packBytes: number;
  /** Wall-clock phases. Pass 1 runs while the pack uploads: `uploadMs` spans
   * both, and `pass1Ms` is the part spent inside the core. `pass2ReadWaitMs`
   * is pass 2 time spent waiting for storage. */
  timings: {
    uploadMs: number;
    pass1Ms: number;
    pass2Ms: number;
    pass2ReadWaitMs: number;
    classifyMs: number;
    indexWriteMs: number;
    totalMs: number;
  };
  peakTrackedMemory: number;
  wasmLinearMemory: number;
  s3Requests: number;
  rangeRequests: number;
  rangeBytes: number;
  entries: PackEntry[];
}
interface Summary {
  objects: number;
  pack_checksum: string;
  pack_bytes: number;
  peak_tracked_memory: number;
}

/** `code` is snake_case, including codes mapped from the Rust core. */
export class PackIngestError extends Error {
  readonly code: string;
  constructor(
    code: string,
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.code = snakeCase(code);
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
// every logical request. The base client counts actual attempts, including retries.
class IngestS3 extends S3Client {
  uploadId: string | undefined;
  override request(
    method: string,
    key: string,
    query: Record<string, string> = {},
    init: RequestInit = {},
    timeout: "headers" | "total" = "headers",
  ): Promise<Response> {
    if (query.uploadId) this.uploadId = query.uploadId;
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
    return bytes.subarray(0, length);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Aligned 1 MiB windows of the stored pack, with an eight-window LRU. */
class PackWindows {
  private closed = false;
  private readonly abort = new AbortController();
  async close() {
    this.closed = true;
    this.abort.abort();
    await Promise.allSettled([...this.loading.values()]);
    this.cache.clear();
    this.spare.length = 0;
  }
  requests = 0;
  bytes = 0;
  /** Time spent waiting for storage reads, for phase timings. */
  waitMs = 0;
  private readonly cache = new Map<number, Uint8Array>();
  private readonly loading = new Map<number, Promise<Uint8Array>>();
  // Evicted allocations reused for later reads, without depending on GC to
  // reclaim MiB-sized arrays.
  private readonly spare: Uint8Array[] = [];
  constructor(
    private readonly s3: IngestS3,
    private readonly packKey: string,
    private readonly packBytes: number,
  ) {}

  /** Returns a window and keeps the next READ_AHEAD windows in flight, so the
   * core resolves one window while the following GETs download. Pass 2 runs
   * after the upload finishes, so these are the request's only connections. */
  async window(base: number): Promise<Uint8Array> {
    if (this.closed) throw new StorageCancelled();
    let window = this.cache.get(base);
    if (window) {
      this.cache.delete(base);
      this.cache.set(base, window);
    } else {
      const started = performance.now();
      window = await (this.loading.get(base) ?? this.load(base));
      this.waitMs += performance.now() - started;
    }
    for (let ahead = 1; ahead <= READ_AHEAD; ahead++)
      this.prefetch(base + ahead * WINDOW_BYTES);
    return window;
  }

  private prefetch(base: number) {
    if (
      this.closed ||
      base >= this.packBytes ||
      this.cache.has(base) ||
      this.loading.has(base) ||
      this.loading.size >= READ_AHEAD ||
      this.bytes + Math.min(WINDOW_BYTES, this.packBytes - base) >
        2 * this.packBytes
    )
      return;
    // A failed read-ahead is retried, and reported, if the core needs it.
    this.load(base).catch(() => {});
  }

  private load(base: number): Promise<Uint8Array> {
    if (this.closed) return Promise.reject(new StorageCancelled());
    const size = Math.min(WINDOW_BYTES, this.packBytes - base);
    if (this.bytes + size > 2 * this.packBytes)
      return Promise.reject(
        new PackIngestError(
          "ReadWorkLimit",
          "S3 range-read budget exceeded",
          413,
        ),
      );
    this.bytes += size;
    const reading = (async () => {
      const response = await this.s3.request(
        "GET",
        this.packKey,
        {},
        {
          headers: { Range: `bytes=${base}-${base + size - 1}` },
          signal: this.abort.signal,
        },
      );
      const window = await readRange(
        response,
        base,
        size,
        this.packBytes,
        this.spare.pop(),
      );
      if (this.closed) throw new StorageCancelled();
      this.requests++;
      this.cache.set(base, window);
      // At most CACHE_WINDOWS cached plus READ_AHEAD in flight.
      while (this.cache.size > CACHE_WINDOWS) {
        const oldest = this.cache.keys().next().value;
        if (oldest === undefined) break;
        const evicted = this.cache.get(oldest);
        this.cache.delete(oldest);
        if (evicted && this.spare.length < 1)
          this.spare.push(new Uint8Array(evicted.buffer));
      }
      return window;
    })();
    this.loading.set(base, reading);
    reading.then(
      () => this.loading.delete(base),
      () => this.loading.delete(base),
    );
    return reading;
  }

  /** Copies `length` bytes at `offset`, crossing window boundaries if needed. */
  async read(offset: number, length: number): Promise<Uint8Array> {
    const out = new Uint8Array(length);
    let done = 0;
    while (done < length) {
      const position = offset + done;
      const base = Math.floor(position / WINDOW_BYTES) * WINDOW_BYTES;
      const window = await this.window(base);
      const start = position - base;
      if (start >= window.byteLength)
        throw new PackIngestError("CoreRange", "Read past pack end", 500);
      const part = window.subarray(start, start + length - done);
      out.set(part, done);
      done += part.byteLength;
    }
    return out;
  }
}

const HEX = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, "0"),
);
function hex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += HEX[byte];
  return out;
}

// Error names and messages from storage, streams, and the core carry no secrets.
function describeError(error: unknown): string {
  return error instanceof Error
    ? `${error.name}: ${error.message}`.slice(0, 500)
    : String(error).slice(0, 500);
}

function indexError(message: string): PackIngestError {
  return new PackIngestError("PackClassification", message, 500);
}

/** Object IDs and offsets from the core's own idx v2 output, in pack order. */
export function idxEntries(
  idx: Uint8Array,
  packBytes: number,
): { oid: string; offset: number; endOffset: number }[] {
  const view = new DataView(idx.buffer, idx.byteOffset, idx.byteLength);
  if (
    idx.byteLength < 1072 ||
    view.getUint32(0) !== 0xff744f63 ||
    view.getUint32(4) !== 2
  )
    throw indexError("Unexpected index format");
  const count = view.getUint32(8 + 255 * 4);
  const oids = 1032;
  const offsets = oids + count * 24;
  const large = offsets + count * 4;
  if (idx.byteLength < large + 40) throw indexError("Truncated index");
  const rows = Array.from({ length: count }, (_, i) => {
    let offset = view.getUint32(offsets + i * 4);
    if (offset & 0x80000000) {
      const at = large + (offset & 0x7fffffff) * 8;
      offset = view.getUint32(at) * 2 ** 32 + view.getUint32(at + 4);
    }
    return {
      oid: hex(idx.subarray(oids + i * 20, oids + i * 20 + 20)),
      offset,
      endOffset: 0,
    };
  });
  rows.sort((a, b) => a.offset - b.offset);
  for (const [i, row] of rows.entries())
    row.endOffset = rows[i + 1]?.offset ?? packBytes - TRAILER_BYTES;
  return rows;
}

const BASE_TYPES: Record<number, ObjectType> = {
  1: "commit",
  2: "tree",
  3: "blob",
  4: "tag",
};

async function tagTarget(compressed: Uint8Array): Promise<string | undefined> {
  const reader = new Blob([compressed])
    .stream()
    .pipeThrough(new DecompressionStream("deflate"))
    .getReader();
  let text = "";
  try {
    while (text.length < 48) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return /^object ([0-9a-f]{40})\n/.exec(text)?.[1];
}

/** Classifies every object of a pack the core has fully validated. A delta's
 * type is its base's type; entry headers are read from the stored pack. */
async function classify(
  idx: Uint8Array,
  objectTypes: Uint8Array,
  packBytes: number,
  windows: PackWindows,
): Promise<PackEntry[]> {
  const rows = idxEntries(idx, packBytes);
  if (rows.length !== objectTypes.length)
    throw indexError("Index and type vector lengths differ");
  const entries: PackEntry[] = [];
  for (const [i, row] of rows.entries()) {
    const flags = objectTypes[i] ?? 0;
    const type = BASE_TYPES[flags & 127];
    if (!type) throw indexError("Unexpected logical object type");
    let target: string | undefined;
    // Logical types come directly from the validated Rust graph. Only full tags
    // need an additional small read for the server's immediate tag target.
    if (flags === 4) {
      const header = await windows.read(
        row.offset,
        Math.min(32, row.endOffset - row.offset),
      );
      let pos = 0;
      let byte = header[pos++] ?? 0;
      if (((byte >> 4) & 7) !== 4)
        throw indexError("Stored tag header changed");
      while (byte & 128) byte = header[pos++] ?? 0;
      const length = row.endOffset - row.offset - pos;
      if (length <= MAX_TAG_COMPRESSED_BYTES)
        target = await tagTarget(await windows.read(row.offset + pos, length));
    }
    entries.push({ ...row, type, ...(target ? { tagTarget: target } : {}) });
  }
  return entries;
}

/** Answers the core's pass-2 range requests from aligned stored-pack windows. */
async function resolveRanges(
  indexer: PackIndexer,
  windows: PackWindows,
  packBytes: number,
  sample: () => void,
): Promise<void> {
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
    const window = await windows.window(base);
    if (offset + length > base + window.byteLength)
      throw new PackIngestError(
        "CoreRange",
        "Core range crosses cache window",
        500,
      );
    indexer.provide(window.subarray(offset - base, offset - base + length));
    sample();
  }
}

/** Re-indexes a registered pack from the bucket with the same core, range
 * reads, and classification as ingest, and requires the stored idx to match
 * byte for byte. Used to rebuild a repository's object table. */
export async function indexStoredPack(
  packKey: string,
  idxKey: string,
  env: StorageEnv,
): Promise<PackEntry[]> {
  const s3 = new IngestS3(env);
  const indexer = new PackIndexer(
    // Compaction can create packs larger than the HTTP ingress ceiling.
    JSON.stringify({ max_compressed_bytes: 2 ** 31 - 1 }),
    crypto.getRandomValues(new Uint8Array(16)),
  );
  let output: ReturnType<PackIndexer["finish"]> | undefined;
  let windows: PackWindows | undefined;
  const sample = () => {};
  try {
    const response = await checked(await s3.request("GET", packKey));
    let packBytes = 0;
    if (!response.body) throw indexError("Stored pack has no body");
    for await (const chunk of response.body) {
      for (let offset = 0; offset < chunk.byteLength; offset += CHUNK_BYTES)
        indexer.push(chunk.subarray(offset, offset + CHUNK_BYTES));
      packBytes += chunk.byteLength;
    }
    indexer.end_input();
    windows = new PackWindows(s3, packKey, packBytes);
    await resolveRanges(indexer, windows, packBytes, sample);
    output = indexer.finish();
    const summary: Summary = JSON.parse(output.summary());
    const idx = output.idx();
    const storedIdx = new Uint8Array(
      await (await checked(await s3.request("GET", idxKey))).arrayBuffer(),
    );
    if (
      storedIdx.byteLength !== idx.byteLength ||
      storedIdx.some((byte, i) => byte !== idx[i])
    )
      throw new PackIngestError(
        "IndexMismatch",
        "Re-indexed pack does not match its stored idx",
        500,
      );
    const entries = await classify(
      idx,
      output.object_types(),
      packBytes,
      windows,
    );
    if (entries.length !== summary.objects)
      throw indexError("Index and summary object counts differ");
    return entries;
  } catch (error) {
    if (error instanceof PackIngestError) throw error;
    const typed = coreError(error);
    if (typed) throw typed;
    console.error(
      JSON.stringify({
        event: "pack-reindex-failed",
        packKey,
        reason: describeError(error),
      }),
    );
    throw new PackIngestError("Storage", "Stored pack re-index failed", 502);
  } finally {
    await windows?.close();
    output?.free();
    indexer.free();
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
  let pass1Ms = 0;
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
  let windows: PackWindows | undefined;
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
            const pushed = performance.now();
            indexer.push(next.value.subarray(offset, offset + CHUNK_BYTES));
            pass1Ms += performance.now() - pushed;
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
    const uploadEnd = performance.now();
    windows = new PackWindows(s3, packKey, packBytes);
    await resolveRanges(indexer, windows, packBytes, sample);

    output = indexer.finish();
    sample();
    const summary: Summary = JSON.parse(output.summary());
    const idx = output.idx();
    sample();
    const pass2End = performance.now();
    const pass2ReadWaitMs = windows.waitMs;
    const rangeRequests = windows.requests;
    const rangeBytes = windows.bytes;
    const entries = await classify(
      idx,
      output.object_types(),
      packBytes,
      windows,
    );
    if (entries.length !== summary.objects)
      throw indexError("Index and summary object counts differ");
    const classifyEnd = performance.now();
    await windows.close();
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
        uploadMs: uploadEnd - started,
        pass1Ms,
        pass2Ms: pass2End - uploadEnd,
        pass2ReadWaitMs,
        classifyMs: classifyEnd - pass2End,
        indexWriteMs: ended - classifyEnd,
        totalMs: ended - started,
      },
      entries,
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
      const failure = results.find((r) => r.status === "rejected");
      if (failure)
        console.error(
          JSON.stringify({
            event: "pack-cleanup-failed",
            packKey,
            reason: describeError(failure.reason),
          }),
        );
    };
    ctx.waitUntil(cleanup());
    const cause = sourceError ?? error;
    if (cause instanceof PackIngestError) throw cause;
    const typed = coreError(cause);
    if (typed) throw typed;
    console.error(
      JSON.stringify({
        event: "pack-ingest-failed",
        packKey,
        reason: describeError(cause),
      }),
    );
    throw new PackIngestError("Storage", "Pack ingest failed", 502);
  } finally {
    await windows?.close();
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
    return jsonError(400, "invalid_pack_key_prefix", "Invalid pack key prefix");
  }
  if (request.method !== "POST") return methodNotAllowed("POST");
  const length = request.headers.get("content-length");
  if (length !== null && Number(length) > MAX_PACK_BYTES)
    return jsonError(413, "compressed_limit", "Pack too large");
  try {
    const { entries, ...result } = await ingestPack(
      request.body,
      keyPrefix,
      env,
      ctx,
    );
    const types = { commit: 0, tree: 0, blob: 0, tag: 0 };
    for (const entry of entries) types[entry.type]++;
    return Response.json({ ...result, types });
  } catch (error) {
    if (!(error instanceof PackIngestError)) throw error;
    return jsonError(error.status, error.code, error.message);
  }
}
