import { S3Client, type StorageEnv } from "../s3";
import { packKeys } from "./pack";
import { OID, PackGenerationError } from "./types";

const WINDOW = 1024 * 1024;
const MAX_FETCH = 2 * WINDOW;
const CACHE_BYTES = 8 * WINDOW;
const MAX_BATCH_BYTES = 8 * WINDOW;
const LOOKUP_BATCH = 128;
const MAX_REQUESTS = 8000;

export type Repo = DurableObjectStub<import("../repository").Repository>;
export type Range = { pack_id: string; offset: number; length: number };
type Pack = { key: string; size: number };
type Window = { packId: string; offset: number; length: number };
type Piece = { packId: string; offset: number; length: number; answer: number };
type Cached = { packId: string; offset: number; bytes: Uint8Array };
type HostOptions = {
  requestBudget?: number;
  cacheBytes?: number;
  maxFetchBytes?: number;
  concurrency?: number;
  s3?: S3Client;
};

/** Answers the core's lookup and range requests from the repository's
 * Durable Object and its packs in S3. One host per response; no repository
 * data or I/O handles are shared globally. */
export class PackReadHost {
  private readonly s3: S3Client;
  private readonly packs = new Map<string, Pack>();
  private readonly cache = new Map<string, Cached>();
  private cacheBytes = 0;
  private requests = 0;
  private readonly requestBudget: number;
  private readonly cacheLimit: number;
  private readonly maxFetchBytes: number;
  private readonly concurrency: number;
  s3Requests = 0;
  s3ReadBytes = 0;
  private closed = false;

  constructor(
    private readonly repoId: string,
    env: StorageEnv,
    private readonly repo: Repo,
    options: HostOptions = {},
  ) {
    this.cacheLimit = options.cacheBytes ?? CACHE_BYTES;
    this.requestBudget = options.requestBudget ?? MAX_REQUESTS;
    this.maxFetchBytes = options.maxFetchBytes ?? MAX_FETCH;
    this.concurrency = options.concurrency ?? 6;
    if (
      !Number.isInteger(this.cacheLimit) ||
      this.cacheLimit < 4 * WINDOW ||
      this.cacheLimit > CACHE_BYTES ||
      !Number.isInteger(this.requestBudget) ||
      this.requestBudget < 0 ||
      this.requestBudget > MAX_REQUESTS ||
      !Number.isInteger(this.maxFetchBytes) ||
      this.maxFetchBytes < WINDOW ||
      this.maxFetchBytes > 4 * WINDOW ||
      !Number.isInteger(this.concurrency) ||
      this.concurrency < 1 ||
      this.concurrency > 6
    )
      throw new PackGenerationError("invalid pack read host limits");
    this.s3 = options.s3 ?? new S3Client(env);
  }

  /** Register an immutable source plan when offsets come from a stored idx. */
  addPack(packId: string, size: number) {
    this.open();
    if (!Number.isSafeInteger(size) || size < 32 || size >= 2 ** 31)
      throw new PackGenerationError("invalid source pack size");
    const known = this.packs.get(packId);
    if (known && known.size !== size)
      throw new PackGenerationError("source pack size changed");
    this.packs.set(packId, { key: packKeys(this.repoId, packId).key, size });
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
        this.addPack(row.packId, row.packSize);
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
      (this.cacheBytes + bytes.byteLength > this.cacheLimit ||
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
        previous.length + window.length <= this.maxFetchBytes
      )
        previous.length += window.length;
      else groups.push({ ...window });
    }
    let next = 0;
    const workers = Array.from(
      { length: Math.min(this.concurrency, groups.length) },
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
