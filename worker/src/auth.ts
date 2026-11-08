import { authFor, RestoreInProgress } from "./restore-state";
import { TOKEN_PATTERN, type TokenGrant } from "./tokens";

/** Who a request acts as: the admin, or a token of one repository. */
export type Principal =
  | { kind: "admin"; generation?: number }
  | ({ kind: "token"; generation: number } & TokenGrant);

export function bearerCredential(request: Request): string | undefined {
  return /^Bearer (.+)$/.exec(request.headers.get("Authorization") ?? "")?.[1];
}

/** The password of HTTP Basic credentials; the username is ignored. */
export function basicCredential(request: Request): string | undefined {
  const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(
    request.headers.get("Authorization") ?? "",
  );
  if (!match?.[1]) return undefined;
  try {
    const decoded = atob(match[1]);
    const separator = decoded.indexOf(":");
    if (separator < 0) return undefined;
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      Uint8Array.from(decoded.slice(separator + 1), (c) => c.charCodeAt(0)),
    );
  } catch {
    return undefined;
  }
}

/** Repository tokens are checked in the auth object paired with this repository. */
export async function principalFor(
  credential: string | undefined,
  env: Env,
  repoId: string | null,
  allowRestore = false,
): Promise<Principal | null> {
  if (credential === undefined) return null;
  const admin = await tokenMatches(credential, env.ADMIN_TOKEN);
  if (!admin && !TOKEN_PATTERN.test(credential)) return null;
  if (!repoId) return admin ? { kind: "admin" } : null;
  const auth = authFor(env, repoId);
  if (admin) {
    let state = await auth.state();
    if (allowRestore) return { kind: "admin", generation: state.generation };
    if (state.operation) throw new RestoreInProgress();
    await env.REPOSITORIES.getByName(repoId).initializeAuth();
    state = await auth.state();
    if (state.operation) throw new RestoreInProgress();
    return { kind: "admin", generation: state.generation };
  }
  // A shaped credential may need the one-time legacy import. Once imported,
  // unknown/revoked/expired tokens never inspect repository or restore state.
  let grant = await auth.verifyToken(credential);
  if (!grant && (await auth.needsImport())) {
    await env.REPOSITORIES.getByName(repoId).initializeAuth();
    grant = await auth.verifyToken(credential);
  }
  if (!grant) return null;
  const state = await auth.state();
  if (state.operation) throw new RestoreInProgress();
  if (!(await env.REPOSITORIES.getByName(repoId).initializeAuth())) return null;
  return { kind: "token", ...grant, generation: state.generation };
}

export async function authorized(
  request: Request,
  token: string,
): Promise<boolean> {
  const credential = bearerCredential(request);
  return credential !== undefined && tokenMatches(credential, token);
}

export async function tokenMatches(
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
