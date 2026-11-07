import {
  initSync,
  ObjectReader,
  PathLookup,
} from "../../../core/pkg/litegit_core.js";
import coreModule from "../../../core/pkg/litegit_core_bg.wasm";
import { isRestoreInProgress } from "../restore-state";
import { PackReadHost, type Range, type Repo } from "./pack-read-host";
import type { ObjectType } from "./types";

initSync({ module: coreModule });

// Events of the core's host-driven ObjectReader and PathLookup (core/src/read),
// which share the pack generator's lookup and range protocol.
type Request =
  | { kind: "lookup"; oids: string[] }
  | { kind: "ranges"; ranges: Range[] };
type ReaderEvent =
  | Request
  | { kind: "object"; oid: string; type: ObjectType; size: number }
  | { kind: "done" };
type PathEvent = Request | { kind: "done"; oid: string; mode: string };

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

function coreError(error: unknown): ObjectReadError {
  if (isRestoreInProgress(error)) throw error;
  if (error instanceof ObjectReadError) return error;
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

  constructor(repoId: string, env: Env, repo: Repo) {
    this.host = new PackReadHost(repoId, env, repo);
  }

  close() {
    return this.host.close();
  }

  private async answer(
    core: {
      provide_lookup(rows: string): void;
      provide_ranges(bytes: Uint8Array): void;
    },
    event: Request,
  ) {
    if (event.kind === "lookup")
      core.provide_lookup(await this.host.lookup(event.oids));
    else core.provide_ranges(await this.host.ranges(event.ranges));
  }

  /** Whole objects with their types, keyed by object ID. */
  async read(oids: string[]): Promise<Map<string, GitObject>> {
    let reader: ObjectReader;
    try {
      reader = new ObjectReader(JSON.stringify(oids));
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
        else if (event.kind === "done") return objects;
        else await this.answer(reader, event);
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

  /** Resolves a file path in a commit to its blob ID and Git mode without
   * reading the blob. Directories and gitlinks fail with `NotBlob`. */
  async path(
    commit: string,
    path: string,
  ): Promise<{ oid: string; mode: string }> {
    let lookup: PathLookup;
    try {
      lookup = new PathLookup(commit, path);
    } catch (error) {
      throw coreError(error);
    }
    try {
      for (;;) {
        const event: PathEvent = JSON.parse(lookup.next_event());
        if (event.kind === "done") return { oid: event.oid, mode: event.mode };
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
