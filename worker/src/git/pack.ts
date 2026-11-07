import {
  ingestPack,
  MAX_PACK_BYTES,
  type PackIngestResult,
} from "../pack-ingest";
import { type ObjectRow, REPO_ID } from "./types";

export interface IngestedPack {
  packId: string | null;
  objects: ObjectRow[];
  size: number;
  /** Ingest phase timings in milliseconds, when a pack was stored. */
  timings?: PackIngestResult["timings"];
}

/** A `Server-Timing` header value for ingest phases plus the DO commit. */
export function serverTiming(
  timings: PackIngestResult["timings"] | undefined,
  commitMs: number,
): string {
  const phases: [string, number][] = timings
    ? [
        ["upload", timings.uploadMs],
        ["pass1", timings.pass1Ms],
        ["pass2", timings.pass2Ms],
        ["pass2-read-wait", timings.pass2ReadWaitMs],
        ["classify", timings.classifyMs],
        ["index-write", timings.indexWriteMs],
        ["ingest", timings.totalMs],
      ]
    : [];
  phases.push(["do-commit", commitMs]);
  return phases.map(([name, ms]) => `${name};dur=${ms.toFixed(1)}`).join(", ");
}
export interface PackIngest {
  ingest(stream: ReadableStream<Uint8Array>): Promise<IngestedPack>;
}
export interface PackSource {
  fullClone?(
    wants: readonly string[],
  ): Promise<ReadableStream<Uint8Array> | null>;
  generate(
    wants: readonly string[],
    haves: readonly string[],
  ): Promise<ReadableStream<Uint8Array>>;
}

export function packKeys(repoId: string, packId: string) {
  if (!REPO_ID.test(repoId) || !REPO_ID.test(packId))
    throw new Error("Invalid pack location");
  const base = `repos/${repoId}/packs/${packId}`;
  return { key: `${base}.pack`, idxKey: `${base}.idx` };
}

/** Receive-pack adapter over `ingestPack`, the single pack ingest path. It
 * stores `repos/<repo-id>/packs/<pack-id>.pack` and `.idx`; failed ingest
 * deletes both. An empty stream is a delete-only push and stores nothing. */
export class S3PackIngest implements PackIngest {
  constructor(
    private readonly repoId: string,
    private readonly env: Env,
    private readonly ctx: ExecutionContext,
  ) {}

  async ingest(stream: ReadableStream<Uint8Array>): Promise<IngestedPack> {
    const reader = stream.getReader();
    let first = await reader.read();
    while (!first.done && first.value.length === 0) first = await reader.read();
    if (first.done) {
      reader.releaseLock();
      return { packId: null, objects: [], size: 0 };
    }
    let pending: Uint8Array | undefined = first.value;
    const body = new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          if (pending) {
            controller.enqueue(pending);
            pending = undefined;
            return;
          }
          const next = await reader.read();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        },
        // Not forwarded: a failed ingest drains the input below instead.
        cancel: () => {},
      },
      { highWaterMark: 0 },
    );
    let result: Awaited<ReturnType<typeof ingestPack>>;
    try {
      result = await ingestPack(
        body,
        `repos/${this.repoId}/packs`,
        this.env,
        this.ctx,
      );
    } catch (error) {
      await drain(reader);
      throw error;
    }
    const packId = result.packKey.slice(
      result.packKey.lastIndexOf("/") + 1,
      -".pack".length,
    );
    if (packKeys(this.repoId, packId).key !== result.packKey)
      throw new Error("Unexpected pack key");
    return {
      packId,
      size: result.packBytes,
      timings: result.timings,
      objects: result.entries.map(
        ({ oid, offset, endOffset, type, tagTarget }) => ({
          oid,
          offset,
          endOffset,
          type,
          ...(tagTarget ? { tagTarget } : {}),
        }),
      ),
    };
  }
}

/** Discards the rest of a rejected upload, up to MAX_PACK_BYTES, so the client
 * finishes sending and reads the status report instead of a broken pipe. */
async function drain(reader: ReadableStreamDefaultReader<Uint8Array>) {
  let discarded = 0;
  try {
    while (discarded <= MAX_PACK_BYTES) {
      const next = await reader.read();
      if (next.done) return;
      discarded += next.value.byteLength;
    }
  } catch {
    /* The client may have gone away. */
  } finally {
    await reader.cancel().catch(() => {});
  }
}
