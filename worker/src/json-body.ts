/** JSON budgets apply before JSON.parse can allocate an attacker-sized graph. */
export const MAX_CHANGES = 1024;
export const MAX_COMMIT_BODY_BYTES = 12 * 1024 * 1024;
export const MAX_JSON_WHITESPACE = 64 * 1024;
export const MAX_DECODED_BYTES = 8 * 1024 * 1024;
const MAX_BASE64_CHARS = 4 * Math.ceil(MAX_DECODED_BYTES / 3);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export class JsonBodyError extends Error {
  constructor(
    readonly status: 400 | 413,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
const invalid = () =>
  new JsonBodyError(400, "invalid_json", "Request body is not valid JSON");
const limit = () =>
  new JsonBodyError(
    413,
    "json_limit_exceeded",
    "JSON structure or content exceeds its budget",
  );
export interface JsonPolicy {
  fields: readonly string[];
  commit?: boolean;
  allowEmpty?: boolean;
}
export const COMMIT_JSON: JsonPolicy = {
  fields: [
    "branch",
    "expected_head",
    "message",
    "author",
    "committer",
    "changes",
  ],
  commit: true,
};

export async function readJsonBytes(
  request: Request,
  maximum: number,
  drainMaximum = maximum * 2,
): Promise<Uint8Array> {
  const reader = request.body?.getReader();
  let buffer = new Uint8Array(Math.min(65536, maximum));
  let size = 0;
  try {
    if (reader)
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        if (size + next.value.length > maximum) {
          let discarded = size + next.value.length;
          while (discarded <= drainMaximum) {
            const extra = await reader.read();
            if (extra.done) break;
            discarded += extra.value.length;
          }
          await reader.cancel().catch(() => {});
          throw new JsonBodyError(
            413,
            "payload_too_large",
            "Request body exceeds its byte limit",
          );
        }
        if (size + next.value.length > buffer.length) {
          const larger = new Uint8Array(
            Math.min(
              maximum,
              Math.max(buffer.length * 2, size + next.value.length),
            ),
          );
          larger.set(buffer.subarray(0, size));
          buffer = larger;
        }
        buffer.set(next.value, size);
        size += next.value.length;
      }
    return buffer.subarray(0, size);
  } finally {
    reader?.releaseLock();
  }
}

/** Scans bytes with bounded recursion, key sets, and scalar lengths. Only small
 * object keys are decoded during the scan. The resulting graph has <= 16k nodes. */
export function jsonText(bytes: Uint8Array, policy: JsonPolicy): string {
  let at = 0,
    nodes = 0,
    strings = 0,
    base64 = 0,
    whitespaceBytes = 0;
  const whitespace = () => {
    while ([9, 10, 13, 32].includes(bytes[at] ?? -1)) {
      if (++whitespaceBytes > MAX_JSON_WHITESPACE) throw limit();
      at++;
    }
  };
  const expect = (c: number) => {
    if (bytes[at++] !== c) throw invalid();
  };
  function string(
    maximum: number,
    key = false,
    field = "",
  ): { length: number; key?: string } {
    const start = at;
    expect(34);
    let length = 0;
    while (at < bytes.length) {
      const c = bytes[at++];
      if (c === 34) {
        strings += length;
        if (strings > 12 * 1024 * 1024) throw limit();
        if (!key) return { length };
        try {
          return {
            length,
            key: JSON.parse(
              decoder.decode(bytes.subarray(start, at)),
            ) as string,
          };
        } catch {
          throw invalid();
        }
      }
      if (c === undefined || c < 32) throw invalid();
      if (c === 92) {
        const escaped = bytes[at++];
        if (escaped === 117) {
          for (let i = 0; i < 4; i++) {
            const digit = bytes[at++];
            if (
              digit === undefined ||
              !(
                (digit >= 48 && digit <= 57) ||
                (digit >= 65 && digit <= 70) ||
                (digit >= 97 && digit <= 102)
              )
            )
              throw invalid();
          }
        } else if (
          ![34, 47, 92, 98, 102, 110, 114, 116].includes(escaped ?? -1)
        )
          throw invalid();
      }
      if (++length > maximum) {
        if (field === "path")
          throw new JsonBodyError(400, "invalid_path", "Invalid path");
        throw limit();
      }
    }
    throw invalid();
  }
  function value(depth: number, field = "") {
    if (depth > 8 || ++nodes > 16384) throw limit();
    whitespace();
    const c = bytes[at];
    if (c === 123) {
      at++;
      whitespace();
      const keys = new Set<string>();
      if (bytes[at] === 125) {
        at++;
        return;
      }
      for (;;) {
        if (++nodes > 16384) throw limit();
        const name = string(128, true).key;
        if (name === undefined || keys.has(name)) throw invalid();
        keys.add(name);
        if (depth === 1 && !policy.fields.includes(name))
          throw new JsonBodyError(
            400,
            "invalid_request",
            "Unknown request field",
          );
        whitespace();
        expect(58);
        value(depth + 1, name);
        whitespace();
        if (bytes[at] === 125) {
          at++;
          return;
        }
        expect(44);
        whitespace();
      }
    }
    if (c === 91) {
      at++;
      whitespace();
      let count = 0;
      if (bytes[at] === 93) {
        at++;
        return;
      }
      for (;;) {
        if (
          ++count > (policy.commit && field === "changes" ? MAX_CHANGES : 1024)
        )
          throw limit();
        value(depth + 1);
        whitespace();
        if (bytes[at] === 93) {
          at++;
          return;
        }
        expect(44);
        whitespace();
      }
    }
    if (c === 34) {
      const maximum =
        policy.commit && field === "content_base64"
          ? MAX_BASE64_CHARS
          : policy.commit && field === "message"
            ? 1024 * 1024
            : 4096;
      const result = string(maximum, false, field);
      if (policy.commit && field === "content_base64") {
        base64 += result.length;
        if (base64 > MAX_BASE64_CHARS) throw limit();
      }
      return;
    }
    for (const literal of ["true", "false", "null"]) {
      if (c === literal.charCodeAt(0)) {
        for (const letter of literal) expect(letter.charCodeAt(0));
        return;
      }
    }
    const start = at;
    while (
      at < bytes.length &&
      ![9, 10, 13, 32, 44, 93, 125].includes(bytes[at] ?? -1)
    ) {
      if (++at - start > 128) throw limit();
    }
    let number: string;
    try {
      number = decoder.decode(bytes.subarray(start, at));
    } catch {
      throw invalid();
    }
    if (!/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/.test(number))
      throw invalid();
  }
  whitespace();
  if (at === bytes.length && policy.allowEmpty) return "{}";
  if (bytes[at] !== 123)
    throw new JsonBodyError(400, "invalid_request", "Expected a JSON object");
  value(1);
  whitespace();
  if (at !== bytes.length) throw invalid();
  try {
    return decoder.decode(bytes);
  } catch {
    throw invalid();
  }
}

export async function jsonBody(
  request: Request,
  policy: JsonPolicy,
  maximum = 16384,
): Promise<Record<string, unknown>> {
  return JSON.parse(
    jsonText(await readJsonBytes(request, maximum), policy),
  ) as Record<string, unknown>;
}
