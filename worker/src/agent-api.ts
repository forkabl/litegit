// Stage 2 agent API (docs/contract-stage2.md): refs, files, commits, and
// operations. Commits go through the regular ingest path and the same
// Durable Object transaction as receive-pack.
import { CommitBuilder } from "../../core/pkg/litegit_core.js";
import type { Principal } from "./auth";
import { devHooksEnabled } from "./dev";
import { jsonError, snakeCase } from "./errors";
import {
  ObjectReadError,
  ObjectStore,
  objectHeader,
} from "./git/object-reader";
import { packKeys, S3PackIngest, serverTiming } from "./git/pack";
import { OID, type PackMeta, validRefName, ZERO_OID } from "./git/types";
import {
  COMMIT_JSON,
  jsonText,
  MAX_COMMIT_BODY_BYTES,
  MAX_DECODED_BYTES,
  readJsonBytes,
} from "./json-body";
import { PackIngestError } from "./pack-ingest";
import type { CommitResult } from "./repository";
import { isRestoreInProgress, RestoreInProgress } from "./restore-state";

type Repo = DurableObjectStub<import("./repository").Repository>;

const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_PATH_BYTES = 4096;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
const FILE_MODES = new Set(["100644", "100755", "120000"]);

const badRequest = (error: string, message: string) =>
  jsonError(400, error, message);
const notFound = (message: string) => jsonError(404, "not_found", message);

/** Path rules shared with the commit builder. */
export function validPath(path: string): boolean {
  if (!path || new TextEncoder().encode(path).byteLength > MAX_PATH_BYTES)
    return false;
  if (path.includes("\0") || path.includes("\\")) return false;
  if (path.startsWith("/") || path.endsWith("/")) return false;
  return path
    .split("/")
    .every(
      (part) =>
        part !== "" &&
        part !== "." &&
        part !== ".." &&
        part.toLowerCase() !== ".git",
    );
}

function readFailure(error: unknown): Response {
  if (isRestoreInProgress(error)) throw error;
  if (error instanceof ObjectReadError) {
    console.error(
      JSON.stringify({ event: "object-read-failed", code: error.code }),
    );
    return jsonError(
      502,
      "object_read_failed",
      "Repository objects could not be read",
    );
  }
  throw error;
}

export async function getRefs(repo: Repo): Promise<Response> {
  const refs = await repo.getRefs();
  if (!refs) return notFound("Repository not found");
  return Response.json({
    head: refs.head,
    refs: refs.refs.map(({ name, oid }) => ({ name, oid })),
  });
}

// Resolves a branch name, full ref, or commit ID to a commit, peeling tags.
async function resolveCommit(
  repo: Repo,
  store: ObjectStore,
  ref: string,
): Promise<string | undefined> {
  let oid: string | null;
  if (OID.test(ref)) oid = ref;
  else {
    const name = ref.startsWith("refs/") ? ref : `refs/heads/${ref}`;
    if (!validRefName(name)) return undefined;
    oid = await repo.refOid(name);
  }
  for (let depth = 0; oid && depth < 16; depth++) {
    let objects: Awaited<ReturnType<ObjectStore["read"]>>;
    try {
      objects = await store.read([oid]);
    } catch (error) {
      // A commit ID that names no stored object is a missing ref, not a failure.
      if (error instanceof ObjectReadError && error.code === "MissingObject")
        return undefined;
      throw error;
    }
    const object = objects.get(oid);
    if (!object) return undefined;
    if (object.type === "commit") return oid;
    if (object.type !== "tag") return undefined;
    oid = objectHeader(object.bytes, "object") ?? null;
  }
  return undefined;
}

export async function getFile(
  request: Request,
  repoId: string,
  repo: Repo,
  env: Env,
): Promise<Response> {
  const url = new URL(request.url);
  const ref = url.searchParams.get("ref");
  const path = url.searchParams.get("path");
  if (!ref || path === null)
    return badRequest("invalid_request", "ref and path are required");
  if (!validPath(path)) return badRequest("invalid_path", "Invalid path");
  if (!(await repo.getRefs())) return notFound("Repository not found");
  const store = new ObjectStore(repoId, env, repo);
  try {
    const commit = await resolveCommit(repo, store, ref);
    if (!commit) return notFound("Ref not found");
    let entry: { oid: string; mode: string };
    try {
      entry = await store.path(commit, path);
    } catch (error) {
      const code = error instanceof ObjectReadError ? error.code : undefined;
      if (code === "PathNotFound") return notFound("Path not found");
      if (code === "NotBlob") return notFound("Path is not a file");
      if (code === "InvalidPath")
        return badRequest("invalid_path", "Invalid path");
      throw error;
    }
    if (!FILE_MODES.has(entry.mode)) return notFound("Path is not a file");
    const blob = await store.one(entry.oid);
    return new Response(blob.bytes, {
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Litegit-Commit": commit,
        "X-Litegit-Blob": entry.oid,
        "X-Litegit-Mode": entry.mode,
      },
    });
  } catch (error) {
    return readFailure(error);
  } finally {
    await store.close();
  }
}

export async function getOperation(
  repo: Repo,
  principal: Principal,
  key: string,
): Promise<Response> {
  if (!IDEMPOTENCY_KEY.test(key)) return notFound("Operation not found");
  const operation = await repo.getOperation(actorOf(principal), key);
  return operation
    ? Response.json({ status: "committed", result: operation.result })
    : notFound("Operation not found");
}

function actorOf(principal: Principal): string {
  return principal.kind === "admin" ? "admin" : principal.id;
}

// Strict standard base64, checked in one linear pass: a regex over a multi-MiB
// string can exhaust the engine's stack.
function base64Length(text: string): number | undefined {
  if (text.length % 4 !== 0) return undefined;
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  for (let i = 0; i < text.length - padding; i++) {
    const c = text.charCodeAt(i);
    const valid =
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      (c >= 48 && c <= 57) ||
      c === 43 ||
      c === 47;
    if (!valid) return undefined;
  }
  return (text.length / 4) * 3 - padding;
}

function decodeBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

interface Person {
  name: string;
  email: string;
}
type Change =
  | { op: "put"; path: string; content: Uint8Array; executable: boolean }
  | { op: "delete"; path: string };
interface CommitRequest {
  branch: string;
  expectedHead: string | null;
  message: string;
  author: Person;
  committer?: Person;
  changes: Change[];
}

function person(value: unknown): Person | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { name, email, ...rest } = value as Record<string, unknown>;
  return typeof name === "string" &&
    typeof email === "string" &&
    !Object.keys(rest).length
    ? { name, email }
    : undefined;
}

// Validates the JSON body; returns the parsed request or an error response.
function parseCommit(text: string): CommitRequest | Response {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return badRequest("invalid_json", "Request body is not valid JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return badRequest("invalid_request", "Expected a JSON object");
  const v = value as Record<string, unknown>;
  const allowed = [
    "branch",
    "expected_head",
    "message",
    "author",
    "committer",
    "changes",
  ];
  if (Object.keys(v).some((key) => !allowed.includes(key)))
    return badRequest("invalid_request", "Unknown request field");
  if (
    typeof v.branch !== "string" ||
    !v.branch ||
    !validRefName(`refs/heads/${v.branch}`)
  )
    return badRequest("invalid_branch", "Invalid branch name");
  if (
    v.expected_head !== null &&
    (typeof v.expected_head !== "string" || !OID.test(v.expected_head))
  )
    return badRequest(
      "invalid_expected_head",
      "expected_head must be a commit ID or null",
    );
  if (typeof v.message !== "string")
    return badRequest("invalid_request", "message is required");
  const author = person(v.author);
  if (!author)
    return badRequest("invalid_author", "author needs name and email");
  const committer = v.committer === undefined ? undefined : person(v.committer);
  if (v.committer !== undefined && !committer)
    return badRequest("invalid_committer", "committer needs name and email");
  if (!Array.isArray(v.changes) || v.changes.length === 0)
    return badRequest("invalid_changes", "changes must be a non-empty array");
  const changes: Change[] = [];
  let decodedBytes = 0;
  for (const raw of v.changes) {
    if (typeof raw !== "object" || raw === null)
      return badRequest("invalid_changes", "Each change must be an object");
    const change = raw as Record<string, unknown>;
    if (typeof change.path !== "string")
      return badRequest("invalid_path", "Invalid path");
    if (change.op === "delete" && Object.keys(change).length === 2)
      changes.push({ op: "delete", path: change.path });
    else if (change.op === "put") {
      if (
        Object.keys(change).some(
          (k) => !["op", "path", "content_base64", "executable"].includes(k),
        )
      )
        return badRequest("invalid_changes", "Unknown change field");
      if (typeof change.content_base64 !== "string")
        return badRequest("invalid_base64", "content_base64 is required");
      if (
        change.executable !== undefined &&
        typeof change.executable !== "boolean"
      )
        return badRequest("invalid_changes", "executable must be a boolean");
      const length = base64Length(change.content_base64);
      if (length === undefined)
        return badRequest(
          "invalid_base64",
          "content_base64 is not valid base64",
        );
      // Reject oversized content before decoding it.
      if (length > MAX_FILE_BYTES)
        return jsonError(413, "file_too_large", "A file exceeds 8 MiB");
      decodedBytes += length;
      if (decodedBytes > MAX_DECODED_BYTES)
        return jsonError(
          413,
          "json_limit_exceeded",
          "Decoded content exceeds 8 MiB",
        );
      const content = decodeBase64(change.content_base64);
      changes.push({
        op: "put",
        path: change.path,
        content,
        executable: change.executable ?? false,
      });
    } else return badRequest("invalid_changes", "op must be put or delete");
  }
  return {
    branch: v.branch,
    expectedHead: v.expected_head as string | null,
    message: v.message,
    author,
    ...(committer ? { committer } : {}),
    changes,
  };
}

// Commit builder error codes that describe the request rather than storage.
const REQUEST_ERRORS = new Set([
  "InvalidPath",
  "PathTooDeep",
  "DuplicatePath",
  "PathConflict",
  "TooManyChanges",
  "MissingPath",
  "DeleteDirectory",
  "ParentIsFile",
  "PutOverDirectory",
  "InvalidMetadata",
]);

function builderFailure(error: unknown): Response {
  if (typeof error === "string") {
    let code: string | undefined;
    let message = "Commit could not be built";
    try {
      const value = JSON.parse(error);
      code = value.code;
      message = String(value.message ?? message);
    } catch {
      /* Not a core error. */
    }
    if (code && REQUEST_ERRORS.has(code))
      return badRequest(snakeCase(code), message);
    if (code === "FileTooLarge" || code === "TotalTooLarge")
      return jsonError(413, snakeCase(code), message);
    console.error(JSON.stringify({ event: "commit-build-failed", code }));
    return jsonError(502, "commit_build_failed", "Commit could not be built");
  }
  return readFailure(error);
}

async function sha256(bytes: Uint8Array): Promise<string> {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}

export async function postCommit(
  request: Request,
  repoId: string,
  repo: Repo,
  principal: Principal,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  if (principal.kind === "token" && principal.access !== "write")
    return jsonError(403, "forbidden", "This token is read-only");
  const generation = principal.generation ?? (await repo.requestGeneration());
  const key = request.headers.get("Idempotency-Key");
  if (key === null || !IDEMPOTENCY_KEY.test(key))
    return badRequest(
      "invalid_idempotency_key",
      "Idempotency-Key must be 1 to 128 of [A-Za-z0-9._:-]",
    );
  if (devHooksEnabled(env) && (await repo.takeFault("api_mark_before_body")))
    await repo.markBodyStarted();
  let body: Uint8Array | undefined = await readJsonBytes(
    request,
    MAX_COMMIT_BODY_BYTES,
    64 * 1024 * 1024, // Discard without retaining oversized request bodies.
  );
  // A restore aborts the old RPC session, so reacquire the stub after reading
  // a potentially slow body and reject its captured generation before work.
  repo = env.REPOSITORIES.getByName(repoId);
  if ((await repo.requestGeneration()) !== generation)
    throw new RestoreInProgress();
  if (!(await repo.getRefs())) return notFound("Repository not found");
  const actor = actorOf(principal);
  const requestHash = await sha256(body);
  let text = jsonText(body, COMMIT_JSON);
  body = undefined;
  const parsed = parseCommit(text);
  text = "";
  if (parsed instanceof Response) return parsed;
  const ref = `refs/heads/${parsed.branch}`;
  const preflight = await repo.commitPreflight(actor, key, ref, generation);
  if (preflight.operation)
    return preflight.operation.requestHash === requestHash
      ? Response.json(preflight.operation.result, { status: 201 })
      : jsonError(
          422,
          "idempotency_key_reused",
          "This key was used with a different request",
        );
  const prefixes = principal.kind === "token" ? principal.refPrefixes : null;
  if (prefixes && !prefixes.some((prefix) => ref.startsWith(prefix)))
    return jsonError(
      403,
      "ref_forbidden",
      "The branch is outside this token's ref prefixes",
    );
  if (preflight.currentHead !== parsed.expectedHead)
    return Response.json(
      {
        error: "conflict",
        message: "The branch is not at expected_head",
        current_head: preflight.currentHead,
      },
      { status: 409 },
    );
  if (devHooksEnabled(env)) await repo.pauseForTest("api");
  const store = new ObjectStore(repoId, env, repo);
  let built: { commit: string; tree: string; pack: Uint8Array };
  try {
    // The parent's tree comes from the stored commit, never from the client.
    let parentTree: string | null = null;
    if (parsed.expectedHead) {
      const parent = await store.one(parsed.expectedHead);
      parentTree =
        parent.type === "commit"
          ? (objectHeader(parent.bytes, "tree") ?? null)
          : null;
      if (!parentTree)
        return jsonError(
          502,
          "object_read_failed",
          "Parent commit has no tree",
        );
    }
    const time = Math.floor(Date.now() / 1000);
    const builder = new CommitBuilder(
      JSON.stringify({
        parent: parsed.expectedHead,
        parent_tree: parentTree,
        author: { ...parsed.author, time, tz: "+0000" },
        committer: parsed.committer
          ? { ...parsed.committer, time, tz: "+0000" }
          : null,
        message: parsed.message,
      }),
    );
    try {
      for (const change of parsed.changes)
        if (change.op === "put")
          builder.put(change.path, change.content, change.executable);
        else builder.delete(change.path);
      for (;;) {
        const oid = builder.next_request();
        if (oid === undefined) break;
        const tree = await store.one(oid);
        if (tree.type !== "tree")
          throw new ObjectReadError("InvalidObject", "expected a tree");
        builder.provide_tree(tree.bytes);
      }
      const output = builder.finish();
      try {
        const summary: { commit: string; tree: string } = JSON.parse(
          output.summary(),
        );
        built = {
          commit: summary.commit,
          tree: summary.tree,
          pack: output.pack(),
        };
      } finally {
        output.free();
      }
    } finally {
      builder.free();
    }
  } catch (error) {
    const fresh = env.REPOSITORIES.getByName(repoId);
    if ((await fresh.requestGeneration()) !== generation)
      throw new RestoreInProgress();
    return builderFailure(error);
  } finally {
    await store.close();
  }
  let ingested: Awaited<ReturnType<S3PackIngest["ingest"]>>;
  try {
    ingested = await new S3PackIngest(repoId, env, ctx).ingest(
      new Response(built.pack).body as ReadableStream<Uint8Array>,
    );
  } catch (error) {
    if (error instanceof PackIngestError)
      return jsonError(error.status, error.code, error.message);
    throw error;
  }
  if (!ingested.packId)
    return jsonError(500, "commit_rejected", "Empty commit pack");
  const meta: PackMeta = {
    id: ingested.packId,
    ...packKeys(repoId, ingested.packId),
    objectCount: ingested.objects.length,
    size: ingested.size,
    state: "live",
  };
  const result: CommitResult = {
    commit: built.commit,
    tree: built.tree,
    branch: parsed.branch,
    parents: parsed.expectedHead ? [parsed.expectedHead] : [],
    operation_id: crypto.randomUUID(),
  };
  const commitStarted = performance.now();
  repo = env.REPOSITORIES.getByName(repoId);
  const outcome = await repo.commitApi(
    meta,
    ingested.objects,
    {
      name: ref,
      oldOid: parsed.expectedHead ?? ZERO_OID,
      newOid: built.commit,
    },
    prefixes,
    { actor, key, requestHash, result },
    generation,
  );
  switch (outcome.status) {
    case "committed":
    case "replayed":
      return Response.json(outcome.result, {
        status: 201,
        headers: {
          "Server-Timing": serverTiming(
            ingested.timings,
            performance.now() - commitStarted,
          ),
        },
      });
    case "key_reused":
      return jsonError(
        422,
        "idempotency_key_reused",
        "This key was used with a different request",
      );
    case "forbidden":
      return jsonError(
        403,
        "ref_forbidden",
        "The branch is outside this token's ref prefixes",
      );
    case "conflict":
      return Response.json(
        {
          error: "conflict",
          message: "The branch is not at expected_head",
          current_head: outcome.currentHead,
        },
        { status: 409 },
      );
    default:
      console.error(
        JSON.stringify({
          event: "api-commit-rejected",
          message: outcome.message,
        }),
      );
      return jsonError(500, "commit_rejected", "The commit was rejected");
  }
}
