import type { S3Client } from "../s3";
import { type ObjectRow, PackNotImplementedError, REPO_ID } from "./types";

export interface IngestedPack {
  packId: string | null;
  objects: ObjectRow[];
  idx: Uint8Array;
  size: number;
}
export interface PackIngest {
  ingest(stream: ReadableStream<Uint8Array>): Promise<IngestedPack>;
}
export interface PackSource {
  generate(
    wants: readonly string[],
    haves: readonly string[],
  ): Promise<ReadableStream<Uint8Array>>;
}
export type ReadPackRange = (
  offset: number,
  length: number,
) => Promise<Uint8Array>;
// The adapter around wasm-bindgen drives pass 2's range requests in resolve().
export interface PackIndexer {
  push(chunk: Uint8Array): void;
  resolve(readRange: ReadPackRange): Promise<void>;
  finish(): { objects: ObjectRow[]; idx: Uint8Array };
  dispose(): void;
}

export function packKeys(repoId: string, packId: string) {
  if (!REPO_ID.test(repoId) || !REPO_ID.test(packId))
    throw new Error("Invalid pack location");
  const base = `repos/${repoId}/packs/${packId}`;
  return { key: `${base}.pack`, idxKey: `${base}.idx` };
}

export class S3PackIngest implements PackIngest {
  constructor(
    private readonly repoId: string,
    private readonly s3: S3Client,
    private readonly ctx: ExecutionContext,
    private readonly createIndexer?: () => PackIndexer,
  ) {}

  async ingest(stream: ReadableStream<Uint8Array>): Promise<IngestedPack> {
    const reader = stream.getReader();
    let indexer: PackIndexer | undefined;
    let keys: ReturnType<typeof packKeys> | undefined;
    try {
      let first = await reader.read();
      while (!first.done && first.value.length === 0)
        first = await reader.read();
      if (first.done)
        return { packId: null, objects: [], idx: new Uint8Array(), size: 0 };
      if (!this.createIndexer)
        throw new PackNotImplementedError("pack ingestion not implemented");
      indexer = this.createIndexer();
      const activeIndexer = indexer;
      const packId = crypto.randomUUID();
      keys = packKeys(this.repoId, packId);
      let next: ReadableStreamReadResult<Uint8Array> | undefined = first;
      const input = new ReadableStream<Uint8Array>(
        {
          pull: async (controller) => {
            const chunk = next ?? (await reader.read());
            next = undefined;
            if (chunk.done) {
              controller.close();
              return;
            }
            // No tee: indexing and upload consume each chunk with shared backpressure.
            activeIndexer.push(chunk.value);
            controller.enqueue(chunk.value);
          },
          cancel: () => reader.cancel(),
        },
        { highWaterMark: 0 },
      );
      const stored = await this.s3.upload(keys.key, input, this.ctx);
      const packKey = keys.key;
      await indexer.resolve(async (offset, length) => {
        if (
          !Number.isSafeInteger(offset) ||
          !Number.isSafeInteger(length) ||
          offset < 0 ||
          length <= 0 ||
          length > 5 * 1024 * 1024 ||
          offset + length > stored.bytes
        )
          throw new Error("Invalid pack range");
        const response = await this.s3.request(
          "GET",
          packKey,
          {},
          { headers: { Range: `bytes=${offset}-${offset + length - 1}` } },
        );
        if (
          response.status !== 206 ||
          response.headers.get("content-range") !==
            `bytes ${offset}-${offset + length - 1}/${stored.bytes}`
        ) {
          await response.body?.cancel();
          throw new Error("Pack range request failed");
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.length !== length) throw new Error("Truncated pack range");
        return bytes;
      });
      const result = indexer.finish();
      const uploaded = await this.s3.request(
        "PUT",
        keys.idxKey,
        {},
        { body: result.idx },
      );
      await uploaded.body?.cancel();
      if (!uploaded.ok) throw new Error("Pack index upload failed");
      return {
        packId,
        objects: result.objects,
        idx: result.idx,
        size: stored.bytes,
      };
    } catch (error) {
      if (keys) {
        const orphanKeys = [keys.key, keys.idxKey];
        this.ctx.waitUntil(
          Promise.all(
            orphanKeys.map(async (key) => {
              try {
                const response = await this.s3.request(
                  "DELETE",
                  key,
                  {},
                  {},
                  "total",
                );
                await response.body?.cancel();
                if (!response.ok && response.status !== 404)
                  throw new Error("Cleanup failed");
              } catch {
                console.error("Unregistered pack cleanup failed");
              }
            }),
          ),
        );
      }
      throw error;
    } finally {
      try {
        await reader.cancel();
      } catch {
        /* The input may have failed. */
      }
      reader.releaseLock();
      indexer?.dispose();
    }
  }
}

export class UnimplementedPackSource implements PackSource {
  async generate(
    _wants: readonly string[],
    _haves: readonly string[],
  ): Promise<ReadableStream<Uint8Array>> {
    throw new PackNotImplementedError("pack generation not implemented");
  }
}
