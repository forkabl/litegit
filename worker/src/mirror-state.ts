import { devHooksEnabled } from "./dev";
import type { RefResult, RepositoryRefs } from "./git/types";

export type MirrorConfig = { url: string; refs: string[] };
export type MirrorEnvironment = {
  ENVIRONMENT?: string;
  GITHUB_MIRROR_TEST_URL?: string;
  GITHUB_MIRROR_TOKEN?: string;
};
export type MirrorErrorCode =
  | "mirror_credential_missing"
  | "mirror_auth_failed"
  | "mirror_unreachable"
  | "mirror_target_unavailable"
  | "mirror_protocol_error"
  | "mirror_ref_rejected"
  | "mirror_unpack_failed"
  | "mirror_limit"
  | "mirror_storage_error"
  | "mirror_timeout"
  | "mirror_dispatch_failed"
  | "mirror_stale";
export class MirrorError extends Error {
  constructor(readonly code: MirrorErrorCode) {
    super(code);
  }
}
export const MIRROR_DELAY = 2_000;
// The client cancels all I/O after five minutes, well before lease expiry.
export const MIRROR_TIMEOUT = 5 * 60_000;
export const MIRROR_LEASE = 15 * 60_000;
export const MIRROR_SCHEMA = `CREATE TABLE mirror_state (singleton INTEGER PRIMARY KEY CHECK(singleton=1), payload TEXT NOT NULL);`;

export function validMirrorConfig(
  value: unknown,
  env: MirrorEnvironment,
): value is MirrorConfig {
  if (!value || typeof value !== "object") return false;
  const c = value as MirrorConfig;
  if (
    Object.keys(c).some((key) => !["url", "refs"].includes(key)) ||
    typeof c.url !== "string" ||
    c.url.length > 2048 ||
    !Array.isArray(c.refs) ||
    c.refs.length < 1 ||
    c.refs.length > 2 ||
    new Set(c.refs).size !== c.refs.length ||
    c.refs.some((ref) => !["refs/heads/*", "refs/tags/*"].includes(ref))
  )
    return false;
  // No redirects, credentials, ports, encoded paths or arbitrary network hosts.
  if (
    /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}\.git$/.test(
      c.url,
    )
  ) {
    const name = c.url.split("/").at(-1)?.slice(0, -4);
    return name !== "." && name !== "..";
  }
  // A trusted deployment var pins the local/throwaway fixture. Request input
  // alone can never authorize an arbitrary URL, even in development.
  return (
    devHooksEnabled(env) &&
    !!env.GITHUB_MIRROR_TEST_URL &&
    c.url === env.GITHUB_MIRROR_TEST_URL &&
    /^https?:\/\//.test(c.url) &&
    !new URL(c.url).username &&
    !new URL(c.url).password &&
    !new URL(c.url).search &&
    !new URL(c.url).hash
  );
}

export type MirrorAuthorityState = {
  epoch: string;
  config: MirrorConfig | null;
  lease: {
    id: string;
    epoch: string;
    generation: number;
    until: number;
  } | null;
};
/** Config and the external side-effect lease must not roll back with PITR. */
export class MirrorAuthority {
  constructor(private readonly sql: SqlStorage) {
    sql.exec(
      "CREATE TABLE IF NOT EXISTS mirror_authority (singleton INTEGER PRIMARY KEY CHECK(singleton=1), payload TEXT NOT NULL)",
    );
  }
  read(): MirrorAuthorityState {
    const row = this.sql
      .exec<{ payload: string }>(
        "SELECT payload FROM mirror_authority WHERE singleton=1",
      )
      .toArray()[0];
    return row
      ? JSON.parse(row.payload)
      : { epoch: "", config: null, lease: null };
  }
  private save(value: MirrorAuthorityState) {
    this.sql.exec(
      "INSERT INTO mirror_authority VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET payload=excluded.payload",
      JSON.stringify(value),
    );
  }
  configure(config: MirrorConfig | null) {
    const state = this.read();
    if (JSON.stringify(state.config) !== JSON.stringify(config)) {
      state.epoch = crypto.randomUUID();
      state.config = config;
      this.save(state);
    }
    return state;
  }
  claim(id: string, epoch: string, generation: number) {
    const state = this.read();
    if (
      !state.config ||
      state.epoch !== epoch ||
      (state.lease && state.lease.until > Date.now())
    )
      return null;
    const previous = state.lease?.id ?? null;
    state.lease = { id, epoch, generation, until: Date.now() + MIRROR_LEASE };
    this.save(state);
    return { ...state.lease, previous };
  }
  matches(id: string, generation: number) {
    const state = this.read();
    return (
      !!state.config &&
      state.lease?.id === id &&
      state.lease.epoch === state.epoch &&
      state.lease.generation === generation &&
      state.lease.until > Date.now()
    );
  }
  release(id: string) {
    const state = this.read();
    if (state.lease?.id === id) {
      state.lease = null;
      this.save(state);
    }
  }
}

export type MirrorRun = {
  id: string;
  epoch: string;
  generation: number;
  version: number;
  until: number;
  config: MirrorConfig;
  refs: RepositoryRefs["refs"];
};
export type MirrorResult = {
  ok: boolean;
  error: MirrorErrorCode | null;
  refs: RefResult[];
  bytes?: number;
  storageRequests?: number;
  wasmBytes?: number;
};
type DeliveryState = {
  epoch: string;
  generation: number;
  desired: number;
  mirrored: number | null;
  run:
    | (Pick<MirrorRun, "id" | "generation" | "version" | "until" | "epoch"> & {
        pendingAfter?: number | null;
      })
    | null;
  attempts: number;
  next: number | null;
  lastAttempt: number | null;
  error: MirrorErrorCode | null;
  pendingSince?: number | null;
  results: RefResult[];
};
export class MirrorState {
  constructor(private readonly sql: SqlStorage) {}
  read(): DeliveryState | null {
    const row = this.sql
      .exec<{ payload: string }>(
        "SELECT payload FROM mirror_state WHERE singleton=1",
      )
      .toArray()[0];
    return row ? JSON.parse(row.payload) : null;
  }
  save(state: DeliveryState) {
    this.sql.exec(
      "INSERT INTO mirror_state VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET payload=excluded.payload",
      JSON.stringify(state),
    );
  }
  sync(authority: MirrorAuthorityState, generation: number, version: number) {
    let state = this.read();
    if (
      !state ||
      state.epoch !== authority.epoch ||
      state.generation !== generation
    ) {
      state = {
        epoch: authority.epoch,
        generation,
        desired: version,
        mirrored: null,
        run: null,
        attempts: 0,
        next: authority.config ? Date.now() + MIRROR_DELAY : null,
        lastAttempt: null,
        pendingSince: authority.config ? Date.now() : null,
        error: null,
        results: [],
      };
      this.save(state);
    }
    return state;
  }
  // Called inside the same SQLite transaction as the ref updates.
  changed(version: number) {
    const state = this.read();
    if (!state) return;
    if (state.desired === state.mirrored || state.pendingSince == null)
      state.pendingSince = Date.now();
    if (state.run && version > state.run.version && !state.run.pendingAfter)
      state.run.pendingAfter = Date.now();
    state.desired = version;
    // Preserve failure backoff; ordinary bursts debounce behind one alarm.
    if (state.next === null) state.next = Date.now() + MIRROR_DELAY;
    this.save(state);
  }
  finish(id: string, result: MirrorResult) {
    const state = this.read();
    if (state?.run?.id !== id) return;
    if (result.ok) {
      state.mirrored = state.run.version;
      state.pendingSince =
        state.desired === state.mirrored
          ? null
          : (state.run.pendingAfter ?? state.pendingSince ?? Date.now());
      state.attempts = 0;
      state.error = null;
      state.next =
        state.desired === state.mirrored ? null : Date.now() + MIRROR_DELAY;
    } else {
      state.error = result.error ?? "mirror_dispatch_failed";
      state.attempts++;
      state.next =
        Date.now() +
        Math.min(300_000, 2_000 * 2 ** Math.min(state.attempts - 1, 8));
    }
    state.run = null;
    state.results = result.refs;
    this.save(state);
  }
  status(config: MirrorConfig | null) {
    const s = this.read();
    return {
      enabled: !!config,
      url: config?.url ?? null,
      refs: config?.refs ?? [],
      desired_ref_version: s?.desired ?? 0,
      last_mirrored_ref_version: s?.mirrored ?? null,
      lag:
        s?.mirrored === null || !s ? null : Math.max(0, s.desired - s.mirrored),
      state: !config
        ? "disabled"
        : s?.run
          ? "running"
          : s?.error
            ? "retrying"
            : s?.next
              ? "pending"
              : "synced",
      last_error: s?.error ?? null,
      next_retry_at: config && s?.next ? new Date(s.next).toISOString() : null,
      last_attempt_at: s?.lastAttempt
        ? new Date(s.lastAttempt).toISOString()
        : null,
      ref_results: s?.results ?? [],
    };
  }
}
