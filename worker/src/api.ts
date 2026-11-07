import { getFile, getOperation, getRefs, postCommit } from "./agent-api";
import { bearerCredential, principalFor } from "./auth";
import { jsonError, methodNotAllowed } from "./errors";
import { REPO_ID } from "./git/types";
import { indexStoredPack, PackIngestError } from "./pack-ingest";
import { MAX_REF_PREFIXES, validRefPrefix } from "./tokens";

const RFC3339 =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/i;
const PITR_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

const unauthorized = () =>
  jsonError(401, "unauthorized", "Missing or invalid token", {
    "WWW-Authenticate": "Bearer",
  });
const forbidden = () =>
  jsonError(403, "forbidden", "This operation needs the admin token");
const invalidId = () =>
  jsonError(400, "invalid_repository_id", "Invalid repository ID");
const notFound = (message = "Not found") =>
  jsonError(404, "not_found", message);

function parseTime(value: unknown): number | undefined {
  if (typeof value !== "string" || !RFC3339.test(value)) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}

/** Reads a small JSON object body; undefined if it is missing or invalid. */
async function jsonBody(
  request: Request,
  limit = 16 * 1024,
  allowEmpty = false,
): Promise<Record<string, unknown> | undefined> {
  const reader = request.body?.getReader();
  const buffer = new Uint8Array(limit);
  let used = 0;
  try {
    if (reader)
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (used + value.length > buffer.length) {
          await reader.cancel();
          return undefined;
        }
        buffer.set(value, used);
        used += value.length;
      }
    if (used === 0 && allowEmpty) return {};
    const value: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        buffer.subarray(0, used),
      ),
    );
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  } finally {
    reader?.releaseLock();
  }
}

export async function repositoryApi(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  pathname: string,
): Promise<Response> {
  const segments = pathname.slice("/api/v1/repos".length).split("/");
  // "" for /api/v1/repos, otherwise ["", id, ...rest]
  const id = segments[1];
  const rest = segments.slice(2);
  if (id !== undefined && !REPO_ID.test(id)) {
    // Validate after authentication so invalid IDs do not bypass the 401.
    const principal = await principalFor(bearerCredential(request), env, null);
    return principal ? invalidId() : unauthorized();
  }
  const principal = await principalFor(
    bearerCredential(request),
    env,
    id ?? null,
  );
  if (!principal) return unauthorized();
  if (id === undefined) {
    if (request.method !== "POST") return methodNotAllowed("POST");
    if (principal.kind !== "admin") return forbidden();
    return createRepository(request, env);
  }
  const repo = env.REPOSITORIES.getByName(id);
  const describe = () => ({
    id,
    remote_url: `${new URL(request.url).origin}/${id}.git`,
  });
  if (rest.length === 0) {
    if (request.method !== "GET") return methodNotAllowed("GET");
    return (await repo.getRefs())
      ? Response.json(describe())
      : notFound("Repository not found");
  }
  // Agent API: any token of the repository may read; commits need write.
  if (rest.length === 1 && rest[0] === "refs") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    return getRefs(repo);
  }
  if (rest.length === 1 && rest[0] === "files") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    return getFile(request, id, repo, env);
  }
  if (rest.length === 1 && rest[0] === "commits") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    return postCommit(request, id, repo, principal, env, ctx);
  }
  if (rest.length === 2 && rest[0] === "operations") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    return getOperation(repo, principal, rest[1] ?? "");
  }
  // Every remaining route manages the repository and needs the admin token.
  if (principal.kind !== "admin") return forbidden();
  if (rest[0] === "tokens" && rest.length === 1) {
    if (request.method === "POST") return createToken(request, repo);
    if (request.method === "GET") {
      const tokens = await repo.listTokens();
      return tokens
        ? Response.json({ tokens })
        : notFound("Repository not found");
    }
    return methodNotAllowed("POST, GET");
  }
  if (rest[0] === "tokens" && rest.length === 2) {
    if (request.method !== "DELETE") return methodNotAllowed("DELETE");
    const tokenId = rest[1] ?? "";
    if (!/^[0-9a-f]{16}$/.test(tokenId)) return notFound("Token not found");
    return (await repo.revokeToken(tokenId))
      ? new Response(null, { status: 204 })
      : notFound("Token not found");
  }
  if (rest[0] === "admin" && rest.length === 2) {
    if (rest[1] === "compact") {
      if (!(await repo.getRefs())) return notFound("Repository not found");
      if (request.method === "GET")
        return Response.json(
          await repo.compactionStatus(
            new URL(request.url).searchParams.get("job") ?? undefined,
          ),
        );
      if (request.method !== "POST") return methodNotAllowed("POST, GET");
      const body = await jsonBody(request, 16 * 1024, true);
      if (!body)
        return jsonError(400, "invalid_request", "Expected a JSON object");
      const mode = body.mode ?? "all";
      if (
        typeof mode !== "string" ||
        !["all", "geometric"].includes(mode) ||
        Object.keys(body).some((k) => k !== "mode")
      )
        return jsonError(
          400,
          "invalid_request",
          "mode must be all or geometric",
        );
      try {
        return Response.json(
          { job: await repo.requestCompaction(mode as "all" | "geometric") },
          { status: 202 },
        );
      } catch {
        return jsonError(
          409,
          "compaction_unavailable",
          "Compaction cannot be scheduled",
        );
      }
    }
    if (request.method !== "POST") return methodNotAllowed("POST");
    if (!(await repo.getRefs())) return notFound("Repository not found");
    if (rest[1] === "restore") return restore(request, env, id);
    if (rest[1] === "rebuild-objects") return rebuildObjects(env, id);
  }
  return notFound();
}

async function createRepository(request: Request, env: Env) {
  const body = await jsonBody(request, 4096);
  if (typeof body?.id !== "string" || !REPO_ID.test(body.id))
    return invalidId();
  const created = await env.REPOSITORIES.getByName(body.id).create(body.id);
  return created
    ? Response.json(
        {
          id: body.id,
          remote_url: `${new URL(request.url).origin}/${body.id}.git`,
        },
        { status: 201 },
      )
    : jsonError(409, "repository_exists", "Repository already exists");
}

async function createToken(
  request: Request,
  repo: DurableObjectStub<import("./repository").Repository>,
) {
  const body = await jsonBody(request);
  if (!body) return jsonError(400, "invalid_request", "Expected a JSON object");
  const { access, ref_prefixes: prefixes, expires_at: expires } = body;
  if (access !== "read" && access !== "write")
    return jsonError(400, "invalid_access", 'access must be "read" or "write"');
  if (
    Object.keys(body).some(
      (key) => !["access", "ref_prefixes", "expires_at"].includes(key),
    )
  )
    return jsonError(400, "invalid_request", "Unknown token field");
  let refPrefixes: string[] | null = null;
  if (prefixes !== undefined && prefixes !== null) {
    if (
      access !== "write" ||
      !Array.isArray(prefixes) ||
      prefixes.length === 0 ||
      prefixes.length > MAX_REF_PREFIXES ||
      !prefixes.every(validRefPrefix)
    )
      return jsonError(
        400,
        "invalid_ref_prefixes",
        `ref_prefixes must be 1 to ${MAX_REF_PREFIXES} refs/ prefixes on a write token`,
      );
    refPrefixes = [...new Set(prefixes)];
  }
  let expiresAt: number | null = null;
  if (expires !== undefined && expires !== null) {
    const parsed = parseTime(expires);
    if (parsed === undefined)
      return jsonError(
        400,
        "invalid_expires_at",
        "expires_at must be an RFC 3339 timestamp",
      );
    expiresAt = parsed;
  }
  const created = await repo.createToken(access, refPrefixes, expiresAt);
  return created
    ? Response.json(created, { status: 201 })
    : notFound("Repository not found");
}

async function restore(request: Request, env: Env, id: string) {
  const body = await jsonBody(request);
  const at = parseTime(body?.at);
  const now = Date.now();
  if (at === undefined || at > now || at < now - PITR_WINDOW_MS)
    return jsonError(
      400,
      "invalid_time",
      "at must be an RFC 3339 timestamp within the last 30 days",
    );
  const repo = env.REPOSITORIES.getByName(id);
  const liveTokens = await repo.tokenIds();
  const prepared = await repo.prepareRestore(at);
  if (!prepared.ok)
    return jsonError(
      501,
      "restore_unavailable",
      `Point-in-time recovery is unavailable: ${prepared.message}`,
    );
  try {
    await repo.restart();
  } catch {
    // Expected: aborting the object fails the call that requested it.
  }
  const restored = env.REPOSITORIES.getByName(id);
  const revokedSinceRestorePoint = await restored.reconcileTokens(liveTokens);
  const refs = await restored.getRefs();
  return Response.json({
    at: new Date(at).toISOString(),
    bookmark: prepared.bookmark,
    undo_bookmark: prepared.undoBookmark,
    tokens_removed: revokedSinceRestorePoint,
    refs: refs?.refs.map(({ name, oid }) => ({ name, oid })) ?? [],
  });
}

async function rebuildObjects(env: Env, id: string) {
  const repo = env.REPOSITORIES.getByName(id);
  const packs = await repo.listPacks();
  const reindexed: {
    id: string;
    rows: Awaited<ReturnType<typeof indexStoredPack>>;
  }[] = [];
  try {
    for (const pack of packs)
      reindexed.push({
        id: pack.id,
        rows: await indexStoredPack(pack.key, pack.idxKey, env),
      });
  } catch (error) {
    if (error instanceof PackIngestError)
      return jsonError(error.status, error.code, error.message);
    throw error;
  }
  const result = await repo.rebuildObjects(
    reindexed.map(({ id: packId, rows }) => ({
      id: packId,
      rows: rows.map(({ oid, offset, endOffset, type, tagTarget }) => ({
        oid,
        offset,
        endOffset,
        type,
        ...(tagTarget ? { tagTarget } : {}),
      })),
    })),
  );
  if (!result.ok)
    return jsonError(
      result.error === "conflict" ? 409 : 500,
      result.error,
      result.message,
    );
  return Response.json({
    packs: result.packs,
    objects: result.objects,
    refs: result.refs,
  });
}
