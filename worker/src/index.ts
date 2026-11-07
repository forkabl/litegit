import { initSync, Sha1Hasher } from "../../core/pkg/litegit_core.js";
import coreModule from "../../core/pkg/litegit_core_bg.wasm";
import { repositoryApi } from "./api";
import { authorized } from "./auth";
import { gitRoute } from "./git/service";
import { diagnosticPack } from "./pack-ingest";
import { S3Client } from "./s3";

export { Repository } from "./repository";

initSync({ module: coreModule });

function methodNotAllowed(allow: string): Response {
  return Response.json(
    { error: "Method not allowed" },
    { status: 405, headers: { Allow: allow } },
  );
}

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    if (/^\/[^/]+\.git(?:\/|$)/.test(new URL(request.url).pathname)) {
      return gitRoute(request, env, ctx);
    }
    if (!(await authorized(request, env.ADMIN_TOKEN))) {
      return Response.json(
        { error: "Unauthorized" },
        {
          status: 401,
          headers: { "WWW-Authenticate": "Bearer" },
        },
      );
    }
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(request.url).pathname);
    } catch {
      return Response.json({ error: "Invalid path" }, { status: 400 });
    }

    if (pathname === "/api/v1/repos" || pathname.startsWith("/api/v1/repos/")) {
      try {
        return await repositoryApi(request, env, pathname);
      } catch {
        return Response.json(
          { error: "Repository request failed" },
          { status: 502 },
        );
      }
    }

    if (pathname.startsWith("/_diag/packs/")) {
      return diagnosticPack(
        request,
        pathname.slice("/_diag/packs/".length),
        env,
        ctx,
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
        return Response.json({ error: "Invalid object key" }, { status: 400 });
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
            return Response.json(
              {
                error: status === 404 ? "Not found" : "Storage request failed",
              },
              { status },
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
        return Response.json(
          { error: "Storage request failed" },
          { status: 502 },
        );
      }
    }

    if (pathname.startsWith("/_diag/repos/")) {
      const match =
        /^\/_diag\/repos\/([a-z0-9-]{1,64})\/kv\/([a-zA-Z0-9_-]{1,128})$/.exec(
          pathname,
        );
      if (!match?.[1] || !match[2]) {
        return Response.json(
          { error: "Invalid repository or key" },
          { status: 400 },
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
                  return Response.json(
                    { error: "Value too large" },
                    { status: 413 },
                  );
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
            return Response.json({ error: "Invalid UTF-8" }, { status: 400 });
          }
          await repo.put(key, value);
          return Response.json({ key, value });
        }
        const value = await repo.get(key);
        return value === null
          ? Response.json({ error: "Not found" }, { status: 404 })
          : Response.json({ key, value });
      } catch {
        return Response.json(
          { error: "Repository request failed" },
          { status: 502 },
        );
      }
    }
    if (pathname !== "/_diag/sha1")
      return Response.json({ error: "Not found" }, { status: 404 });
    if (request.method !== "POST") return methodNotAllowed("POST");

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
  },
} satisfies ExportedHandler<Env>;
