import { jsonError, methodNotAllowed } from "./errors";
import { REPO_ID } from "./git/types";

export async function repositoryApi(
  request: Request,
  env: Env,
  pathname: string,
): Promise<Response> {
  const origin = new URL(request.url).origin;
  const describe = (id: string) => ({ id, remote_url: `${origin}/${id}.git` });
  if (pathname === "/api/v1/repos") {
    if (request.method !== "POST") return methodNotAllowed("POST");
    const reader = request.body?.getReader();
    const buffer = new Uint8Array(4096);
    let used = 0;
    let value: unknown;
    try {
      if (reader) {
        while (true) {
          const { done, value: chunk } = await reader.read();
          if (done) break;
          if (used + chunk.length > buffer.length) {
            await reader.cancel();
            throw new Error("Body too large");
          }
          buffer.set(chunk, used);
          used += chunk.length;
        }
      }
      value = JSON.parse(
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
          buffer.subarray(0, used),
        ),
      );
    } catch {
      return invalidId();
    } finally {
      reader?.releaseLock();
    }
    if (
      typeof value !== "object" ||
      value === null ||
      !("id" in value) ||
      typeof value.id !== "string" ||
      !REPO_ID.test(value.id)
    )
      return invalidId();
    const created = await env.REPOSITORIES.getByName(value.id).create();
    return created
      ? Response.json(describe(value.id), { status: 201 })
      : jsonError(409, "repository_exists", "Repository already exists");
  }
  const id = pathname.slice("/api/v1/repos/".length);
  if (!REPO_ID.test(id)) return invalidId();
  if (request.method !== "GET") return methodNotAllowed("GET");
  return (await env.REPOSITORIES.getByName(id).getRefs())
    ? Response.json(describe(id))
    : jsonError(404, "not_found", "Repository not found");
}

function invalidId(): Response {
  return jsonError(400, "invalid_repository_id", "Invalid repository ID");
}
