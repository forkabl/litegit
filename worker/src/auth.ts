export async function authorized(
  request: Request,
  token: string,
): Promise<boolean> {
  const match = /^Bearer (.+)$/.exec(
    request.headers.get("Authorization") ?? "",
  );
  return match?.[1] !== undefined && tokenMatches(match[1], token);
}

export async function basicAuthorized(
  request: Request,
  token: string,
): Promise<boolean> {
  const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(
    request.headers.get("Authorization") ?? "",
  );
  if (!match?.[1]) return false;
  try {
    const decoded = atob(match[1]);
    const separator = decoded.indexOf(":");
    if (separator < 0) return false;
    const password = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(
      Uint8Array.from(decoded.slice(separator + 1), (c) => c.charCodeAt(0)),
    );
    return tokenMatches(password, token);
  } catch {
    return false;
  }
}

async function tokenMatches(
  suppliedToken: string,
  token: string,
): Promise<boolean> {
  if (!token) return false;
  const encoder = new TextEncoder();
  if (encoder.encode(token).byteLength < 32) return false;
  const [supplied, expected] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(suppliedToken)),
    crypto.subtle.digest("SHA-256", encoder.encode(token)),
  ]);
  return crypto.subtle.timingSafeEqual(supplied, expected);
}
