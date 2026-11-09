import { basicCredential, principalFor } from "../auth";
import { withCore } from "../core-admission";
import { devHooksEnabled } from "../dev";
import { PackIngestError } from "../pack-ingest";
import { isRestoreInProgress } from "../restore-state";
import {
  type PackIngest,
  type PackSource,
  packKeys,
  S3PackIngest,
  serverTiming,
} from "./pack";
import { S3PackSource } from "./pack-source";
import {
  concat,
  FLUSH,
  PacketReader,
  packetText,
  pktLine,
  sideBand,
} from "./pkt-line";
import {
  GitProtocolError,
  MAX_NEGOTIATION_IDS,
  MAX_REF_UPDATES,
  PackGenerationError,
  type PackMeta,
  REPO_ID,
  type RefResult,
  type RefUpdate,
  type RepositoryRefs,
  validRefName,
  ZERO_OID,
} from "./types";

export const RECEIVE_CAPABILITIES =
  "report-status delete-refs ofs-delta no-thin side-band-64k quiet agent=litegit/0";
export const UPLOAD_CAPABILITIES =
  "multi_ack_detailed side-band-64k ofs-delta no-progress agent=litegit/0";
type Service = "git-receive-pack" | "git-upload-pack";
const NO_CACHE = {
  "Cache-Control": "no-cache, no-store, max-age=0, must-revalidate",
  Pragma: "no-cache",
  Expires: "Thu, 01 Jan 1970 00:00:00 GMT",
};

function errorResponse(
  message: string,
  status: number,
  extra: Record<string, string> = {},
): Response {
  const error =
    status === 401
      ? "unauthorized"
      : status === 403
        ? "forbidden"
        : status === 404
          ? "not_found"
          : status === 405
            ? "method_not_allowed"
            : status === 415
              ? "unsupported_media_type"
              : status === 400
                ? "invalid_request"
                : "repository_unavailable";
  return Response.json(
    { error, message },
    { status, headers: { ...NO_CACHE, ...extra } },
  );
}
function gitResponse(
  service: Service,
  body: BodyInit | null,
  extra: Record<string, string> = {},
): Response {
  return new Response(body, {
    headers: {
      ...NO_CACHE,
      "Content-Type": `application/x-${service}-result`,
      ...extra,
    },
  });
}
function protocolError(service: Service, message: string): Response {
  return gitResponse(service, pktLine(`ERR ${message}\n`));
}

function capabilities(value: string, advertised: string): Set<string> {
  const allowed = new Set(advertised.split(" "));
  const selected = new Set<string>();
  for (const capability of value.trim().split(" ").filter(Boolean)) {
    if (!allowed.has(capability) && !/^agent=[!-~]+$/.test(capability))
      throw new GitProtocolError("unsupported capability");
    selected.add(capability);
  }
  return selected;
}

function cleanLine(packet: Uint8Array): string {
  const line = packetText(packet);
  if (
    Array.from(line).some(
      (c) => c !== "\0" && (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127),
    )
  )
    throw new GitProtocolError("invalid command characters");
  return line;
}

function advertisement(
  service: Service,
  refs: RepositoryRefs,
  version1: boolean,
): Response {
  const caps =
    service === "git-receive-pack"
      ? RECEIVE_CAPABILITIES
      : `${UPLOAD_CAPABILITIES} symref=HEAD:${refs.head}`;
  const packets = [pktLine(`# service=${service}\n`), FLUSH];
  if (version1) packets.push(pktLine("version 1\n"));
  const head = refs.refs.find((ref) => ref.name === refs.head);
  const advertised = head
    ? [{ name: "HEAD", oid: head.oid }, ...refs.refs]
    : refs.refs;
  if (!advertised.length)
    packets.push(pktLine(`${ZERO_OID} capabilities^{}\0${caps}\n`));
  else {
    for (const [i, ref] of advertised.entries()) {
      packets.push(
        pktLine(`${ref.oid} ${ref.name}${i === 0 ? `\0${caps}` : ""}\n`),
      );
      if ("peeledOid" in ref && ref.peeledOid)
        packets.push(pktLine(`${ref.peeledOid} ${ref.name}^{}\n`));
    }
  }
  packets.push(FLUSH);
  return new Response(concat(packets), {
    headers: {
      ...NO_CACHE,
      "Content-Type": `application/x-${service}-advertisement`,
    },
  });
}

function reportStatus(
  unpack: string,
  results: RefResult[],
  caps: Set<string>,
): Uint8Array {
  const failures = results.filter((result) => !result.ok);
  if (!caps.has("report-status")) {
    if (failures.length) {
      const message = new TextEncoder().encode(
        `${unpack !== "ok" ? unpack : (failures[0]?.message ?? "push rejected")}\n`,
      );
      return caps.has("side-band-64k")
        ? concat([...sideBand(3, message), FLUSH])
        : pktLine(`ERR ${packetText(message)}\n`);
    }
    return caps.has("side-band-64k") ? FLUSH : new Uint8Array();
  }
  const report = concat([
    pktLine(`unpack ${unpack}\n`),
    ...results.map((result) =>
      pktLine(
        result.ok
          ? `ok ${result.name}\n`
          : `ng ${result.name} ${result.message ?? "push rejected"}\n`,
      ),
    ),
    FLUSH,
  ]);
  return caps.has("side-band-64k")
    ? concat([...sideBand(1, report), FLUSH])
    : report;
}

export async function receivePack(
  body: ReadableStream<Uint8Array> | null,
  repo: DurableObjectStub<import("../repository").Repository>,
  repoId: string,
  ingest: PackIngest,
  refPrefixes: readonly string[] | null = null,
  // Dev-only fault: report success to nobody after the commit is durable.
  dropResponseAfterCommit?: () => Promise<boolean>,
  generation?: number,
  beforeCommit?: () => Promise<void>,
  freshRepository?: () => DurableObjectStub<import("../repository").Repository>,
): Promise<Response> {
  const expectedGeneration = generation ?? (await repo.requestGeneration());
  const reader = new PacketReader(body);
  const updates: RefUpdate[] = [];
  let caps = new Set<string>();
  try {
    while (true) {
      const packet = await reader.read();
      if (packet === null) throw new GitProtocolError("missing command flush");
      if (packet === "flush") break;
      let line = cleanLine(packet);
      if (!updates.length) {
        const separator = line.indexOf("\0");
        if (separator < 0)
          throw new GitProtocolError("missing first-command capabilities");
        caps = capabilities(line.slice(separator + 1), RECEIVE_CAPABILITIES);
        line = line.slice(0, separator);
      }
      const match = /^([0-9a-fA-F]{40}) ([0-9a-fA-F]{40}) (.+)$/.exec(line);
      if (!match?.[1] || !match[2] || !match[3] || !validRefName(match[3]))
        throw new GitProtocolError("invalid ref command");
      if (updates.some((update) => update.name === match[3]))
        throw new GitProtocolError("duplicate ref command");
      updates.push({
        oldOid: match[1].toLowerCase(),
        newOid: match[2].toLowerCase(),
        name: match[3],
      });
      if (updates.length > MAX_REF_UPDATES)
        throw new GitProtocolError("too many ref commands");
    }
    if (!updates.length) throw new GitProtocolError("empty command list");
    const deletesOnly = updates.every((update) => update.newOid === ZERO_OID);
    let unpack = "ok";
    // Phase timings for remote measurement; Git ignores the header.
    let timing = "";
    let results: RefResult[];
    try {
      const ingested = await ingest.ingest(reader.remainder());
      if (deletesOnly && ingested.packId !== null)
        throw new GitProtocolError("delete-only push must not contain a pack");
      if (!deletesOnly && ingested.packId === null)
        throw new GitProtocolError("missing pack");
      const meta: PackMeta | null =
        ingested.packId === null
          ? null
          : {
              id: ingested.packId,
              ...packKeys(repoId, ingested.packId),
              objectCount: ingested.objects.length,
              size: ingested.size,
              state: "live",
            };
      await beforeCommit?.();
      repo = freshRepository?.() ?? repo;
      const commitStarted = performance.now();
      results = await repo.commitPush(
        meta,
        ingested.objects,
        updates,
        refPrefixes,
        expectedGeneration,
      );
      timing = serverTiming(
        ingested.timings,
        performance.now() - commitStarted,
      );
    } catch (error) {
      if (isRestoreInProgress(error)) throw error;
      // The unpack status is one pkt-line; typed errors carry safe messages.
      unpack =
        error instanceof GitProtocolError || error instanceof PackIngestError
          ? error.message.replace(/\s+/g, " ").slice(0, 200)
          : "pack ingestion failed";
      results = updates.map(({ name }) => ({
        name,
        ok: false,
        message: "unpacker error",
      }));
    }
    if (
      dropResponseAfterCommit &&
      results.every((result) => result.ok) &&
      (await dropResponseAfterCommit())
    )
      return gitResponse(
        "git-receive-pack",
        new ReadableStream({
          start: (controller) =>
            controller.error(new Error("Injected lost response")),
        }),
      );
    return gitResponse(
      "git-receive-pack",
      reportStatus(unpack, results, caps),
      timing ? { "Server-Timing": timing } : {},
    );
  } catch (error) {
    if (isRestoreInProgress(error)) throw error;
    return protocolError(
      "git-receive-pack",
      error instanceof GitProtocolError ? error.message : "receive-pack failed",
    );
  } finally {
    await reader.cancel();
  }
}

export async function uploadPack(
  body: ReadableStream<Uint8Array> | null,
  repo: DurableObjectStub<import("../repository").Repository>,
  refs: RepositoryRefs,
  source: PackSource,
): Promise<Response> {
  const reader = new PacketReader(body);
  try {
    const wants: string[] = [];
    let caps = new Set<string>();
    while (true) {
      const packet = await reader.read();
      if (packet === null)
        throw new GitProtocolError("missing want-list flush");
      if (packet === "flush") break;
      const line = cleanLine(packet);
      const match = /^want ([0-9a-fA-F]{40})(?: (.*))?$/.exec(line);
      if (!match?.[1] || (wants.length > 0 && match[2] !== undefined))
        throw new GitProtocolError("invalid want command");
      if (!wants.length)
        caps = capabilities(match[2] ?? "", UPLOAD_CAPABILITIES);
      wants.push(match[1].toLowerCase());
      if (wants.length > MAX_NEGOTIATION_IDS)
        throw new GitProtocolError("too many wants");
    }
    if (!wants.length) {
      if ((await reader.read()) !== null)
        throw new GitProtocolError("unexpected data after flush");
      return gitResponse("git-upload-pack", null);
    }
    const advertised = new Set(
      refs.refs.flatMap((ref) =>
        ref.peeledOid ? [ref.oid, ref.peeledOid] : [ref.oid],
      ),
    );
    if (wants.some((oid) => !advertised.has(oid)))
      throw new GitProtocolError("want is not an advertised object");
    const haves: string[] = [];
    const events: string[] = [];
    let done = false;
    while (true) {
      const packet = await reader.read();
      if (packet === null) break;
      if (done) throw new GitProtocolError("unexpected data after done");
      if (packet === "flush") {
        events.push("flush");
        continue;
      }
      const line = cleanLine(packet);
      if (line === "done") {
        done = true;
        events.push("done");
        continue;
      }
      if (!/^have [0-9a-fA-F]{40}$/.test(line))
        throw new GitProtocolError("invalid have command");
      const oid = line.slice(5).toLowerCase();
      haves.push(oid);
      events.push(oid);
      if (haves.length > MAX_NEGOTIATION_IDS)
        throw new GitProtocolError("too many haves");
    }
    if (events.length && !["done", "flush"].includes(events.at(-1) ?? ""))
      throw new GitProtocolError("missing negotiation terminator");
    if (!events.length) events.push("flush");
    const known = new Set(
      (await repo.lookupObjects(haves))
        .filter((object) => object.type === "commit")
        .map((object) => object.oid),
    );
    const common: string[] = [];
    const response: Uint8Array[] = [];
    const detailed = caps.has("multi_ack_detailed");
    for (const event of events) {
      if (event === "flush") {
        if (detailed || !common.length) response.push(pktLine("NAK\n"));
      } else if (event === "done") {
        const last = common.at(-1);
        if (!last) response.push(pktLine("NAK\n"));
        else if (detailed) response.push(pktLine(`ACK ${last}\n`));
      } else if (known.has(event)) {
        if (detailed) response.push(pktLine(`ACK ${event} common\n`));
        else if (!common.length) response.push(pktLine(`ACK ${event}\n`));
        common.push(event);
      }
    }
    if (!done) return gitResponse("git-upload-pack", concat(response));
    // Open the source before returning a 200 so an absent implementation yields ERR.
    const clone =
      haves.length === 0 && caps.has("ofs-delta")
        ? await source.fullClone?.([...new Set(wants)])
        : null;
    const pack =
      clone ??
      (await source.generate([...new Set(wants)], [...new Set(common)]));
    const packPath = clone ? "clone" : "generator";
    const packReader = pack.getReader();
    const sideband = caps.has("side-band-64k");
    let started = false;
    let frames: Generator<Uint8Array> | undefined;
    const output = new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          if (!started) {
            controller.enqueue(concat(response));
            if (sideband && !caps.has("no-progress")) {
              for (const frame of sideBand(
                2,
                new TextEncoder().encode("Enumerating objects...\n"),
              ))
                controller.enqueue(frame);
            }
            started = true;
            return;
          }
          try {
            while (true) {
              const frame = frames?.next();
              if (frame && !frame.done) {
                controller.enqueue(frame.value);
                return;
              }
              frames = undefined;
              const next = await packReader.read();
              if (next.done) {
                if (sideband) controller.enqueue(FLUSH);
                controller.close();
                packReader.releaseLock();
                return;
              }
              if (!next.value.length) continue;
              if (sideband) frames = sideBand(1, next.value);
              else {
                controller.enqueue(next.value);
                return;
              }
            }
          } catch {
            if (sideband) {
              for (const frame of sideBand(
                3,
                new TextEncoder().encode("pack generation failed\n"),
              ))
                controller.enqueue(frame);
              controller.enqueue(FLUSH);
              controller.close();
            } else controller.error(new Error("Pack generation failed"));
            await packReader.cancel().catch(() => {});
          }
        },
        cancel: () => packReader.cancel(),
      },
      { highWaterMark: 0 },
    );
    return gitResponse("git-upload-pack", output, {
      "X-Litegit-Pack-Source": packPath,
    });
  } catch (error) {
    if (isRestoreInProgress(error)) throw error;
    return protocolError(
      "git-upload-pack",
      error instanceof GitProtocolError || error instanceof PackGenerationError
        ? error.message
        : "upload-pack failed",
    );
  } finally {
    await reader.cancel();
  }
}

export async function gitRoute(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  let pathname: string | undefined;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    pathname = undefined;
  }
  const match = pathname ? /^\/([^/]+)\.git(?:\/(.*))?$/.exec(pathname) : null;
  const repoId = match?.[1] && REPO_ID.test(match[1]) ? match[1] : null;
  const principal = await principalFor(basicCredential(request), env, repoId);
  if (!principal)
    return errorResponse("Unauthorized", 401, {
      "WWW-Authenticate": 'Basic realm="litegit"',
    });
  if (!repoId) return errorResponse("Not found", 404);
  const path = match?.[2] ?? "";
  const pushing =
    path === "git-receive-pack" ||
    (path === "info/refs" &&
      url.searchParams.get("service") === "git-receive-pack");
  if (pushing && principal.kind === "token" && principal.access !== "write")
    return errorResponse("Forbidden: this token is read-only", 403);
  try {
    const repo = env.REPOSITORIES.getByName(repoId);
    const generation = principal.generation ?? (await repo.requestGeneration());
    const refs = await repo.getRefs();
    if (!refs) return errorResponse("Not found", 404);
    if (path === "info/refs") {
      if (request.method !== "GET")
        return errorResponse("Method not allowed", 405, { Allow: "GET" });
      const params = [...url.searchParams];
      if (params.length !== 1 || params[0]?.[0] !== "service")
        return errorResponse("Expected one service parameter", 400);
      const service = params[0][1];
      if (service !== "git-upload-pack" && service !== "git-receive-pack")
        return errorResponse("Service not supported", 403);
      const version1 = (request.headers.get("Git-Protocol") ?? "")
        .split(":")
        .includes("version=1");
      return advertisement(service, refs, version1);
    }
    if (path !== "git-receive-pack" && path !== "git-upload-pack")
      return errorResponse("Not found", 404);
    if (request.method !== "POST")
      return errorResponse("Method not allowed", 405, { Allow: "POST" });
    if (url.search) return errorResponse("Unexpected query parameters", 400);
    if (
      request.headers
        .get("Content-Type")
        ?.split(";")[0]
        ?.trim()
        .toLowerCase() !== `application/x-${path}-request`
    )
      return errorResponse("Unsupported media type", 415);
    let body = request.body;
    const encoding = request.headers.get("Content-Encoding")?.toLowerCase();
    if (encoding && encoding !== "identity") {
      if (encoding !== "gzip")
        return errorResponse("Unsupported content encoding", 415);
      if (body) body = body.pipeThrough(new DecompressionStream("gzip"));
    }
    return withCore(request, ctx, "legacy", async () =>
      path === "git-receive-pack"
        ? await receivePack(
            body,
            repo,
            repoId,
            new S3PackIngest(repoId, env, ctx),
            principal.kind === "token" ? principal.refPrefixes : null,
            devHooksEnabled(env)
              ? () => repo.takeFault("drop_response_after_commit")
              : undefined,
            generation,
            devHooksEnabled(env) ? () => repo.pauseForTest("push") : undefined,
            () => env.REPOSITORIES.getByName(repoId),
          )
        : await uploadPack(
            body,
            repo,
            refs,
            new S3PackSource(repoId, env, repo),
          ),
    );
  } catch (error) {
    if (isRestoreInProgress(error)) throw error;
    return errorResponse("Repository request failed", 502);
  }
}
