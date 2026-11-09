import { getFile, getOperation, getRefs, postCommit } from "./agent-api";
import { bearerCredential, principalFor } from "./auth";
import { withCore } from "./core-admission";
import { jsonError, methodNotAllowed } from "./errors";
import { REPO_ID } from "./git/types";
import { jsonBody } from "./json-body";
import { validMirrorConfig } from "./mirror-state";
import { indexStoredPack, PackIngestError } from "./pack-ingest";
import { readApi } from "./read-api";
import {
  authFor,
  isRestoreInProgress,
  type RestoreOperation,
} from "./restore-state";
import { MAX_REF_PREFIXES, validRefPrefix } from "./tokens";

const RFC3339 =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/i;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;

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
    rest.length === 2 &&
      rest[0] === "admin" &&
      (rest[1] === "restore" || rest[1] === "recover"),
  );
  if (!principal) return unauthorized();
  if (id === undefined) {
    if (request.method !== "POST") return methodNotAllowed("POST");
    if (principal.kind !== "admin") return forbidden();
    return createRepository(request, env);
  }
  const repo = env.REPOSITORIES.getByName(id);
  const auth = authFor(env, id);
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
    return withCore(request, ctx, "legacy", () =>
      getFile(request, id, repo, env),
    );
  }
  if (rest.length === 1 && rest[0] === "commits") {
    if (request.method === "GET")
      return readApi(
        request,
        ctx,
        env,
        id,
        repo,
        "log",
        principal.generation ?? (await repo.requestGeneration()),
        principal.kind === "admin",
      );
    if (request.method !== "POST") return methodNotAllowed("GET, POST");
    return withCore(request, ctx, "legacy", () =>
      postCommit(request, id, repo, principal, env, ctx),
    );
  }
  if (rest.length === 2 && rest[0] === "commits") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    return readApi(
      request,
      ctx,
      env,
      id,
      repo,
      "commit",
      principal.generation ?? (await repo.requestGeneration()),
      principal.kind === "admin",
      rest[1],
    );
  }
  if (
    rest.length === 1 &&
    ["tree", "compare", "merge-base"].includes(rest[0] ?? "")
  ) {
    if (request.method !== "GET") return methodNotAllowed("GET");
    const op =
      rest[0] === "tree"
        ? "tree"
        : rest[0] === "compare"
          ? "compare"
          : "merge_base";
    return readApi(
      request,
      ctx,
      env,
      id,
      repo,
      op,
      principal.generation ?? (await repo.requestGeneration()),
      principal.kind === "admin",
    );
  }
  if (rest.length === 2 && rest[0] === "operations") {
    if (request.method !== "GET") return methodNotAllowed("GET");
    return getOperation(repo, principal, rest[1] ?? "");
  }
  // Every remaining route manages the repository and needs the admin token.
  if (principal.kind !== "admin") return forbidden();
  if (rest.length === 1 && rest[0] === "mirror") {
    if (!["PUT", "GET", "DELETE"].includes(request.method))
      return methodNotAllowed("PUT, GET, DELETE");
    if (!(await repo.getRefs())) return notFound("Repository not found");
    if (request.method === "GET")
      return Response.json(await repo.mirrorStatus());
    const config =
      request.method === "DELETE"
        ? null
        : await jsonBody(request, { fields: ["url", "refs"] }, 4096);
    if (config !== null && !validMirrorConfig(config, env))
      return jsonError(
        400,
        "invalid_mirror",
        "Expected a GitHub .git URL and refs/heads/* or refs/tags/* scopes",
      );
    const status = await repo.configureMirror(
      config,
      principal.generation ?? (await repo.requestGeneration()),
    );
    return request.method === "DELETE"
      ? new Response(null, { status: 204 })
      : Response.json(status);
  }
  if (rest[0] === "tokens" && rest.length === 1) {
    if (request.method === "POST")
      return createToken(
        request,
        repo,
        auth,
        principal.generation ?? (await repo.requestGeneration()),
      );
    if (request.method === "GET") {
      const tokens = (await repo.initializeAuth())
        ? await auth.listTokens()
        : null;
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
    return (await auth.revokeToken(
      tokenId,
      principal.generation ?? (await repo.requestGeneration()),
    ))
      ? new Response(null, { status: 204 })
      : notFound("Token not found");
  }
  if (rest[0] === "admin" && rest.length === 2) {
    if (rest[1] === "status") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      return repositoryStatus(repo, describe());
    }
    if (["gc", "snapshot", "recover"].includes(rest[1] ?? "")) {
      if (request.method === "GET")
        return Response.json(
          await repo.durabilityStatus(
            new URL(request.url).searchParams.get("job") ?? undefined,
          ),
        );
      if (request.method !== "POST") return methodNotAllowed("POST, GET");
      const body = await jsonBody(request, {
        fields: rest[1] === "gc" ? ["now"] : [],
        allowEmpty: true,
      });
      const now = body.now;
      if (
        now !== undefined &&
        (typeof now !== "number" || !Number.isSafeInteger(now) || now < 0)
      )
        return jsonError(400, "invalid_request", "Invalid GC clock");
      try {
        const job =
          rest[1] === "recover"
            ? await repo.requestBucketRecovery(id)
            : await repo.requestDurability(
                rest[1] as "gc" | "snapshot",
                now as number | undefined,
              );
        return Response.json({ job }, { status: 202 });
      } catch (error) {
        if (isRestoreInProgress(error)) throw error;
        return jsonError(
          409,
          "maintenance_unavailable",
          "Maintenance cannot be scheduled",
        );
      }
    }
    if (rest[1] === "compact") {
      if (!(await repo.getRefs())) return notFound("Repository not found");
      if (request.method === "GET")
        return Response.json(
          await repo.compactionStatus(
            new URL(request.url).searchParams.get("job") ?? undefined,
          ),
        );
      if (request.method !== "POST") return methodNotAllowed("POST, GET");
      const body = await jsonBody(request, {
        fields: ["mode"],
        allowEmpty: true,
      });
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
          {
            job: await repo.requestCompaction(
              mode as "all" | "geometric",
              false,
              principal.generation,
            ),
          },
          { status: 202 },
        );
      } catch (error) {
        if (isRestoreInProgress(error)) throw error;
        return jsonError(
          409,
          "compaction_unavailable",
          "Compaction cannot be scheduled",
        );
      }
    }
    if (rest[1] === "restore") {
      if (request.method === "DELETE") {
        const key = new URL(request.url).searchParams.get("operation") ?? "";
        if (!IDEMPOTENCY_KEY.test(key)) return badRestoreKey();
        const result = await auth.abortRestore(key);
        if (result === "not_found")
          return notFound("Restore operation not found");
        if (result === "not_pending")
          return jsonError(
            409,
            "restore_not_pending",
            "The restore is no longer pending",
          );
        if (result === "busy")
          return jsonError(
            503,
            "restore_in_progress",
            "The restore is currently progressing; retry abort",
          );
        return restoreResponse(result);
      }
      if (request.method === "GET") {
        const key = new URL(request.url).searchParams.get("operation") ?? "";
        const op = await auth.restoreStatus(key);
        return op
          ? restoreResponse(op, true)
          : notFound("Restore operation not found");
      }
      if (request.method !== "POST")
        return methodNotAllowed("POST, GET, DELETE");
      return restore(request, env, id);
    }
    if (request.method !== "POST") return methodNotAllowed("POST");
    if (!(await repo.getRefs())) return notFound("Repository not found");
    if (rest[1] === "rebuild-objects") {
      if (request.body)
        await jsonBody(request, { fields: [], allowEmpty: true });
      return withCore(request, ctx, "legacy", async () =>
        rebuildObjects(
          env,
          id,
          principal.generation ?? (await repo.requestGeneration()),
        ),
      );
    }
  }
  return notFound();
}

interface JobRecord {
  id: string;
  state: string;
  result?: Record<string, string | number | boolean | null>;
  error?: string;
}

function jobSummary(
  kind: string,
  job:
    | (JobRecord & { createdAt?: number; created?: number })
    | null
    | undefined,
) {
  if (!job) return null;
  const created = job.createdAt ?? job.created;
  return {
    id: job.id,
    kind,
    state: job.state,
    created_at: created === undefined ? null : new Date(created).toISOString(),
    error: job.error ?? null,
    result: job.result ?? null,
  };
}

// Read-only overview for operators: the same data as the refs, compaction,
// mirror and maintenance GET endpoints, with the latest job of each kind.
async function repositoryStatus(
  repo: DurableObjectStub<import("./repository").Repository>,
  described: { id: string; remote_url: string },
) {
  const refs = await repo.getRefs();
  if (!refs) return notFound("Repository not found");
  const [compaction, mirror, durability] = await Promise.all([
    repo.compactionStatus(),
    repo.mirrorStatus(),
    repo.durabilityJobs(),
  ]);
  const count = (prefix: string) =>
    refs.refs.filter((ref) => ref.name.startsWith(prefix)).length;
  return Response.json({
    ...described,
    head: refs.head,
    head_oid: refs.refs.find((ref) => ref.name === refs.head)?.oid ?? null,
    refs: {
      total: refs.refs.length,
      branches: count("refs/heads/"),
      tags: count("refs/tags/"),
    },
    packs: {
      live: compaction.packs.length,
      retired: compaction.retired,
      objects: compaction.packs.reduce((sum, p) => sum + p.objectCount, 0),
      bytes: compaction.packs.reduce((sum, p) => sum + p.size, 0),
      clone_ready: compaction.cloneReady,
    },
    mirror,
    latest_snapshot: durability.latestSnapshot || null,
    jobs: {
      compact: jobSummary("compact", compaction.job),
      gc: jobSummary("gc", durability.jobs.gc),
      snapshot: jobSummary("snapshot", durability.jobs.snapshot),
      recover: jobSummary("recover", durability.jobs.recover),
    },
  });
}

async function createRepository(request: Request, env: Env) {
  const body = await jsonBody(request, { fields: ["id"] }, 4096);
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
  auth: DurableObjectStub<import("./repository-auth").RepositoryAuth>,
  generation: number,
) {
  const body = await jsonBody(request, {
    fields: ["access", "ref_prefixes", "expires_at"],
  });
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
  const created = (await repo.initializeAuth())
    ? await auth.createToken(access, refPrefixes, expiresAt, generation)
    : null;
  return created
    ? Response.json(created, { status: 201 })
    : notFound("Repository not found");
}

function badRestoreKey() {
  return jsonError(
    400,
    "invalid_idempotency_key",
    "A valid operation key is required",
  );
}
function restoreResponse(op: RestoreOperation, inspection = false): Response {
  const terminal = ["complete", "failed", "aborted"].includes(op.phase);
  const status = terminal ? op.phase : "pending";
  const http =
    op.phase === "failed" && !inspection
      ? op.error === "restore_unavailable"
        ? 501
        : 502
      : terminal
        ? 200
        : 202;
  return Response.json(
    {
      status,
      operation_id: op.operation_id,
      at: new Date(op.at).toISOString(),
      phase: op.phase,
      action: op.action ?? "restore",
      scheduled: op.scheduled ?? "unknown",
      ...(op.error ? { error: op.error } : {}),
      ...(op.bookmark ? { bookmark: op.bookmark } : {}),
      ...(op.undo_bookmark ? { undo_bookmark: op.undo_bookmark } : {}),
      ...(op.before_session ? { previous_session: op.before_session } : {}),
      ...(op.session ? { session: op.session } : {}),
      ...(op.refs ? { refs: op.refs } : {}),
      ...(op.repository_exists === undefined
        ? {}
        : { repository_exists: op.repository_exists }),
      ...(op.phase === "complete" ? { tokens_removed: 0 } : {}),
    },
    { status: http },
  );
}
async function restore(request: Request, env: Env, id: string) {
  const key = request.headers.get("Idempotency-Key") ?? "";
  if (!IDEMPOTENCY_KEY.test(key))
    return jsonError(
      400,
      "invalid_idempotency_key",
      "A valid Idempotency-Key is required",
    );
  const body = await jsonBody(request, { fields: ["at"] });
  const at = parseTime(body.at);
  if (at === undefined)
    return jsonError(
      400,
      "invalid_time",
      "at must be an RFC 3339 timestamp within the last 30 days",
    );
  const auth = authFor(env, id);
  if (
    !(await auth.restoreStatus(key)) &&
    !(await auth.state()).operation &&
    !(await env.REPOSITORIES.getByName(id).initializeAuth())
  )
    return notFound("Repository not found");
  const result = await auth.restore(key, at);
  if (result === "aborted")
    return jsonError(
      409,
      "restore_aborted",
      "This operation was aborted; use a new key for another restore",
    );
  if (result === "invalid_time")
    return jsonError(400, "invalid_time", "at must be within the last 30 days");
  if (result === "key_reused")
    return jsonError(
      422,
      "idempotency_key_reused",
      "This key was used with a different restore target",
    );
  if (result === "busy")
    return jsonError(
      503,
      "restore_in_progress",
      "Another restore operation is pending",
    );
  return restoreResponse(result);
}

async function rebuildObjects(env: Env, id: string, generation: number) {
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
    if (isRestoreInProgress(error)) throw error;
    if (error instanceof PackIngestError)
      return jsonError(
        502,
        "rebuild_storage_failed",
        "Stored packs could not be verified",
      );
    throw error;
  }
  const result = await env.REPOSITORIES.getByName(id).rebuildObjects(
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
    generation,
  );
  if (!result.ok)
    return jsonError(
      result.error === "conflict" ? 409 : 500,
      result.error === "conflict"
        ? "rebuild_conflict"
        : "rebuild_verification_failed",
      result.error === "conflict"
        ? "The pack set changed during rebuild"
        : "Object table verification failed",
    );
  return Response.json({
    packs: result.packs,
    objects: result.objects,
    refs: result.refs,
  });
}
