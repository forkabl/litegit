import { initSync, PackGenerator } from "../../../core/pkg/litegit_core.js";
import coreModule from "../../../core/pkg/litegit_core_bg.wasm";
import { S3Client } from "../s3";
import { type PackSource, packKeys } from "./pack";
import { OID, PackGenerationError } from "./types";

initSync({ module: coreModule });
const WINDOW = 1024 * 1024;
const MAX_FETCH = 2 * WINDOW;
const CACHE_BYTES = 8 * WINDOW;
const MAX_BATCH_BYTES = 8 * WINDOW;
const LOOKUP_BATCH = 128;
const MAX_REQUESTS = 8000;

type Repo = DurableObjectStub<import("../repository").Repository>;
type Range = { pack_id: string; offset: number; length: number };
type Event =
  | { kind: "lookup"; oids: string[] }
  | { kind: "ranges"; ranges: Range[] }
  | { kind: "chunk"; length: number }
  | { kind: "done"; summary: Record<string, number | string> };
type Pack = { key: string; size: number };
type Window = { packId: string; offset: number; length: number };
type Piece = { packId: string; offset: number; length: number; answer: number };
type Cached = { packId: string; offset: number; bytes: Uint8Array };

/** One host per response; no repository data or I/O handles are shared globally. */
class PackReadHost {
  private readonly s3: S3Client;
  private readonly packs = new Map<string, Pack>();
  private readonly cache = new Map<string, Cached>();
  private cacheBytes = 0;
  private requests = 0;
  s3Requests = 0;
  s3ReadBytes = 0;
  private closed = false;

  constructor(
    private readonly repoId: string,
    env: Env,
    private readonly repo: Repo,
    private readonly requestBudget = MAX_REQUESTS,
  ) {
    this.s3 = new S3Client(env);
  }

  close() {
    this.closed = true;
    this.cache.clear();
    this.packs.clear();
    this.cacheBytes = 0;
  }
  private open() {
    if (this.closed) throw new PackGenerationError("pack generation cancelled");
  }
  private request() {
    this.open();
    if (++this.requests > this.requestBudget)
      throw new PackGenerationError("pack generation request limit exceeded");
  }

  async lookup(oids: string[]): Promise<string> {
    if (oids.length > 1024 || oids.some((oid) => !OID.test(oid)))
      throw new PackGenerationError("invalid object lookup request");
    const answer = [];
    for (let i = 0; i < oids.length; i += LOOKUP_BATCH) {
      this.request();
      const rows = await this.repo.lookupObjectLocations(
        oids.slice(i, i + LOOKUP_BATCH),
      );
      this.open();
      for (const row of rows) {
        if (!row) {
          answer.push(null);
          continue;
        }
        this.packs.set(row.packId, {
          key: packKeys(this.repoId, row.packId).key,
          size: row.packSize,
        });
        answer.push({
          pack_id: row.packId,
          offset: row.offset,
          end_offset: row.endOffset,
          type: row.type,
        });
      }
    }
    return JSON.stringify(answer);
  }

  private cached(
    packId: string,
    offset: number,
    length: number,
  ): Uint8Array | undefined {
    for (const [key, cached] of this.cache) {
      if (
        cached.packId === packId &&
        offset >= cached.offset &&
        offset + length <= cached.offset + cached.bytes.byteLength
      ) {
        this.cache.delete(key);
        this.cache.set(key, cached);
        return cached.bytes.subarray(
          offset - cached.offset,
          offset - cached.offset + length,
        );
      }
    }
    return undefined;
  }
  private remember(packId: string, offset: number, bytes: Uint8Array) {
    if (this.closed) return;
    while (
      this.cache.size &&
      (this.cacheBytes + bytes.byteLength > CACHE_BYTES ||
        this.cache.size >= 128)
    ) {
      const key = this.cache.keys().next().value;
      if (key === undefined) break;
      const old = this.cache.get(key);
      this.cache.delete(key);
      this.cacheBytes -= old?.bytes.byteLength ?? 0;
    }
    this.cache.set(`${packId}:${offset}`, { packId, offset, bytes });
    this.cacheBytes += bytes.byteLength;
  }
  private async fetch(range: Window): Promise<Uint8Array> {
    const pack = this.packs.get(range.packId);
    if (!pack) throw new PackGenerationError("unknown pack location");
    this.request();
    this.s3Requests++;
    const response = await this.s3.request(
      "GET",
      pack.key,
      {},
      {
        headers: {
          Range: `bytes=${range.offset}-${range.offset + range.length - 1}`,
        },
      },
    );
    if (
      this.closed ||
      response.status !== 206 ||
      response.headers.get("content-range") !==
        `bytes ${range.offset}-${range.offset + range.length - 1}/${pack.size}`
    ) {
      await response.body?.cancel();
      throw new PackGenerationError("pack range request failed");
    }
    const reader = response.body?.getReader();
    if (!reader) throw new PackGenerationError("pack range body missing");
    const bytes = new Uint8Array(range.length);
    let used = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        this.open();
        if (used + value.byteLength > bytes.byteLength)
          throw new PackGenerationError("pack range body too long");
        bytes.set(value, used);
        used += value.byteLength;
      }
      if (used !== bytes.byteLength)
        throw new PackGenerationError("pack range body truncated");
      this.s3ReadBytes += used;
      this.remember(range.packId, range.offset, bytes);
      return bytes;
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  async ranges(ranges: Range[]): Promise<Uint8Array> {
    this.open();
    if (ranges.length > 128)
      throw new PackGenerationError("too many pack ranges");
    let total = 0;
    for (const range of ranges) {
      const pack = this.packs.get(range.pack_id);
      if (
        !pack ||
        !Number.isSafeInteger(range.offset) ||
        !Number.isSafeInteger(range.length) ||
        range.offset < 0 ||
        range.length <= 0 ||
        range.offset + range.length > pack.size
      )
        throw new PackGenerationError("invalid pack range");
      total += range.length;
      if (total > MAX_BATCH_BYTES)
        throw new PackGenerationError("pack range batch too large");
    }
    const answer = new Uint8Array(total);
    const missing = new Map<string, Window>();
    const pieces: Piece[] = [];
    let answerOffset = 0;
    for (const range of ranges) {
      let position = range.offset;
      while (position < range.offset + range.length) {
        const base = Math.floor(position / WINDOW) * WINDOW;
        const pack = this.packs.get(range.pack_id);
        if (!pack) throw new PackGenerationError("unknown pack location");
        const length = Math.min(
          range.offset + range.length - position,
          base + WINDOW - position,
        );
        const cached = this.cached(range.pack_id, position, length);
        if (cached) answer.set(cached, answerOffset);
        else {
          missing.set(`${range.pack_id}:${base}`, {
            packId: range.pack_id,
            offset: base,
            length: Math.min(WINDOW, pack.size - base),
          });
          pieces.push({
            packId: range.pack_id,
            offset: position,
            length,
            answer: answerOffset,
          });
        }
        position += length;
        answerOffset += length;
      }
    }
    // Coalesce adjacent aligned windows, keeping each actual GET bounded.
    const groups: Window[] = [];
    for (const window of [...missing.values()].sort(
      (a, b) => a.packId.localeCompare(b.packId) || a.offset - b.offset,
    )) {
      const previous = groups.at(-1);
      if (
        previous &&
        previous.packId === window.packId &&
        previous.offset + previous.length === window.offset &&
        previous.length + window.length <= MAX_FETCH
      )
        previous.length += window.length;
      else groups.push({ ...window });
    }
    let next = 0;
    const workers = Array.from(
      { length: Math.min(6, groups.length) },
      async () => {
        for (;;) {
          const group = groups[next++];
          if (!group) return;
          const bytes = await this.fetch(group);
          for (const piece of pieces) {
            if (
              piece.packId === group.packId &&
              piece.offset >= group.offset &&
              piece.offset + piece.length <= group.offset + group.length
            ) {
              answer.set(
                bytes.subarray(
                  piece.offset - group.offset,
                  piece.offset - group.offset + piece.length,
                ),
                piece.answer,
              );
            }
          }
        }
      },
    );
    const settled = await Promise.allSettled(workers);
    const failed = settled.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
    this.open();
    return answer;
  }
}

export class S3PackSource implements PackSource {
  constructor(
    private readonly repoId: string,
    private readonly env: Env,
    private readonly repo: Repo,
  ) {}
  async fullClone(
    wants: readonly string[],
  ): Promise<ReadableStream<Uint8Array> | null> {
    const candidate = await this.repo.clonePack([...wants]);
    if (!candidate) return null;
    const response = await new S3Client(this.env).request("GET", candidate.key);
    if (
      !response.ok ||
      !response.body ||
      Number(response.headers.get("content-length")) !== candidate.size
    ) {
      await response.body?.cancel();
      throw new PackGenerationError("Stored clone pack unavailable");
    }
    return response.body;
  }
  async generate(
    wants: readonly string[],
    haves: readonly string[],
  ): Promise<ReadableStream<Uint8Array>> {
    const count = await this.repo.packReadObjectCount();
    const host = new PackReadHost(this.repoId, this.env, this.repo);
    let generator: PackGenerator;
    try {
      generator = new PackGenerator(
        JSON.stringify(wants),
        JSON.stringify(haves),
        JSON.stringify({
          max_compressed_bytes: 2 ** 31 - 1,
          max_objects: Math.min(
            100000,
            Math.max(count, wants.length + haves.length, 1),
          ),
        }),
      );
    } catch {
      host.close();
      throw new PackGenerationError("cannot initialize pack generator");
    }
    const hostRepoId = this.repoId;
    let live = true;
    const release = () => {
      if (live) {
        live = false;
        generator.free();
        host.close();
      }
    };
    return new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            while (live) {
              const event: Event = JSON.parse(generator.next_event());
              if (event.kind === "lookup") {
                const rows = await host.lookup(event.oids);
                if (!live) return;
                generator.provide_lookup(rows);
              } else if (event.kind === "ranges") {
                const bytes = await host.ranges(event.ranges);
                if (!live) return;
                generator.provide_ranges(bytes);
              } else if (event.kind === "chunk") {
                const chunk = generator.take_chunk();
                if (chunk.length !== event.length || chunk.length > 1024 * 1024)
                  throw new PackGenerationError("invalid pack output chunk");
                controller.enqueue(chunk);
                return;
              } else if (event.kind === "done") {
                controller.close();
                release();
                return;
              } else
                throw new PackGenerationError("unknown pack generator event");
            }
          } catch (error) {
            if (!live) return;
            let code = "Host";
            if (typeof error === "string") {
              try {
                code = String(JSON.parse(error).code);
              } catch {}
            }
            console.error(
              JSON.stringify({
                event: "pack-generation-failed",
                repoId: hostRepoId,
                code,
              }),
            );
            release();
            controller.error(new PackGenerationError("pack generation failed"));
          }
        },
        cancel() {
          release();
        },
      },
      { highWaterMark: 0 },
    );
  }
}

/** Counts the reachable closure without reading or inflating blob payloads.
 * Only used before marking a stored pack eligible for the clone fast path. */
export async function reachableObjectCount(
  repoId: string,
  env: Env,
  repo: Repo,
  tips: readonly string[],
  requestBudget: number,
): Promise<{ objects: number; s3Requests: number; s3ReadBytes: number }> {
  const count = await repo.packReadObjectCount();
  const host = new PackReadHost(repoId, env, repo, requestBudget);
  const generator = new PackGenerator(
    JSON.stringify(tips),
    "[]",
    JSON.stringify({
      max_objects: Math.min(100000, Math.max(count, tips.length, 1)),
      max_compressed_bytes: 2 ** 31 - 1,
    }),
    true,
  );
  try {
    for (;;) {
      const event: Event = JSON.parse(generator.next_event());
      if (event.kind === "lookup")
        generator.provide_lookup(await host.lookup(event.oids));
      else if (event.kind === "ranges")
        generator.provide_ranges(await host.ranges(event.ranges));
      else if (event.kind === "done")
        return {
          objects: Number(event.summary.objects),
          s3Requests: host.s3Requests,
          s3ReadBytes: host.s3ReadBytes,
        };
      else throw new PackGenerationError("Unexpected count-only output");
    }
  } finally {
    generator.free();
    host.close();
  }
}
