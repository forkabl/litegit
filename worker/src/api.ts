import { REPO_ID } from "./git/types";

export async function repositoryApi(
  request: Request,
  env: Env,
  pathname: string,
): Promise<Response> {
  const origin = new URL(request.url).origin;
  const describe = (id: string) => ({ id, remote_url: `${origin}/${id}.git` });
  if (pathname === "/api/v1/repos") {
    if (request.method !== "POST")
      return Response.json(
        { error: "Method not allowed" },
        { status: 405, headers: { Allow: "POST" } },
      );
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
      return Response.json({ error: "Invalid repository ID" }, { status: 400 });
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
      return Response.json({ error: "Invalid repository ID" }, { status: 400 });
    const created = await env.REPOSITORIES.getByName(value.id).create();
    return created
      ? Response.json(describe(value.id), { status: 201 })
      : Response.json({ error: "Repository exists" }, { status: 409 });
  }
  const id = pathname.slice("/api/v1/repos/".length);
  if (!REPO_ID.test(id))
    return Response.json({ error: "Invalid repository ID" }, { status: 400 });
  if (request.method !== "GET")
    return Response.json(
      { error: "Method not allowed" },
      { status: 405, headers: { Allow: "GET" } },
    );
  return (await env.REPOSITORIES.getByName(id).getRefs())
    ? Response.json(describe(id))
    : Response.json({ error: "Not found" }, { status: 404 });
}
