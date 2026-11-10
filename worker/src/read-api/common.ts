import { validPath } from "../agent-api";
import {
  coreError,
  ObjectReadError,
  ObjectStore,
  objectReaderMemoryBytes,
} from "../git/object-reader";
import type { Repo } from "../git/pack-read-host";
import { validRefName } from "../git/types";
import { isRestoreInProgress } from "../restore-state";

export const HEX_OID = /^[0-9a-fA-F]{40}$/;
export const IMMUTABLE = "private, max-age=31536000, immutable";
export const READ_LIMITS = {
  max_response_bytes: 8 * 1024 * 1024,
  max_tree_entries: 10000,
  max_tree_bytes: 16 * 1024 * 1024,
  max_expanded_bytes: 256 * 1024 * 1024,
  max_storage_requests: 8000,
  deadline_ms: 60000,
} as const;
export class ReadApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly limit?: string,
  ) {
    super(message);
  }
}
export const invalid = (message: string): never => {
  throw new ReadApiError(400, "invalid_request", message);
};
export const missing = (message = "Revision or path not found"): never => {
  throw new ReadApiError(404, "not_found", message);
};
export const tooLarge = (limit: string): never => {
  throw new ReadApiError(
    422,
    "too_large",
    `Read limit exceeded: ${limit}`,
    limit,
  );
};
export function invalidObject(): never {
  throw new ObjectReadError("InvalidObject", "Invalid stored Git object");
}
const CORE_LIMITS: Record<string, string> = {
  ObjectTooLarge: "max_object_bytes",
  ObjectCountLimit: "max_objects",
  MetadataLimit: "max_metadata_bytes",
  MemoryLimit: "max_memory_bytes",
  Allocation: "max_memory_bytes",
  DepthLimit: "max_delta_depth",
  WorkLimit: "max_resolution_steps",
  ExpandedLimit: "max_expanded_bytes",
  OutputLimit: "max_output_bytes",
  StorageRequestLimit: "max_storage_requests",
};
export function failure(error: unknown): Response {
  if (isRestoreInProgress(error)) throw error;
  if (!(error instanceof ReadApiError)) {
    const read = coreError(error);
    const named = /^(max_[a-z_]+) exceeded$/.exec(read.message)?.[1];
    const limit = CORE_LIMITS[read.code]
      ? (named ??
        (read.message === "read API work limit exceeded"
          ? "max_work"
          : CORE_LIMITS[read.code]))
      : undefined;
    error = limit
      ? new ReadApiError(
          422,
          "too_large",
          `Read limit exceeded: ${limit}`,
          limit,
        )
      : read.code === "InvalidPath"
        ? new ReadApiError(
            400,
            "invalid_path",
            "Expected a valid UTF-8 repository path",
          )
        : ["MissingObject", "PathNotFound", "NotBlob"].includes(read.code)
          ? new ReadApiError(404, "not_found", "Revision or path not found")
          : ["InvalidCursor", "CursorMismatch"].includes(read.code)
            ? new ReadApiError(
                400,
                "invalid_cursor",
                "Cursor does not match this request",
              )
            : new ReadApiError(
                502,
                "object_read_failed",
                "Repository objects could not be read",
              );
  }
  const e = error as ReadApiError;
  return Response.json(
    {
      error: e.code,
      message: e.message,
      ...(e.limit ? { limit: e.limit } : {}),
    },
    {
      status: e.status,
      headers: { "Cache-Control": "no-store", Vary: "Authorization" },
    },
  );
}

export function query(url: URL, allowed: string[]) {
  const seen = new Set<string>();
  for (const key of url.searchParams.keys()) {
    if (!allowed.includes(key) || seen.has(key))
      invalid("Unknown or duplicate query parameter");
    seen.add(key);
  }
  return url.searchParams;
}
export function revision(value: string | null): string {
  if (!value) return invalid("A revision is required");
  if (HEX_OID.test(value)) return value;
  if (value === "HEAD") return value;
  if (!validRefName(value.startsWith("refs/") ? value : `refs/heads/${value}`))
    return invalid("Invalid revision");
  return value;
}
export function path(value: string | null): string {
  if (value === null || value === "") return "";
  if (!validPath(value)) return invalid("Invalid repository-relative path");
  return value;
}
export function boolean(value: string | null): boolean {
  if (value === null || value === "false") return false;
  if (value === "true") return true;
  return invalid("Expected true or false");
}
export function pageLimit(value: string | null): number {
  if (value === null) return 30;
  if (!/^(?:[1-9][0-9]?|100)$/.test(value))
    return invalid("limit must be an integer from 1 to 100");
  return Number(value);
}

/** Count JSON allocation before stringify, including control-character escapes. */
export function jsonResponse(value: unknown, immutable: boolean): Response {
  let budget: number = READ_LIMITS.max_response_bytes;
  const use = (n: number) => {
    budget -= n;
    if (budget < 0) tooLarge("max_response_bytes");
  };
  function string(s: string) {
    use(2);
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c === 34 || c === 92 || [8, 9, 10, 12, 13].includes(c)) use(2);
      else if (c < 32) use(6);
      else if (c < 128) use(1);
      else if (c < 2048) use(2);
      else if (
        c >= 0xd800 &&
        c <= 0xdbff &&
        s.charCodeAt(i + 1) >= 0xdc00 &&
        s.charCodeAt(i + 1) <= 0xdfff
      ) {
        use(4);
        i++;
      } else use(c >= 0xd800 && c <= 0xdfff ? 6 : 3);
    }
  }
  function visit(v: unknown) {
    if (typeof v === "string") string(v);
    else if (Array.isArray(v)) {
      use(2 + v.length);
      for (const item of v) visit(item);
    } else if (v !== null && typeof v === "object") {
      use(2);
      for (const [key, item] of Object.entries(v))
        if (item !== undefined) {
          string(key);
          use(2);
          visit(item);
        }
    } else use(String(v).length);
  }
  visit(value);
  return Response.json(value, {
    headers: {
      "Cache-Control": immutable ? IMMUTABLE : "no-store",
      Vary: "Authorization",
    },
  });
}

export class ReadContext {
  readonly store: ObjectStore;
  private readonly abort = new AbortController();
  private readonly timer: ReturnType<typeof setTimeout>;
  private expanded = 0;
  private peakTrackedMemory = 0;
  private peakWasmMemory = 0;
  private readonly cancel = () => this.abort.abort();
  constructor(
    readonly repo: Repo,
    readonly repoId: string,
    env: Env,
    private readonly signal: AbortSignal,
    private readonly diagnostics = false,
  ) {
    this.timer = setTimeout(this.cancel, READ_LIMITS.deadline_ms);
    signal.addEventListener("abort", this.cancel, { once: true });
    if (signal.aborted) this.cancel();
    this.store = new ObjectStore(repoId, env, repo, {
      host: {
        requestBudget: READ_LIMITS.max_storage_requests,
        concurrency: 2,
        prefetchLocations: true,
        cacheBytes: 4 * 1024 * 1024,
        signal: this.abort.signal,
      },
      limits: {
        max_memory_bytes: 32 * 1024 * 1024,
        max_metadata_bytes: 8 * 1024 * 1024,
        base_cache_bytes: 4 * 1024 * 1024,
        max_expanded_bytes: READ_LIMITS.max_expanded_bytes,
      },
    });
  }
  check() {
    this.peakWasmMemory = Math.max(
      this.peakWasmMemory,
      objectReaderMemoryBytes(),
    );
    if (this.peakWasmMemory > 64 * 1024 * 1024)
      tooLarge("max_wasm_memory_bytes");
    if (this.abort.signal.aborted)
      throw new ReadApiError(
        422,
        "too_large",
        "Read limit exceeded: deadline_ms",
        "deadline_ms",
      );
  }
  observeTracked(bytes: number) {
    this.peakTrackedMemory = Math.max(this.peakTrackedMemory, bytes);
  }
  response(value: unknown, immutable: boolean) {
    this.check();
    const response = jsonResponse(value, immutable);
    // Numeric diagnostics only, gated on both authenticated admin and dev.
    // Tracked core allocations and Wasm capacity are not total isolate RSS.
    if (this.diagnostics) {
      response.headers.set(
        "X-Litegit-Read-Lookup-Rpcs",
        String(this.store.lookupRpcs),
      );
      response.headers.set(
        "X-Litegit-Read-Tracked-Bytes",
        String(Math.max(this.peakTrackedMemory, this.store.peakTrackedMemory)),
      );
      response.headers.set(
        "X-Litegit-Read-Wasm-Bytes",
        String(this.peakWasmMemory),
      );
    }
    return response;
  }
  failure(error: unknown) {
    const response = failure(error);
    if (this.diagnostics) {
      // A failed core session has no final tracked-allocation summary.
      response.headers.set(
        "X-Litegit-Read-Wasm-Bytes",
        String(Math.max(this.peakWasmMemory, objectReaderMemoryBytes())),
      );
    }
    return response;
  }
  account = (bytes: number) => {
    this.check();
    this.expanded += bytes;
    if (this.expanded > READ_LIMITS.max_expanded_bytes)
      throw new ObjectReadError(
        "ExpandedLimit",
        "Expanded read budget exceeded",
      );
  };
  async object(oid: string) {
    this.check();
    const object = await this.store.one(oid);
    this.account(object.bytes.length);
    return object;
  }
  async resolve(rev: string): Promise<string> {
    this.check();
    let oid: string | null = HEX_OID.test(rev) ? rev.toLowerCase() : null;
    if (!oid) {
      if (rev === "HEAD") {
        const refs = await this.repo.getRefs();
        oid = refs?.refs.find((r) => r.name === refs.head)?.oid ?? null;
      } else if (rev.startsWith("refs/")) oid = await this.repo.refOid(rev);
      else {
        // Git's documented DWIM order: refs/name, tags, heads, then remotes.
        for (const name of [
          `refs/${rev}`,
          `refs/tags/${rev}`,
          `refs/heads/${rev}`,
          `refs/remotes/${rev}`,
        ]) {
          oid = await this.repo.refOid(name);
          if (oid) break;
        }
      }
    }
    const seen = new Set<string>();
    for (let depth = 0; oid && depth < 128; depth++) {
      if (seen.has(oid)) invalidObject();
      seen.add(oid);
      const object = await this.object(oid);
      if (object.type === "commit") return oid;
      if (object.type !== "tag") return missing("Revision is not a commit");
      const end = object.bytes.indexOf(10);
      const first = new TextDecoder().decode(
        object.bytes.subarray(0, end < 0 ? object.bytes.length : end),
      );
      const match = /^object ([0-9a-f]{40})$/.exec(first);
      if (!match?.[1]) invalidObject();
      oid = match[1];
    }
    if (oid) tooLarge("max_tag_depth");
    return missing("Revision not found");
  }
  async close() {
    clearTimeout(this.timer);
    this.signal.removeEventListener("abort", this.cancel);
    this.cancel();
    await this.store.close();
  }
}
