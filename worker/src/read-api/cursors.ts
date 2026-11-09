import type { Repo } from "../git/pack-read-host";
import { HEX_OID, ReadApiError, tooLarge } from "./common";
import { INLINE_CURSOR_BYTES, MAX_CURSOR_BYTES } from "./cursor-state";

export interface CursorBinding {
  repo: string;
  rev: string;
  path: string;
  resolved: string;
}
const encoder = new TextEncoder();
export const invalidCursor = (): never => {
  throw new ReadApiError(
    400,
    "invalid_cursor",
    "Cursor does not match this request or has expired",
  );
};
function base64(bytes: Uint8Array) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192)
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
function decode(text: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(text) || text.length % 4 === 1)
    return invalidCursor();
  try {
    const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    if (base64(bytes) !== text) return invalidCursor();
    return bytes;
  } catch {
    return invalidCursor();
  }
}
async function digest(binding: CursorBinding) {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(
      JSON.stringify([
        binding.repo,
        binding.rev,
        binding.path,
        binding.resolved,
      ]),
    ),
  );
  return [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
function key(secret: string) {
  if (!secret || encoder.encode(secret).length < 32)
    throw new ReadApiError(
      503,
      "read_unavailable",
      "Cursor signing is unavailable",
    );
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export async function encodeCursor(
  repo: Repo,
  adminToken: string,
  generation: number,
  binding: CursorBinding,
  state: Uint8Array,
): Promise<string> {
  if (!state.length || state.length > MAX_CURSOR_BYTES)
    return tooLarge("max_cursor_bytes");
  const hash = await digest(binding);
  if (state.length <= INLINE_CURSOR_BYTES) {
    const payload = base64(
      encoder.encode(
        JSON.stringify({ b: hash, o: binding.resolved, s: base64(state) }),
      ),
    );
    const mac = new Uint8Array(
      await crypto.subtle.sign(
        "HMAC",
        await key(adminToken),
        encoder.encode(`i1.${payload}`),
      ),
    );
    return `i1.${payload}.${base64(mac)}`;
  }
  const result = await repo.putReadCursor(
    hash,
    binding.resolved,
    state,
    generation,
  );
  if ("limit" in result) return tooLarge(result.limit);
  return `h1.${result.token}`;
}
export async function decodeCursor(
  repo: Repo,
  adminToken: string,
  text: string,
  binding: Omit<CursorBinding, "resolved">,
): Promise<{ resolved: string; state: Uint8Array }> {
  if (text.length > 4096) return invalidCursor();
  let hash: string, resolved: string, state: Uint8Array;
  if (/^h1\.[0-9a-f]{32}$/.test(text)) {
    const stored = await repo.getReadCursor(text.slice(3));
    if (!stored) return invalidCursor();
    ({ binding: hash, resolved, bytes: state } = stored);
  } else {
    const match = /^i1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(text);
    if (!match?.[1] || !match[2]) return invalidCursor();
    if (
      !(await crypto.subtle.verify(
        "HMAC",
        await key(adminToken),
        decode(match[2]),
        encoder.encode(`i1.${match[1]}`),
      ))
    )
      return invalidCursor();
    let value: { b: string; o: string; s: string };
    try {
      value = JSON.parse(new TextDecoder().decode(decode(match[1])));
    } catch {
      return invalidCursor();
    }
    if (
      typeof value?.b !== "string" ||
      typeof value.o !== "string" ||
      typeof value.s !== "string"
    )
      return invalidCursor();
    hash = value.b;
    resolved = value.o;
    state = decode(value.s);
    if (state.length > INLINE_CURSOR_BYTES) return invalidCursor();
  }
  if (
    !HEX_OID.test(resolved) ||
    hash !== (await digest({ ...binding, resolved }))
  )
    return invalidCursor();
  return { resolved, state };
}
