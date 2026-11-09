import createClient, { type Client } from "openapi-fetch";
import type { components, paths } from "./generated/schema.js";

export type { components, paths };
export type HealthReport = components["schemas"]["HealthReport"];
export type Repository = components["schemas"]["Repository"];
export type Refs = components["schemas"]["Refs"];
export type Person = components["schemas"]["Person"];
export type CommitResult = components["schemas"]["CommitResult"];
export type Operation = components["schemas"]["Operation"];
export type FileMode = components["schemas"]["FileMode"];
export type Token = components["schemas"]["Token"];
export type CreatedToken = components["schemas"]["CreatedToken"];
export type RestoreResult = components["schemas"]["RestoreResult"];
export type RestorePending = components["schemas"]["RestorePending"];
export type RestoreFailed = components["schemas"]["RestoreFailed"];
export type RestoreAborted = components["schemas"]["RestoreAborted"];
export type RestoreOperation =
  | RestoreResult
  | RestorePending
  | RestoreFailed
  | RestoreAborted;
export type MirrorConfig = components["schemas"]["MirrorConfig"];
export type MirrorStatus = components["schemas"]["MirrorStatus"];
export type RebuildResult = components["schemas"]["RebuildResult"];
export type RepositoryStatus = components["schemas"]["RepositoryStatus"];
export type JobSummary = components["schemas"]["JobSummary"];
export type CompactionJob = components["schemas"]["CompactionJob"];
export type CompactionStatus = components["schemas"]["CompactionStatus"];
export type DurabilityJob = components["schemas"]["DurabilityJob"];
export type DurabilityStatus = components["schemas"]["DurabilityStatus"];
export type ReadCommit = components["schemas"]["ReadCommit"];
export type CommitLog = components["schemas"]["CommitLog"];
export type ReadTree = components["schemas"]["ReadTree"];
export type ReadTreeEntry = components["schemas"]["ReadTreeEntry"];
export type Comparison = components["schemas"]["Comparison"];
export type ComparedFile = components["schemas"]["ComparedFile"];
export type MergeBase = components["schemas"]["MergeBase"];
export type LogInput = NonNullable<
  paths["/api/v1/repos/{id}/commits"]["get"]["parameters"]["query"]
>;
export type TreeInput = NonNullable<
  paths["/api/v1/repos/{id}/tree"]["get"]["parameters"]["query"]
>;
export type CompareInput = NonNullable<
  paths["/api/v1/repos/{id}/compare"]["get"]["parameters"]["query"]
>;
export type MergeBaseInput = NonNullable<
  paths["/api/v1/repos/{id}/merge-base"]["get"]["parameters"]["query"]
>;

export interface TokenInput {
  access: "read" | "write";
  /** Write tokens only, for example `["refs/heads/agent/"]`. */
  refPrefixes?: string[];
  expiresAt?: Date | string;
}

export interface LitegitOptions {
  /** Worker origin, for example `https://litegit.example.workers.dev`. */
  baseUrl: string;
  token: string;
  fetch?: typeof globalThis.fetch;
}

/** File content as bytes, or a string encoded as UTF-8. */
export type Content = Uint8Array | string;

export type Change =
  | { op: "put"; path: string; content: Content; executable?: boolean }
  | { op: "delete"; path: string };

export interface CommitInput {
  /** Required. Reuse the same key to retry a request whose response was lost. */
  idempotencyKey: string;
  branch: string;
  /** Current branch commit, or null if the branch must not exist yet. */
  expectedHead: string | null;
  message: string;
  author: Person;
  committer?: Person;
  changes: Change[];
}

export interface FileContent {
  bytes: Uint8Array;
  commit: string;
  blob: string;
  mode: FileMode;
}

/** A non-2xx response. `code` is the JSON `error` field when present. */
export class LitegitError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly body: unknown;

  constructor(status: number, body: unknown, operation = "request") {
    const fields = isRecord(body) ? body : {};
    const code = typeof fields.error === "string" ? fields.error : undefined;
    const detail =
      typeof fields.message === "string" ? `: ${fields.message}` : "";
    super(
      `Litegit ${operation} failed: HTTP ${status}${code ? ` ${code}` : ""}${detail}`,
    );
    this.name = "LitegitError";
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

/** The branch was not at the expected head. Nothing was written. */
export class ConflictError extends LitegitError {
  readonly currentHead: string | null;

  constructor(
    status: number,
    body: components["schemas"]["ConflictError"],
    operation?: string,
  ) {
    super(status, body, operation);
    this.name = "ConflictError";
    this.currentHead = body.current_head;
  }
}

/** The idempotency key was already used with a different request body. */
export class IdempotencyKeyReusedError extends LitegitError {
  constructor(status: number, body: unknown, operation?: string) {
    super(status, body, operation);
    this.name = "IdempotencyKeyReusedError";
  }
}

/** Typed client for the Litegit API. Methods throw LitegitError on failure. */
export class Litegit {
  /** Generated openapi-fetch client, for requests the helpers do not cover. */
  readonly raw: Client<paths>;

  constructor({ baseUrl, token, fetch }: LitegitOptions) {
    this.raw = createClient<paths>({
      baseUrl,
      headers: { Authorization: `Bearer ${token}` },
      ...(fetch ? { fetch } : {}),
    });
  }

  /** Construct this client with MONITOR_TOKEN. Degraded reports are data. */
  async health(): Promise<HealthReport> {
    const { data, error, response } = await this.raw.GET("/api/v1/health");
    if (
      response.status === 503 &&
      isRecord(error) &&
      "status" in error &&
      "checks" in error &&
      ["ok", "degraded", "failing"].includes(String(error.status)) &&
      Array.isArray(error.checks)
    )
      return error as HealthReport;
    return ok(data, error, response, "health");
  }

  async createRepo(id: string): Promise<Repository> {
    const { data, error, response } = await this.raw.POST("/api/v1/repos", {
      body: { id },
    });
    return ok(data, error, response, "createRepo");
  }

  async getRepo(id: string): Promise<Repository> {
    const { data, error, response } = await this.raw.GET("/api/v1/repos/{id}", {
      params: { path: { id } },
    });
    return ok(data, error, response, "getRepo");
  }

  async configureMirror(
    id: string,
    config: MirrorConfig,
  ): Promise<MirrorStatus> {
    const { data, error, response } = await this.raw.PUT(
      "/api/v1/repos/{id}/mirror",
      { params: { path: { id } }, body: config },
    );
    return ok(data, error, response, "configureMirror");
  }
  async mirror(id: string): Promise<MirrorStatus> {
    const { data, error, response } = await this.raw.GET(
      "/api/v1/repos/{id}/mirror",
      { params: { path: { id } } },
    );
    return ok(data, error, response, "mirror");
  }
  async deleteMirror(id: string): Promise<void> {
    const { error, response } = await this.raw.DELETE(
      "/api/v1/repos/{id}/mirror",
      { params: { path: { id } } },
    );
    if (!response.ok) ok(undefined, error, response, "deleteMirror");
  }

  async refs(id: string): Promise<Refs> {
    const { data, error, response } = await this.raw.GET(
      "/api/v1/repos/{id}/refs",
      { params: { path: { id } } },
    );
    return ok(data, error, response, "refs");
  }

  async readFile(
    id: string,
    { ref, path }: { ref: string; path: string },
  ): Promise<FileContent> {
    const { data, error, response } = await this.raw.GET(
      "/api/v1/repos/{id}/files",
      {
        params: { path: { id }, query: { ref, path } },
        parseAs: "arrayBuffer",
      },
    );
    const bytes = new Uint8Array(ok(data, error, response, "readFile"));
    return {
      bytes,
      commit: header(response, "X-Litegit-Commit"),
      blob: header(response, "X-Litegit-Blob"),
      mode: header(response, "X-Litegit-Mode") as FileMode,
    };
  }

  async commit(id: string, input: CommitInput): Promise<CommitResult> {
    if (!input.idempotencyKey)
      throw new TypeError("commit requires an idempotencyKey");
    const { data, error, response } = await this.raw.POST(
      "/api/v1/repos/{id}/commits",
      {
        params: {
          path: { id },
          header: { "Idempotency-Key": input.idempotencyKey },
        },
        body: {
          branch: input.branch,
          expected_head: input.expectedHead,
          message: input.message,
          author: input.author,
          ...(input.committer ? { committer: input.committer } : {}),
          changes: input.changes.map((change) =>
            change.op === "put"
              ? {
                  op: "put" as const,
                  path: change.path,
                  content_base64: toBase64(change.content),
                  ...(change.executable === undefined
                    ? {}
                    : { executable: change.executable }),
                }
              : { op: "delete" as const, path: change.path },
          ),
        },
      },
    );
    return ok(data, error, response, "commit");
  }

  /** Read a single commit. `commit(id, input)` continues to create commits. */
  async getCommit(id: string, oid: string): Promise<ReadCommit> {
    return this.readRequest(async (signal) => {
      const { data, error, response } = await this.raw.GET(
        "/api/v1/repos/{id}/commits/{oid}",
        { params: { path: { id, oid } }, signal },
      );
      return ok(data, error, response, "getCommit");
    });
  }

  /** One page, including empty work-limited pages with a non-null cursor. */
  async log(id: string, params: LogInput): Promise<CommitLog> {
    return this.readRequest(async (signal) => {
      const { data, error, response } = await this.raw.GET(
        "/api/v1/repos/{id}/commits",
        { params: { path: { id }, query: params }, signal },
      );
      return ok(data, error, response, "log");
    });
  }

  /** Keep the original rev/path binding. A branch move is invalid_cursor,
   * never an implicit continuation through a different history. */
  async *logPages(id: string, params: LogInput): AsyncGenerator<CommitLog> {
    let cursor = params.cursor;
    let resolved: string | undefined;
    for (;;) {
      const page = await this.log(id, {
        ...params,
        ...(cursor ? { cursor } : {}),
      });
      if (resolved && resolved !== page.resolved)
        throw new LitegitError(502, { error: "invalid_response" }, "logPages");
      resolved = page.resolved;
      if (page.next_cursor && page.next_cursor === cursor)
        throw new LitegitError(502, { error: "invalid_response" }, "logPages");
      yield page;
      if (!page.next_cursor) return;
      cursor = page.next_cursor;
    }
  }

  async *logIterator(id: string, params: LogInput): AsyncGenerator<ReadCommit> {
    for await (const page of this.logPages(id, params)) yield* page.commits;
  }

  async tree(id: string, params: TreeInput): Promise<ReadTree> {
    return this.readRequest(async (signal) => {
      const { data, error, response } = await this.raw.GET(
        "/api/v1/repos/{id}/tree",
        { params: { path: { id }, query: params }, signal },
      );
      return ok(data, error, response, "tree");
    });
  }

  async compare(id: string, params: CompareInput): Promise<Comparison> {
    return this.readRequest(async (signal) => {
      const { data, error, response } = await this.raw.GET(
        "/api/v1/repos/{id}/compare",
        { params: { path: { id }, query: params }, signal },
      );
      return ok(data, error, response, "compare");
    });
  }

  async mergeBase(id: string, params: MergeBaseInput): Promise<MergeBase> {
    return this.readRequest(async (signal) => {
      const { data, error, response } = await this.raw.GET(
        "/api/v1/repos/{id}/merge-base",
        { params: { path: { id }, query: params }, signal },
      );
      return ok(data, error, response, "mergeBase");
    });
  }

  // Reads are safe to retry after transport failure, including a laptop sleep.
  // Busy admission may retry too; other HTTP errors do not. Writes are unchanged.
  private async readRequest<T>(
    request: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await request(AbortSignal.timeout(90000));
      } catch (error) {
        const transport =
          error instanceof TypeError ||
          (error instanceof LitegitError && error.code === "core_busy") ||
          (error instanceof Error &&
            ["AbortError", "TimeoutError"].includes(error.name));
        if (!transport || attempt === 2) throw error;
        await new Promise((resolve) =>
          setTimeout(resolve, 1000 * 2 ** attempt),
        );
      }
    }
  }

  /** Admin token only. The returned `token` secret is shown only once. */
  async createToken(id: string, input: TokenInput): Promise<CreatedToken> {
    const { data, error, response } = await this.raw.POST(
      "/api/v1/repos/{id}/tokens",
      {
        params: { path: { id } },
        body: {
          access: input.access,
          ...(input.refPrefixes ? { ref_prefixes: input.refPrefixes } : {}),
          ...(input.expiresAt
            ? {
                expires_at:
                  input.expiresAt instanceof Date
                    ? input.expiresAt.toISOString()
                    : input.expiresAt,
              }
            : {}),
        },
      },
    );
    return ok(data, error, response, "createToken");
  }

  async listTokens(id: string): Promise<Token[]> {
    const { data, error, response } = await this.raw.GET(
      "/api/v1/repos/{id}/tokens",
      { params: { path: { id } } },
    );
    return ok(data, error, response, "listTokens").tokens;
  }

  /** Revocation applies to every later request. */
  async revokeToken(id: string, tokenId: string): Promise<void> {
    const { error, response } = await this.raw.DELETE(
      "/api/v1/repos/{id}/tokens/{token_id}",
      { params: { path: { id, token_id: tokenId } } },
    );
    if (!response.ok) ok(undefined, error, response, "revokeToken");
  }

  /** Admin-only recovery. Unscheduled failures throw and release the fence.
   * Pending results stay fenced; retry the same key/at or call abortRestore. */
  async restore(
    id: string,
    at: Date | string,
    idempotencyKey: string,
  ): Promise<RestoreOperation> {
    if (!idempotencyKey)
      throw new TypeError("restore requires an idempotencyKey");
    const { data, error, response } = await this.raw.POST(
      "/api/v1/repos/{id}/admin/restore",
      {
        params: { path: { id }, header: { "Idempotency-Key": idempotencyKey } },
        body: { at: at instanceof Date ? at.toISOString() : at },
      },
    );
    return ok(data, error, response, "restore");
  }

  async restoreStatus(
    id: string,
    idempotencyKey: string,
  ): Promise<RestoreOperation> {
    const { data, error, response } = await this.raw.GET(
      "/api/v1/repos/{id}/admin/restore",
      {
        params: { path: { id }, query: { operation: idempotencyKey } },
      },
    );
    return ok(data, error, response, "restoreStatus");
  }

  /** Recover the pre-restore state before releasing a pending restore's fence. */
  async abortRestore(
    id: string,
    idempotencyKey: string,
  ): Promise<RestoreOperation> {
    const { data, error, response } = await this.raw.DELETE(
      "/api/v1/repos/{id}/admin/restore",
      {
        params: { path: { id }, query: { operation: idempotencyKey } },
      },
    );
    return ok(data, error, response, "abortRestore");
  }

  async rebuildObjects(id: string): Promise<RebuildResult> {
    const { data, error, response } = await this.raw.POST(
      "/api/v1/repos/{id}/admin/rebuild-objects",
      { params: { path: { id } } },
    );
    return ok(data, error, response, "rebuildObjects");
  }

  /** Admin only. Refs, packs, mirror delivery, and the latest job of each kind. */
  async status(id: string): Promise<RepositoryStatus> {
    const { data, error, response } = await this.raw.GET(
      "/api/v1/repos/{id}/admin/status",
      { params: { path: { id } } },
    );
    return ok(data, error, response, "status");
  }

  /** Admin only. Returns the queued or already running compaction job. */
  async compact(
    id: string,
    mode: "all" | "geometric" = "all",
  ): Promise<CompactionJob> {
    const { data, error, response } = await this.raw.POST(
      "/api/v1/repos/{id}/admin/compact",
      { params: { path: { id } }, body: { mode } },
    );
    return ok(data, error, response, "compact").job;
  }

  /** The given or latest compaction job and the live packs. */
  async compaction(id: string, jobId?: string): Promise<CompactionStatus> {
    const { data, error, response } = await this.raw.GET(
      "/api/v1/repos/{id}/admin/compact",
      { params: { path: { id }, query: jobId ? { job: jobId } : {} } },
    );
    return ok(data, error, response, "compaction");
  }

  /** Admin only. Schedules GC, a snapshot export, or bucket recovery. */
  async maintain(
    id: string,
    kind: "gc" | "snapshot" | "recover",
  ): Promise<DurabilityJob> {
    const { data, error, response } = await this.raw.POST(
      `/api/v1/repos/{id}/admin/${kind}`,
      { params: { path: { id } } },
    );
    return ok(data, error, response, kind).job;
  }

  /** The given or latest maintenance job of any kind, and the latest snapshot.
   * Pass the job's kind: only the recover path is readable while recovery
   * holds the repository's restore fence. */
  async maintenance(
    id: string,
    jobId?: string,
    kind: "gc" | "snapshot" | "recover" = "gc",
  ): Promise<DurabilityStatus> {
    const { data, error, response } = await this.raw.GET(
      `/api/v1/repos/{id}/admin/${kind}`,
      { params: { path: { id }, query: jobId ? { job: jobId } : {} } },
    );
    return ok(data, error, response, "maintenance");
  }

  async operation(id: string, idempotencyKey: string): Promise<Operation> {
    const { data, error, response } = await this.raw.GET(
      "/api/v1/repos/{id}/operations/{idempotency_key}",
      { params: { path: { id, idempotency_key: idempotencyKey } } },
    );
    return ok(data, error, response, "operation");
  }
}

function ok<T>(
  data: T | undefined,
  error: unknown,
  response: Response,
  operation: string,
): T {
  if (response.ok && data !== undefined) return data;
  if (response.status === 409 && isRecord(error) && error.error === "conflict")
    throw new ConflictError(
      response.status,
      error as components["schemas"]["ConflictError"],
      operation,
    );
  if (response.status === 422)
    throw new IdempotencyKeyReusedError(422, error, operation);
  throw new LitegitError(response.status, error, operation);
}

function header(response: Response, name: string): string {
  const value = response.headers.get(name);
  if (value === null)
    throw new LitegitError(
      response.status,
      { error: "missing_header", message: name },
      "readFile",
    );
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Standard base64 that works in Workers, browsers, and Node. */
export function toBase64(content: Content): string {
  const bytes =
    typeof content === "string" ? new TextEncoder().encode(content) : content;
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
