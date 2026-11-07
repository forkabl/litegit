export async function authorized(
  request: Request,
  token: string,
): Promise<boolean> {
  const match = /^Bearer (.+)$/.exec(
    request.headers.get("Authorization") ?? "",
  );
  if (!token || !match?.[1]) return false;
  const encoder = new TextEncoder();
  if (encoder.encode(token).byteLength < 32) return false;
  // Fixed-size digests let timingSafeEqual handle tokens of any length.
  const [supplied, expected] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(match[1])),
    crypto.subtle.digest("SHA-256", encoder.encode(token)),
  ]);
  return crypto.subtle.timingSafeEqual(supplied, expected);
}
