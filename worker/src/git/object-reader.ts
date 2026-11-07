import * as core from "../../../core/pkg/litegit_core.js";
import coreModule from "../../../core/pkg/litegit_core_bg.wasm";
import { PackReadHost, type Range, type Repo } from "./pack-read-host";
import type { ObjectType } from "./types";

core.initSync({ module: coreModule });

/** The core's host-driven object reader (core/src/read). It shares the pack
 * generator's lookup and range protocol and yields whole objects. */
interface CoreObjectReader {
  next_event(): string;
  provide_lookup(rowsJson: string): void;
  provide_ranges(bytes: Uint8Array): void;
  take_object(): Uint8Array;
  free(): void;
}
type ReaderEvent =
  | { kind: "lookup"; oids: string[] }
  | { kind: "ranges"; ranges: Range[] }
  | { kind: "object"; oid: string; type: ObjectType; size: number }
  | { kind: "done" };

// Looked up dynamically so this module loads before the reader is merged.
const ObjectReaderClass = (
  core as unknown as {
    ObjectReader?: new (
      oidsJson: string,
      limitsJson?: string,
    ) => CoreObjectReader;
  }
).ObjectReader;

export interface GitObject {
  type: ObjectType;
  bytes: Uint8Array;
}

/** `code` is the core's error code, or `unavailable` before the reader exists. */
export class ObjectReadError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function coreError(error: unknown): ObjectReadError {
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

/** Reads whole objects of one repository, sharing one storage host (and its
 * range cache) across calls. Close it when the request ends. */
export class ObjectStore {
  private readonly host: PackReadHost;

  constructor(repoId: string, env: Env, repo: Repo) {
    this.host = new PackReadHost(repoId, env, repo);
  }

  close() {
    this.host.close();
  }

  async read(oids: string[]): Promise<Map<string, GitObject>> {
    if (!ObjectReaderClass)
      throw new ObjectReadError(
        "unavailable",
        "the object reader is not available yet",
      );
    let reader: CoreObjectReader;
    try {
      reader = new ObjectReaderClass(JSON.stringify(oids));
    } catch (error) {
      throw coreError(error);
    }
    const objects = new Map<string, GitObject>();
    try {
      for (;;) {
        const event: ReaderEvent = JSON.parse(reader.next_event());
        if (event.kind === "lookup")
          reader.provide_lookup(await this.host.lookup(event.oids));
        else if (event.kind === "ranges")
          reader.provide_ranges(await this.host.ranges(event.ranges));
        else if (event.kind === "object")
          objects.set(event.oid, {
            type: event.type,
            bytes: reader.take_object(),
          });
        else if (event.kind === "done") return objects;
        else throw new ObjectReadError("Host", "unknown object reader event");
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
}

export interface TreeEntry {
  mode: string;
  name: string;
  oid: string;
}

/** Parses raw tree object bytes. Names are decoded as UTF-8. */
export function parseTree(bytes: Uint8Array): TreeEntry[] {
  const entries: TreeEntry[] = [];
  const decoder = new TextDecoder();
  let at = 0;
  while (at < bytes.length) {
    const space = bytes.indexOf(0x20, at);
    const nul = bytes.indexOf(0, space + 1);
    if (space < 0 || nul < 0 || nul + 21 > bytes.length)
      throw new ObjectReadError("InvalidObject", "malformed tree");
    const oid = Array.from(bytes.subarray(nul + 1, nul + 21), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
    entries.push({
      mode: decoder.decode(bytes.subarray(at, space)),
      name: decoder.decode(bytes.subarray(space + 1, nul)),
      oid,
    });
    at = nul + 21;
  }
  return entries;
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
