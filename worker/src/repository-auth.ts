import { DurableObject } from "cloudflare:workers";
import { devHooksEnabled } from "./dev";
import {
  RestoreInProgress,
  type RestoreOperation,
  type RestoreSnapshot,
} from "./restore-state";
import {
  fromHex,
  newToken,
  TOKEN_PATTERN,
  type TokenAccess,
  type TokenDescription,
  type TokenGrant,
  toHex,
  tokenDigest,
} from "./tokens";

export type LegacyTokenRow = {
  id: string;
  hash: string;
  access: TokenAccess;
  ref_prefixes: string | null;
  expires_at: number | null;
  created_at: number;
};
function describe(row: LegacyTokenRow): TokenDescription {
  return {
    id: row.id,
    access: row.access,
    ref_prefixes: row.ref_prefixes ? JSON.parse(row.ref_prefixes) : null,
    expires_at:
      row.expires_at === null ? null : new Date(row.expires_at).toISOString(),
    created_at: new Date(row.created_at).toISOString(),
  };
}

/** Authorization and restore coordination deliberately live outside PITR. */
export class RepositoryAuth extends DurableObject<Env> {
  private driving: Promise<RestoreOperation> | undefined;
  private drivingId: string | undefined;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS identity (singleton INTEGER PRIMARY KEY CHECK(singleton=1), repository_id TEXT NOT NULL, imported INTEGER NOT NULL, generation INTEGER NOT NULL DEFAULT 0, active TEXT);
      CREATE TABLE IF NOT EXISTS tokens (id TEXT PRIMARY KEY, hash TEXT NOT NULL, access TEXT NOT NULL, ref_prefixes TEXT, expires_at INTEGER, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS restores (key TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS dev_checkpoint (singleton INTEGER PRIMARY KEY CHECK(singleton=1), at INTEGER NOT NULL, payload TEXT NOT NULL);
    `);
  }
  /** Import once, including an empty legacy table. Replayed PITR rows never
   * overwrite current tokens or undo a revocation. */
  async importLegacy(
    repositoryId: string,
    rows: LegacyTokenRow[],
  ): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const identity = sql
        .exec<{ repository_id: string; imported: number }>(
          "SELECT repository_id,imported FROM identity WHERE singleton=1",
        )
        .toArray()[0];
      if (identity && identity.repository_id !== repositoryId)
        throw new Error("Repository identity mismatch");
      if (identity?.imported) return;
      for (const row of rows)
        sql.exec(
          "INSERT INTO tokens(id,hash,access,ref_prefixes,expires_at,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING",
          row.id,
          row.hash,
          row.access,
          row.ref_prefixes,
          row.expires_at,
          row.created_at,
        );
      sql.exec(
        "INSERT INTO identity(singleton,repository_id,imported) VALUES(1,?,1) ON CONFLICT(singleton) DO UPDATE SET imported=1",
        repositoryId,
      );
    });
  }
  private operation(key: string): RestoreOperation | null {
    const row = this.ctx.storage.sql
      .exec<{ payload: string }>(
        "SELECT payload FROM restores WHERE key=?",
        key,
      )
      .toArray()[0];
    return row ? JSON.parse(row.payload) : null;
  }
  private save(op: RestoreOperation) {
    this.ctx.storage.sql.exec(
      "INSERT INTO restores(key,payload) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET payload=excluded.payload",
      op.key,
      JSON.stringify(op),
    );
  }
  private readState(): {
    generation: number;
    operation: RestoreOperation | null;
  } {
    const row = this.ctx.storage.sql
      .exec<{ generation: number; active: string | null }>(
        "SELECT generation,active FROM identity WHERE singleton=1",
      )
      .toArray()[0];
    return {
      generation: row?.generation ?? 0,
      operation: row?.active ? this.operation(row.active) : null,
    };
  }
  async state() {
    return this.readState();
  }
  private assertOpen(expectedGeneration?: number) {
    if (
      expectedGeneration !== undefined &&
      this.readState().generation !== expectedGeneration
    )
      throw new RestoreInProgress();
    if (
      this.ctx.storage.sql
        .exec("SELECT 1 FROM identity WHERE active IS NOT NULL")
        .toArray().length
    )
      throw new RestoreInProgress();
  }
  async verifyToken(token: string): Promise<TokenGrant | null> {
    this.assertOpen();
    const id = TOKEN_PATTERN.exec(token)?.[1];
    const supplied = await tokenDigest(token);
    this.assertOpen();
    const row = id
      ? this.ctx.storage.sql
          .exec<LegacyTokenRow>("SELECT * FROM tokens WHERE id=?", id)
          .toArray()[0]
      : undefined;
    const match = crypto.subtle.timingSafeEqual(
      supplied,
      row ? fromHex(row.hash) : new Uint8Array(32),
    );
    if (
      !row ||
      !match ||
      (row.expires_at !== null && row.expires_at <= Date.now())
    )
      return null;
    return {
      id: row.id,
      access: row.access,
      refPrefixes: row.ref_prefixes ? JSON.parse(row.ref_prefixes) : null,
    };
  }
  async createToken(
    access: TokenAccess,
    prefixes: string[] | null,
    expires: number | null,
    generation: number,
  ) {
    this.assertOpen(generation);
    const { id, token } = newToken();
    const hash = toHex(await tokenDigest(token));
    this.assertOpen(generation);
    const row: LegacyTokenRow = {
      id,
      hash,
      access,
      ref_prefixes: prefixes ? JSON.stringify(prefixes) : null,
      expires_at: expires,
      created_at: Date.now(),
    };
    this.ctx.storage.sql.exec(
      "INSERT INTO tokens(id,hash,access,ref_prefixes,expires_at,created_at) VALUES(?,?,?,?,?,?)",
      id,
      hash,
      access,
      row.ref_prefixes,
      expires,
      row.created_at,
    );
    return { ...describe(row), token };
  }
  async listTokens() {
    this.assertOpen();
    return this.ctx.storage.sql
      .exec<LegacyTokenRow>("SELECT * FROM tokens ORDER BY created_at,id")
      .toArray()
      .map(describe);
  }
  async revokeToken(id: string, generation: number) {
    this.assertOpen(generation);
    return (
      this.ctx.storage.sql
        .exec("DELETE FROM tokens WHERE id=? RETURNING id", id)
        .toArray().length === 1
    );
  }
  private repository() {
    const { repository_id: id } = this.ctx.storage.sql
      .exec<{ repository_id: string }>(
        "SELECT repository_id FROM identity WHERE singleton=1",
      )
      .one();
    return this.env.REPOSITORIES.get(this.env.REPOSITORIES.idFromString(id));
  }
  async restoreStatus(key: string) {
    return this.operation(key);
  }
  async restore(
    key: string,
    at: number,
  ): Promise<RestoreOperation | "key_reused" | "busy" | "invalid_time"> {
    let op = this.operation(key);
    if (op && op.at !== at) return "key_reused";
    if (op?.phase === "complete") return op;
    if (this.driving)
      return this.drivingId === op?.operation_id ? this.driving : "busy";
    if (!op) {
      if (at > Date.now() || at < Date.now() - 30 * 86400000)
        return "invalid_time";
      const state = this.readState();
      if (state.operation) return "busy";
      const created: RestoreOperation = {
        operation_id: crypto.randomUUID(),
        key,
        at,
        generation: state.generation + 1,
        phase: "fencing",
      };
      this.ctx.storage.transactionSync(() => {
        this.save(created);
        this.ctx.storage.sql.exec(
          "UPDATE identity SET active=?,generation=? WHERE singleton=1",
          key,
          created.generation,
        );
      });
      op = created;
    }
    this.drivingId = op.operation_id;
    this.driving = this.drive(op).finally(() => {
      this.driving = undefined;
      this.drivingId = undefined;
    });
    return this.driving;
  }
  private async drive(op: RestoreOperation): Promise<RestoreOperation> {
    try {
      let repo = this.repository();
      if (op.phase === "fencing" || op.phase === "preparing") {
        await repo.fenceForRestore(op.operation_id, op.generation);
        op.phase = "preparing";
        delete op.error;
        this.save(op);
        const checkpoint = await this.testSnapshot(op.at);
        const prepared = await repo.prepareRestore(
          op.operation_id,
          op.at,
          !!checkpoint,
        );
        if (!prepared.ok) {
          op.error = "restore_unavailable";
          this.save(op);
          return op;
        }
        op.before_session = prepared.session;
        op.bookmark = prepared.bookmark;
        op.undo_bookmark = prepared.undoBookmark;
        op.test = !!checkpoint;
        op.phase = "restarting";
        this.save(op);
      }
      if (op.phase === "restarting") {
        let info = await repo.restoreSession();
        if (info.session === op.before_session) {
          try {
            await repo.restartForRestore(op.operation_id, op.before_session);
          } catch {
            /* Verify a new session; an RPC exception alone proves nothing. */
          }
          repo = this.repository();
          info = await repo.restoreSession();
        }
        if (
          info.session === op.before_session ||
          info.fence !== op.operation_id ||
          info.generation !== op.generation
        ) {
          op.error = "restart_unconfirmed";
          this.save(op);
          return op;
        }
        op.session = info.session;
        op.phase = "verifying";
        delete op.error;
        this.save(op);
      }
      if (op.phase === "verifying" || op.phase === "releasing") {
        repo = this.repository();
        await repo.fenceForRestore(op.operation_id, op.generation);
        const verified = await repo.verifyRestore(
          op.operation_id,
          op.before_session ?? "",
          op.generation,
        );
        if (!verified.ok) {
          op.error = "verification_failed";
          this.save(op);
          return op;
        }
        op.session = verified.session;
        op.refs = verified.refs;
        op.phase = "releasing";
        delete op.error;
        this.save(op);
        await repo.clearRestoreFence(
          op.operation_id,
          op.session,
          op.generation,
        );
        // No await between completing the operation and clearing the auth fence.
        const completed: RestoreOperation = { ...op, phase: "complete" };
        this.ctx.storage.transactionSync(() => {
          this.save(completed);
          this.ctx.storage.sql.exec(
            "UPDATE identity SET active=NULL WHERE active=?",
            op.key,
          );
        });
        op = completed;
      }
      return op;
    } catch {
      op.error = "restore_failed";
      this.save(op);
      return op;
    }
  }
  /** Local E2E simulation. Real PITR is still exercised by the remote suite. */
  async devCheckpoint(): Promise<{ at: string }> {
    if (!devHooksEnabled(this.env)) throw new Error("dev_hooks_disabled");
    this.assertOpen();
    const snapshot = await this.repository().restoreTestSnapshot();
    // Emulate a pre-migration PITR image containing legacy token hashes.
    snapshot.tokens = this.ctx.storage.sql
      .exec<LegacyTokenRow>("SELECT * FROM tokens")
      .toArray();
    const at = Date.now();
    this.ctx.storage.sql.exec(
      "INSERT INTO dev_checkpoint(singleton,at,payload) VALUES(1,?,?) ON CONFLICT(singleton) DO UPDATE SET at=excluded.at,payload=excluded.payload",
      at,
      JSON.stringify(snapshot),
    );
    return { at: new Date(at).toISOString() };
  }
  async testSnapshot(at: number): Promise<RestoreSnapshot | null> {
    if (!devHooksEnabled(this.env)) return null;
    const row = this.ctx.storage.sql
      .exec<{ payload: string }>(
        "SELECT payload FROM dev_checkpoint WHERE singleton=1 AND at=?",
        at,
      )
      .toArray()[0];
    return row ? JSON.parse(row.payload) : null;
  }
}
