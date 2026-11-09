import { initSync, Sha1Hasher } from "../../core/pkg/litegit_core.js";
import coreModule from "../../core/pkg/litegit_core_bg.wasm";
import { repositoryApi } from "./api";
import {
  authorized,
  basicCredential,
  bearerCredential,
  tokenMatches,
} from "./auth";
import { withCore } from "./core-admission";
import { devHooksEnabled } from "./dev";
import { jsonError, methodNotAllowed } from "./errors";
import { gitRoute } from "./git/service";
import { healthReport } from "./health/report";
import {
  HEALTH_FAULTS,
  type HealthEnvironment,
  type HealthFault,
  registry,
} from "./health/types";
import { JsonBodyError, jsonBody } from "./json-body";
import { diagnosticPack } from "./pack-ingest";
import {
  authFor,
  isRestoreInProgress,
  RestoreInProgress,
} from "./restore-state";
import { S3Client } from "./s3";
import { storageProbe } from "./s3-probe";

export { RepositoryDurability } from "./durability/ledger";
export { Repository } from "./repository";
export { RepositoryAuth } from "./repository-auth";

initSync({ module: coreModule });

const handler = {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const rawPath = new URL(request.url).pathname;
    const supplied = bearerCredential(request) ?? basicCredential(request);
    const monitor =
      supplied !== undefined &&
      (await tokenMatches(
        supplied,
        (env as Env & HealthEnvironment).MONITOR_TOKEN ?? "",
      ));
    if (rawPath === "/api/v1/health") {
      if (!monitor || request.method !== "GET")
        return jsonError(401, "unauthorized", "Missing or invalid token", {
          "WWW-Authenticate": "Bearer",
        });
      // Health accepts bearer credentials only, even when Git uses Basic.
      if (bearerCredential(request) === undefined)
        return jsonError(401, "unauthorized", "Missing or invalid token");
      return healthReport(request, env, ctx);
    }
    if (monitor)
      return jsonError(401, "unauthorized", "Missing or invalid token");
    if (/^\/[^/]+\.git(?:\/|$)/.test(rawPath)) {
      return gitRoute(request, env, ctx);
    }
    // The repository API authenticates admin and repository tokens itself.
    if (rawPath === "/api/v1/repos" || rawPath.startsWith("/api/v1/repos/")) {
      let apiPath: string;
      try {
        apiPath = decodeURIComponent(rawPath);
      } catch {
        return jsonError(400, "invalid_path", "Invalid path encoding");
      }
      try {
        return await repositoryApi(request, env, ctx, apiPath);
      } catch (error) {
        if (isRestoreInProgress(error)) throw error;
        if (error instanceof JsonBodyError)
          return jsonError(error.status, error.code, error.message);
        return jsonError(
          502,
          "repository_request_failed",
          "Repository request failed",
        );
      }
    }
    if (!(await authorized(request, env.ADMIN_TOKEN))) {
      return jsonError(401, "unauthorized", "Missing or invalid token", {
        "WWW-Authenticate": "Bearer",
      });
    }
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(request.url).pathname);
    } catch {
      return jsonError(400, "invalid_path", "Invalid path encoding");
    }

    if (pathname === "/_diag/health") {
      if (!devHooksEnabled(env))
        return jsonError(404, "not_found", "Not found");
      if (request.method !== "POST") return methodNotAllowed("POST");
      const body = await jsonBody(request, {
        fields: ["repository", "scenario"],
      });
      if (
        typeof body.repository !== "string" ||
        !/^[a-z0-9-]{1,64}$/.test(body.repository) ||
        typeof body.scenario !== "string" ||
        !HEALTH_FAULTS.includes(body.scenario as HealthFault)
      )
        return jsonError(400, "invalid_request", "Invalid health fixture");
      await registry(env).setHealthFault(
        body.repository,
        body.scenario as HealthFault,
      );
      return Response.json({ ok: true });
    }
    let repositoryGeneration: number | undefined;
    const repoPath = /^\/_diag\/repos\/([a-z0-9-]{1,64})(?:\/|$)/.exec(
      pathname,
    );
    if (repoPath?.[1]) {
      await env.REPOSITORIES.getByName(repoPath[1]).initializeAuth();
      const state = await authFor(env, repoPath[1]).state();
      repositoryGeneration = state.generation;
      if (state.operation) throw new RestoreInProgress();
    }
    const security =
      /^\/_diag\/repos\/([a-z0-9-]{1,64})\/security(?:\/(checkpoint))?$/.exec(
        pathname,
      );
    if (security?.[1]) {
      if (!devHooksEnabled(env))
        return jsonError(404, "not_found", "Not found");
      const repo = env.REPOSITORIES.getByName(security[1]);
      if (security[2] === "checkpoint") {
        if (request.method !== "POST") return methodNotAllowed("POST");
        const input = await jsonBody(request, {
          fields: ["scenario"],
          allowEmpty: true,
        });
        const scenario = input.scenario ?? "valid";
        if (
          scenario !== "valid" &&
          scenario !== "absent" &&
          scenario !== "invalid-ref"
        )
          return jsonError(
            400,
            "invalid_request",
            "Invalid checkpoint scenario",
          );
        return Response.json(
          await authFor(env, security[1]).devCheckpoint(scenario),
        );
      }
      if (request.method !== "GET") return methodNotAllowed("GET");
      return Response.json(await repo.securityState());
    }

    const durabilityHook =
      /^\/_diag\/repos\/([a-z0-9-]{1,64})\/durability\/(wipe|reregister|forget-retirement|state|restart)$/.exec(
        pathname,
      );
    if (durabilityHook?.[1]) {
      if (!devHooksEnabled(env))
        return jsonError(404, "not_found", "Not found");
      const repo = env.REPOSITORIES.getByName(durabilityHook[1]);
      if (durabilityHook[2] === "state") {
        if (request.method !== "GET") return methodNotAllowed("GET");
        return Response.json(
          await repo.inspectDurabilityForTest(
            new URL(request.url).searchParams.getAll("pack"),
          ),
        );
      }
      if (request.method !== "POST") return methodNotAllowed("POST");
      if (durabilityHook[2] === "restart")
        await repo.restartDurabilityForTest();
      else if (durabilityHook[2] === "wipe") await repo.wipeForBucketRecovery();
      else {
        const body = await jsonBody(request, { fields: ["pack"] });
        if (typeof body.pack !== "string")
          return jsonError(400, "invalid_request", "Pack ID required");
        if (durabilityHook[2] === "forget-retirement")
          await repo.forgetRetirementForTest(body.pack);
        else await repo.reregisterDurabilityPack(body.pack);
      }
      return Response.json({ ok: true });
    }
    if (pathname.startsWith("/_diag/io/")) {
      if (!devHooksEnabled(env))
        return jsonError(404, "not_found", "Not found");
      if (request.method !== "POST") return methodNotAllowed("POST");
      return storageProbe(pathname.slice("/_diag/io/".length), env);
    }

    if (pathname.startsWith("/_diag/packs/")) {
      return withCore(request, ctx, "legacy", () =>
        diagnosticPack(
          request,
          pathname.slice("/_diag/packs/".length),
          env,
          ctx,
        ),
      );
    }

    if (pathname.startsWith("/_diag/objects/")) {
      const key = pathname.slice("/_diag/objects/".length);
      if (
        !key.startsWith("e2e/") ||
        key.length <= 4 ||
        new TextEncoder().encode(key).length > 1024 ||
        key.split("/").some((part) => !part || part === "." || part === "..") ||
        !/^[A-Za-z0-9._~-]+(\/[A-Za-z0-9._~-]+)*$/.test(key)
      ) {
        return jsonError(400, "invalid_object_key", "Invalid object key");
      }
      if (!["PUT", "GET", "HEAD", "DELETE"].includes(request.method))
        return methodNotAllowed("PUT, GET, HEAD, DELETE");
      const s3 = new S3Client(env);
      try {
        if (request.method === "PUT") {
          return Response.json(await s3.upload(key, request.body, ctx));
        }
        if (["GET", "HEAD", "DELETE"].includes(request.method)) {
          const headers = new Headers();
          const range = request.headers.get("Range");
          if (range && request.method === "GET") headers.set("Range", range);
          const result = await s3.request(request.method, key, {}, { headers });
          if (!result.ok) {
            await result.body?.cancel();
            const status =
              result.status === 404 ? 404 : result.status === 416 ? 416 : 502;
            return status === 404
              ? jsonError(404, "not_found", "Object not found")
              : status === 416
                ? jsonError(
                    416,
                    "range_not_satisfiable",
                    "Range not satisfiable",
                  )
                : jsonError(
                    502,
                    "storage_request_failed",
                    "Storage request failed",
                  );
          }
          const responseHeaders = new Headers();
          for (const name of [
            "content-type",
            "content-length",
            "content-range",
            "accept-ranges",
            "etag",
          ]) {
            const value = result.headers.get(name);
            if (value) responseHeaders.set(name, value);
          }
          return new Response(result.body, {
            status: result.status,
            headers: responseHeaders,
          });
        }
      } catch {
        return jsonError(
          502,
          "storage_request_failed",
          "Storage request failed",
        );
      }
    }

    const hook =
      /^\/_diag\/repos\/([a-z0-9-]{1,64})\/(objects|objects\/wipe|faults\/[a-z_]{1,64})$/.exec(
        pathname,
      );
    if (hook?.[1] && hook[2]) {
      // Admin-authenticated above; also requires ENVIRONMENT=dev.
      if (!devHooksEnabled(env))
        return jsonError(404, "not_found", "Not found");
      const repo = env.REPOSITORIES.getByName(hook[1]);
      if (hook[2] === "objects") {
        if (request.method !== "GET") return methodNotAllowed("GET");
        return Response.json(await repo.objectsDigest());
      }
      if (request.method !== "POST") return methodNotAllowed("POST");
      if (hook[2] === "objects/wipe")
        return Response.json({ deleted: await repo.wipeObjects() });
      const fault = hook[2].slice("faults/".length);
      return (await repo.setFault(fault))
        ? Response.json({ fault, armed: true })
        : jsonError(400, "unknown_fault", "Unknown fault");
    }

    if (pathname.startsWith("/_diag/repos/")) {
      const match =
        /^\/_diag\/repos\/([a-z0-9-]{1,64})\/kv\/([a-zA-Z0-9_-]{1,128})$/.exec(
          pathname,
        );
      if (!match?.[1] || !match[2]) {
        return jsonError(
          400,
          "invalid_repository_or_key",
          "Invalid repository or key",
        );
      }
      if (!["PUT", "GET"].includes(request.method))
        return methodNotAllowed("PUT, GET");
      try {
        const repo = env.REPOSITORIES.getByName(match[1]);
        const key = match[2];
        if (request.method === "PUT") {
          const reader = request.body?.getReader();
          const buffer = new Uint8Array(64 * 1024);
          let size = 0;
          if (reader) {
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (size + value.byteLength > buffer.byteLength) {
                  await reader.cancel();
                  return jsonError(413, "value_too_large", "Value too large");
                }
                buffer.set(value, size);
                size += value.byteLength;
              }
            } finally {
              reader.releaseLock();
            }
          }
          let value: string;
          try {
            value = new TextDecoder("utf-8", {
              fatal: true,
              ignoreBOM: true,
            }).decode(buffer.subarray(0, size));
          } catch {
            return jsonError(400, "invalid_utf8", "Value is not valid UTF-8");
          }
          await env.REPOSITORIES.getByName(match[1]).put(
            key,
            value,
            repositoryGeneration ?? (await repo.requestGeneration()),
          );
          return Response.json({ key, value });
        }
        const value = await repo.get(key);
        return value === null
          ? jsonError(404, "not_found", "Key not found")
          : Response.json({ key, value });
      } catch (error) {
        if (isRestoreInProgress(error)) throw error;
        return jsonError(
          502,
          "repository_request_failed",
          "Repository request failed",
        );
      }
    }
    if (pathname !== "/_diag/sha1")
      return jsonError(404, "not_found", "Not found");
    if (request.method !== "POST") return methodNotAllowed("POST");

    return withCore(request, ctx, "legacy", async () => {
      const hasher = new Sha1Hasher();
      let bytes = 0;
      try {
        if (request.body) {
          for await (const chunk of request.body) {
            hasher.update(chunk);
            bytes += chunk.byteLength;
          }
        }
      } catch (error) {
        // finalize consumes the hasher; failed streams need explicit cleanup.
        hasher.free();
        throw error;
      }

      return Response.json({ sha1: hasher.finalize(), bytes });
    });
  },
} satisfies ExportedHandler<Env>;

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    let response: Response;
    try {
      response = await handler.fetch(request, env, ctx);
    } catch (error) {
      response = isRestoreInProgress(error)
        ? jsonError(
            503,
            "restore_in_progress",
            "Repository restore is in progress",
            { "Retry-After": "1", "Cache-Control": "no-store" },
          )
        : error instanceof JsonBodyError
          ? jsonError(error.status, error.code, error.message)
          : jsonError(
              502,
              "repository_request_failed",
              "Repository request failed",
            );
    }
    if (
      new URL(request.url).pathname.startsWith("/api/") &&
      !response.headers.has("Cache-Control")
    )
      response.headers.set("Cache-Control", "no-store");
    return response;
  },
} satisfies ExportedHandler<Env>;
