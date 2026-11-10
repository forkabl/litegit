import {
  initSync,
  ObjectReader,
  PathLookup,
} from "../../../core/pkg/litegit_core.js";
import coreModule from "../../../core/pkg/litegit_core_bg.wasm";
import { isRestoreInProgress } from "../restore-state";
import {
  type HostOptions,
  PackReadHost,
  PackReadLimitError,
  type Range,
  type Repo,
} from "./pack-read-host";
import type { ObjectType } from "./types";

const wasm = initSync({ module: coreModule });
export function objectReaderMemoryBytes() {
  return wasm.memory.buffer.byteLength;
}

// Events of the core's host-driven ObjectReader and PathLookup (core/src/read),
// which share the pack generator's lookup and range protocol.
export type ObjectReadRequest =
  | { kind: "lookup"; oids: string[] }
  | { kind: "ranges"; ranges: Range[] };
type ReaderEvent =
  | ObjectReadRequest
  | { kind: "object"; oid: string; type: ObjectType; size: number }
  | { kind: "done"; summary: { peak_tracked_memory: number } };
type PathEvent =
  | ObjectReadRequest
  | {
      kind: "done";
      oid: string;
      mode: string;
      summary: { peak_tracked_memory: number };
    };

export interface GitObject {
  type: ObjectType;
  bytes: Uint8Array;
}

/** `code` is the core's error code, such as `MissingObject` or `PathNotFound`. */
export class ObjectReadError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export function coreError(error: unknown): ObjectReadError {
  if (isRestoreInProgress(error)) throw error;
  if (error instanceof ObjectReadError) return error;
  if (error instanceof PackReadLimitError)
    return new ObjectReadError(
      "StorageRequestLimit",
      "Pack read request limit exceeded",
    );
  if (typeof error === "string") {
    try {
      const value: { code?: unknown; message?: unknown } = JSON.parse(error);
      if (typeof value.code === "string")
        return new ObjectReadError(
          value.code,
          String(value.message ?? value.code),
        );
    } catch {
      /* Not a core error. */
    }
  }
  return new ObjectReadError(
    "Host",
    error instanceof Error ? error.message : "object read failed",
  );
}

/** Reads objects and paths of one repository, sharing one storage host (and
 * its range cache) across calls. Close it when the request ends. */
export class ObjectStore {
  private readonly host: PackReadHost;
  peakTrackedMemory = 0;
  private readonly limitsJson: string | undefined;

  constructor(
    repoId: string,
    env: Env,
    repo: Repo,
    options: { host?: HostOptions; limits?: Record<string, number> } = {},
  ) {
    this.host = new PackReadHost(repoId, env, repo, options.host);
    // Stored compaction outputs can exceed the ingress request-body limit.
    this.limitsJson = JSON.stringify({
      max_compressed_bytes: 2 ** 31 - 1,
      ...options.limits,
    });
  }

  close() {
    return this.host.close();
  }
  get lookupRpcs() {
    return this.host.lookupRpcs;
  }

  async answer(
    core: {
      provide_lookup(rows: string): void;
      provide_ranges(bytes: Uint8Array): void;
    },
    event: ObjectReadRequest,
  ) {
    if (event.kind === "lookup")
      core.provide_lookup(await this.host.lookup(event.oids));
    else core.provide_ranges(await this.host.ranges(event.ranges));
  }

  /** Whole objects with their types, keyed by object ID. */
  async read(oids: string[]): Promise<Map<string, GitObject>> {
    let reader: ObjectReader;
    try {
      reader = new ObjectReader(JSON.stringify(oids), this.limitsJson);
    } catch (error) {
      throw coreError(error);
    }
    const objects = new Map<string, GitObject>();
    try {
      for (;;) {
        const event: ReaderEvent = JSON.parse(reader.next_event());
        if (event.kind === "object")
          objects.set(event.oid, {
            type: event.type,
            bytes: reader.take_object(),
          });
        else if (event.kind === "done") {
          this.peakTrackedMemory = Math.max(
            this.peakTrackedMemory,
            event.summary.peak_tracked_memory,
          );
          return objects;
        } else await this.answer(reader, event);
      }
    } catch (error) {
      throw coreError(error);
    } finally {
      reader.free();
    }
  }

  async one(oid: string): Promise<GitObject> {
    const object = (await this.read([oid])).get(oid);
    if (!object)
      throw new ObjectReadError("MissingObject", `object ${oid} is missing`);
    return object;
  }

  /** Consume payloads one at a time. Tree listings need blob sizes, not a map
   * retaining every file body. The same reader batches lookups and range I/O. */
  async sizes(
    oids: string[],
    account: (bytes: number) => void,
  ): Promise<Map<string, number>> {
    const sizes = new Map<string, number>();
    let reader: ObjectReader | undefined;
    try {
      reader = new ObjectReader(JSON.stringify(oids), this.limitsJson);
      for (;;) {
        const event: ReaderEvent = JSON.parse(reader.next_event());
        if (event.kind === "object") {
          account(event.size);
          const bytes = reader.take_object();
          if (event.type !== "blob" || bytes.length !== event.size)
            throw new ObjectReadError("InvalidObject", "Expected a blob");
          sizes.set(event.oid, event.size);
        } else if (event.kind === "done") {
          this.peakTrackedMemory = Math.max(
            this.peakTrackedMemory,
            event.summary.peak_tracked_memory,
          );
          return sizes;
        } else await this.answer(reader, event);
      }
    } catch (error) {
      throw coreError(error);
    } finally {
      reader?.free();
    }
  }

  /** Resolves a file path in a commit to its blob ID and Git mode without
   * reading the blob. Directories and gitlinks fail with `NotBlob`. */
  async path(
    commit: string,
    path: string,
  ): Promise<{ oid: string; mode: string }> {
    let lookup: PathLookup;
    try {
      lookup = new PathLookup(commit, path, this.limitsJson);
    } catch (error) {
      throw coreError(error);
    }
    try {
      for (;;) {
        const event: PathEvent = JSON.parse(lookup.next_event());
        if (event.kind === "done") {
          this.peakTrackedMemory = Math.max(
            this.peakTrackedMemory,
            event.summary.peak_tracked_memory,
          );
          return { oid: event.oid, mode: event.mode };
        }
        await this.answer(lookup, event);
      }
    } catch (error) {
      throw coreError(error);
    } finally {
      lookup.free();
    }
  }
}

/** The value of a header line (`tree`, `object`, ...) of a commit or tag. */
export function objectHeader(
  bytes: Uint8Array,
  name: string,
): string | undefined {
  const text = new TextDecoder().decode(
    bytes.subarray(0, Math.min(bytes.length, 4096)),
  );
  for (const line of text.split("\n")) {
    if (line === "") return undefined;
    if (line.startsWith(`${name} `)) return line.slice(name.length + 1);
  }
  return undefined;
}
