import { concat, FLUSH, MAX_PACKET, pktLine } from "./git/pkt-line";
import {
  MAX_REF_UPDATES,
  OID,
  type RefResult,
  type RefUpdate,
  validRefName,
  ZERO_OID,
} from "./git/types";
import { type MirrorConfig, MirrorError } from "./mirror-state";

const MAX_CONTROL = 2 * 1024 * 1024;
const MAX_REFS = 4096;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
function bad(): never {
  throw new MirrorError("mirror_protocol_error");
}
function text(bytes: Uint8Array) {
  try {
    return decoder.decode(bytes).replace(/\n$/, "");
  } catch {
    return bad();
  }
}
function* packets(bytes: Uint8Array): Generator<Uint8Array | null> {
  let offset = 0;
  while (offset < bytes.length) {
    const header = String.fromCharCode(...bytes.subarray(offset, offset + 4));
    if (!/^[0-9a-fA-F]{4}$/.test(header)) bad();
    const length = Number.parseInt(header, 16);
    if (length === 0) {
      offset += 4;
      yield null;
      continue;
    }
    if (length < 4 || length > MAX_PACKET || offset + length > bytes.length)
      bad();
    yield bytes.subarray(offset + 4, offset + length);
    offset += length;
  }
}
async function boundedBody(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return bad();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return concat(chunks);
      size += value.length;
      if (size > MAX_CONTROL) throw new MirrorError("mirror_limit");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
function scoped(ref: string, config: MirrorConfig) {
  return config.refs.some((scope) => ref.startsWith(scope.slice(0, -1)));
}

export class MirrorClient {
  private readonly authorization: string;
  constructor(
    private readonly config: MirrorConfig,
    token: string,
    private readonly signal: AbortSignal,
  ) {
    if (!token || !/^[\x21-\x7e]{1,512}$/.test(token))
      throw new MirrorError("mirror_credential_missing");
    this.authorization = `Basic ${btoa(`x-access-token:${token}`)}`;
  }
  private async request(path: string, init: RequestInit, expectedType: string) {
    let response: Response;
    try {
      response = await fetch(`${this.config.url}/${path}`, {
        ...init,
        redirect: "manual",
        signal: this.signal,
        headers: {
          ...init.headers,
          Authorization: this.authorization,
          "Cache-Control": "no-cache",
          Accept: expectedType,
        },
      });
    } catch {
      throw new MirrorError(
        this.signal.aborted ? "mirror_timeout" : "mirror_unreachable",
      );
    }
    if (
      response.status !== 200 ||
      response.headers.get("content-type")?.split(";")[0]?.trim() !==
        expectedType
    ) {
      await response.body?.cancel();
      throw new MirrorError(
        response.status === 401 || response.status === 403
          ? "mirror_auth_failed"
          : response.status === 404 || response.status >= 500
            ? "mirror_target_unavailable"
            : "mirror_protocol_error",
      );
    }
    return boundedBody(response);
  }
  async discover() {
    const bytes = await this.request(
      "info/refs?service=git-receive-pack",
      { method: "GET" },
      "application/x-git-receive-pack-advertisement",
    );
    const iter = packets(bytes);
    const service = iter.next();
    if (
      service.done ||
      !service.value ||
      text(service.value) !== "# service=git-receive-pack" ||
      iter.next().value !== null
    )
      bad();
    const refs = new Map<string, string>();
    const capabilities = new Set<string>();
    let first = true,
      flushed = false,
      count = 0;
    for (const packet of iter) {
      if (flushed) bad();
      if (packet === null) {
        flushed = true;
        continue;
      }
      if (++count > MAX_REFS) throw new MirrorError("mirror_limit");
      let line = text(packet);
      if (first) {
        const nul = line.indexOf("\0");
        if (nul < 0) bad();
        for (const cap of line
          .slice(nul + 1)
          .split(" ")
          .filter(Boolean))
          capabilities.add(cap);
        line = line.slice(0, nul);
        first = false;
      } else if (line.includes("\0")) bad();
      const oid = line.slice(0, 40),
        name = line.slice(41);
      if (!OID.test(oid) || line[40] !== " ") bad();
      if (name === "capabilities^{}" && oid === ZERO_OID && count === 1)
        continue;
      if (oid === ZERO_OID) bad();
      if (
        name === "HEAD" ||
        name === ".have" ||
        (name.endsWith("^{}") && validRefName(name.slice(0, -3)))
      )
        continue;
      if (!validRefName(name) || refs.has(name)) bad();
      refs.set(name, oid);
    }
    if (
      !flushed ||
      first ||
      !capabilities.has("report-status") ||
      [...capabilities].some(
        (c) => c.startsWith("object-format=") && c !== "object-format=sha1",
      )
    )
      bad();
    return { refs, capabilities };
  }
  updates(
    source: { name: string; oid: string }[],
    remote: Map<string, string>,
  ) {
    if (source.length > MAX_REFS) throw new MirrorError("mirror_limit");
    const desired = new Map(
      source
        .filter((r) => scoped(r.name, this.config))
        .map((r) => [r.name, r.oid]),
    );
    const updates: RefUpdate[] = [];
    for (const name of [
      ...new Set([...desired.keys(), ...remote.keys()]),
    ].sort()) {
      if (!scoped(name, this.config)) continue;
      const oldOid = remote.get(name) ?? ZERO_OID,
        newOid = desired.get(name) ?? ZERO_OID;
      if (oldOid !== newOid) updates.push({ name, oldOid, newOid });
    }
    if (updates.length > MAX_REF_UPDATES) throw new MirrorError("mirror_limit");
    return updates;
  }
  async push(
    updates: RefUpdate[],
    offered: Set<string>,
    pack: ReadableStream<Uint8Array> | null,
  ): Promise<RefResult[]> {
    if (!updates.length) bad();
    if (
      updates.some((r) => r.newOid === ZERO_OID) &&
      !offered.has("delete-refs")
    )
      bad();
    const capabilities = [
      "report-status",
      ...["side-band-64k", "quiet", "atomic", "ofs-delta"].filter((c) =>
        offered.has(c),
      ),
    ];
    if (offered.has("object-format=sha1"))
      capabilities.push("object-format=sha1");
    if ([...offered].some((c) => c.startsWith("agent=")))
      capabilities.push("agent=litegit/0");
    let prefix: Uint8Array | null = concat([
      ...updates.map((r, i) =>
        pktLine(
          `${r.oldOid} ${r.newOid} ${r.name}${i === 0 ? `\0${capabilities.join(" ")}` : ""}\n`,
        ),
      ),
      FLUSH,
    ]);
    if (prefix.length > 1024 * 1024) throw new MirrorError("mirror_limit");
    const reader = pack?.getReader();
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          if (prefix) {
            controller.enqueue(prefix);
            prefix = null;
            return;
          }
          const next = await reader?.read();
          if (!next || next.done) controller.close();
          else controller.enqueue(next.value);
        },
        async cancel() {
          await reader?.cancel().catch(() => {});
        },
      },
      { highWaterMark: 0 },
    );
    try {
      const raw = await this.request(
        "git-receive-pack",
        {
          method: "POST",
          headers: { "Content-Type": "application/x-git-receive-pack-request" },
          body,
        },
        "application/x-git-receive-pack-result",
      );
      let report = raw;
      if (offered.has("side-band-64k")) {
        const chunks: Uint8Array[] = [];
        let flushed = false;
        for (const packet of packets(raw)) {
          if (flushed) bad();
          if (packet === null) {
            flushed = true;
            continue;
          }
          if (packet[0] === 1) chunks.push(packet.subarray(1));
          else if (packet[0] === 3)
            throw new MirrorError("mirror_unpack_failed");
          else if (packet[0] !== 2) bad();
          // Remote progress/error text is deliberately never logged or stored.
        }
        if (!flushed) bad();
        report = concat(chunks);
      }
      const iter = packets(report);
      const first = iter.next();
      if (first.done || !first.value) bad();
      if (text(first.value) !== "unpack ok")
        throw new MirrorError("mirror_unpack_failed");
      const expected = new Set(updates.map((r) => r.name));
      const results: RefResult[] = [];
      let flushed = false;
      for (const packet of iter) {
        if (flushed) bad();
        if (packet === null) {
          flushed = true;
          continue;
        }
        const line = text(packet);
        const ok = line.startsWith("ok ");
        const name = ok
          ? line.slice(3)
          : line.startsWith("ng ")
            ? line.slice(3).split(" ")[0]
            : undefined;
        if (!name || !expected.delete(name)) bad();
        results.push({
          name,
          ok,
          ...(ok ? {} : { message: "mirror_ref_rejected" }),
        });
      }
      if (!flushed || expected.size) bad();
      return results;
    } finally {
      await reader?.cancel().catch(() => {});
      reader?.releaseLock();
    }
  }
}
