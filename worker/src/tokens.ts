// Repository tokens: `lgt_<16 hex id>_<43 base64url secret chars>`. Only the
// SHA-256 of the whole token is stored, in the repository's separate auth object.
export const TOKEN_PATTERN = /^lgt_([0-9a-f]{16})_[A-Za-z0-9_-]{43}$/;
export const MAX_REF_PREFIXES = 32;

export type TokenAccess = "read" | "write";
export interface TokenGrant {
  id: string;
  access: TokenAccess;
  refPrefixes: string[] | null;
}
/** Public description of a token. Never contains the secret or its hash. */
export interface TokenDescription {
  id: string;
  access: TokenAccess;
  ref_prefixes: string[] | null;
  expires_at: string | null;
  created_at: string;
}

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

export function newToken(): { id: string; token: string } {
  const id = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  const secret = base64url(crypto.getRandomValues(new Uint8Array(32)));
  return { id, token: `lgt_${id}_${secret}` };
}

export async function tokenDigest(token: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
}

export function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

export function fromHex(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g) ?? [], (pair) =>
    Number.parseInt(pair, 16),
  );
}

/** A ref prefix must name part of the refs/ namespace without wildcards. */
export function validRefPrefix(prefix: unknown): prefix is string {
  return (
    typeof prefix === "string" &&
    prefix.startsWith("refs/") &&
    new TextEncoder().encode(prefix).byteLength <= 256 &&
    !prefix.includes("..") &&
    !Array.from(prefix).some(
      (c) =>
        c.charCodeAt(0) <= 32 ||
        c.charCodeAt(0) === 127 ||
        "~^:?*[\\".includes(c),
    )
  );
}
