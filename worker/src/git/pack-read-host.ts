import { S3Client, StorageCancelled, type StorageEnv } from "../s3";
import { packKeys } from "./pack";
import { type ObjectLocation, OID, PackGenerationError } from "./types";

const WINDOW = 1024 * 1024;
const MAX_FETCH = 2 * WINDOW;
const CACHE_BYTES = 8 * WINDOW;
const MAX_BATCH_BYTES = 8 * WINDOW;
const LOOKUP_BATCH = 128;
const MAX_REQUESTS = 8000;
const MAX_CACHED_LOCATIONS = 4096;

export type Repo = DurableObjectStub<import("../repository").Repository>;
export class PackReadLimitError extends PackGenerationError {}
export type Range = { pack_id: string; offset: number; length: number };
type Pack = { key: string; size: number };
type Window = { packId: string; offset: number; length: number };
type Piece = { packId: string; offset: number; length: number; answer: number };
type Cached = { packId: string; offset: number; bytes: Uint8Array };
export type HostOptions = {
  requestBudget?: number;
  cacheBytes?: number;
  maxFetchBytes?: number;
  concurrency?: number;
  s3?: S3Client;
  signal?: AbortSignal;
  prefetchLocations?: boolean;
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
  private rangeRequests = 0;
  lookupRpcs = 0;
  private readonly locations = new Map<string, ObjectLocation | null>();
  private readonly prefetchLocations: boolean;
  private readonly requestBudget: number;
  private readonly cacheLimit: number;
  private readonly maxFetchBytes: number;
  private readonly concurrency: number;
  private readonly initialRequests: number;
  get s3Requests() {
    return this.s3.requests - this.initialRequests;
  }
  private readonly abort = new AbortController();
  private readonly pending = new Set<Promise<unknown>>();
  s3ReadBytes = 0;
  private closed = false;
  private readonly externalSignal: AbortSignal | undefined;
  private readonly cancelExternal = () => this.abort.abort();

  constructor(
    private readonly repoId: string,
    env: StorageEnv,
    private readonly repo: {
      lookupObjectLocations(oids: string[]): Promise<(ObjectLocation | null)[]>;
      lookupObjectLocationsWithNeighbors?(oids: string[]): Promise<{
        locations: (ObjectLocation | null)[];
        nearby: ObjectLocation[];
      }>;
    },
    options: HostOptions = {},
  ) {
    this.cacheLimit = options.cacheBytes ?? CACHE_BYTES;
    this.prefetchLocations = options.prefetchLocations ?? false;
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
    this.initialRequests = this.s3.requests;
    this.externalSignal = options.signal;
    options.signal?.addEventListener("abort", this.cancelExternal, {
      once: true,
    });
    if (options.signal?.aborted) this.abort.abort();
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

  async close() {
    this.closed = true;
    this.abort.abort();
    this.externalSignal?.removeEventListener("abort", this.cancelExternal);
    await Promise.allSettled([...this.pending]);
    this.cache.clear();
    this.packs.clear();
    this.locations.clear();
    this.cacheBytes = 0;
  }
  private open() {
    if (this.closed || this.abort.signal.aborted) throw new StorageCancelled();
  }
  private request(range = false) {
    this.open();
    this.requests++;
    if (range) this.rangeRequests++;
    // Include retries (and any other calls on a shared S3 client), not just
    // logical range reads. At most six in-flight attempts can finish past this
    // checkpoint; the 8,000 ceiling leaves headroom below 10,000 subrequests.
    const extra = Math.max(0, this.s3Requests - this.rangeRequests);
    if (this.requests + extra > this.requestBudget)
      throw new PackReadLimitError("pack read request limit exceeded");
  }

  async lookup(oids: string[]): Promise<string> {
    this.open();
    if (oids.length > 1024 || oids.some((oid) => !OID.test(oid)))
      throw new PackGenerationError("invalid object lookup request");
    const answer = [];
    for (let i = 0; i < oids.length; i += LOOKUP_BATCH) {
      const batch = oids.slice(i, i + LOOKUP_BATCH);
      let rows: (ObjectLocation | null)[];
      if (this.prefetchLocations) {
        // Preserve requested hits across read-ahead eviction of the shared LRU.
        const found = new Map<string, ObjectLocation | null>();
        for (const oid of batch) {
          if (this.locations.has(oid))
            found.set(oid, this.locations.get(oid) ?? null);
        }
        const missing = [...new Set(batch.filter((oid) => !found.has(oid)))];
        if (missing.length) {
          this.request();
          this.lookupRpcs++;
          const reply =
            this.repo.lookupObjectLocationsWithNeighbors && missing.length <= 16
              ? await this.repo.lookupObjectLocationsWithNeighbors(missing)
              : {
                  locations: await this.repo.lookupObjectLocations(missing),
                  nearby: [],
                };
          this.open();
          if (
            reply.locations.length !== missing.length ||
            reply.nearby.length > 256
          )
            throw new PackGenerationError("invalid object lookup reply");
          for (const row of reply.nearby) this.rememberLocation(row.oid, row);
          for (const [index, oid] of missing.entries()) {
            const row = reply.locations[index] ?? null;
            found.set(oid, row);
            this.rememberLocation(oid, row);
          }
        }
        rows = batch.map((oid) => {
          const row = found.get(oid) ?? null;
          this.rememberLocation(oid, row);
          return row;
        });
      } else {
        this.request();
        this.lookupRpcs++;
        rows = await this.repo.lookupObjectLocations(batch);
      }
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

  private rememberLocation(oid: string, row: ObjectLocation | null) {
    this.locations.delete(oid);
    while (this.locations.size >= MAX_CACHED_LOCATIONS) {
      const first = this.locations.keys().next().value;
      if (first === undefined) break;
      this.locations.delete(first);
    }
    this.locations.set(oid, row);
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
    this.request(true);
    const response = await this.s3.request(
      "GET",
      pack.key,
      {},
      {
        headers: {
          Range: `bytes=${range.offset}-${range.offset + range.length - 1}`,
        },
        signal: this.abort.signal,
      },
    );
    const expected = `bytes ${range.offset}-${range.offset + range.length - 1}/${pack.size}`;
    const received = response.headers.get("content-range");
    if (this.closed) {
      await response.body?.cancel();
      throw new StorageCancelled();
    }
    if (response.status !== 206 || received !== expected) {
      await response.body?.cancel();
      // Storage metadata only: no credentials or object contents.
      throw new PackGenerationError(
        `pack range request failed: status ${response.status}, closed ${this.closed}, content-range ${received ?? "none"}, expected ${expected}`,
      );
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
          const reading = this.fetch(group);
          this.pending.add(reading);
          let bytes: Uint8Array;
          try {
            bytes = await reading;
          } finally {
            this.pending.delete(reading);
          }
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
