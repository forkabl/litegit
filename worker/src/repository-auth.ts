import { DurableObject } from "cloudflare:workers";
import { devHooksEnabled } from "./dev";
import {
  MirrorAuthority,
  type MirrorConfig,
  validMirrorConfig,
} from "./mirror-state";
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
  private readonly mirror: MirrorAuthority;
  private driving: Promise<RestoreOperation> | undefined;
  private drivingId: string | undefined;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.mirror = new MirrorAuthority(ctx.storage.sql);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS identity (singleton INTEGER PRIMARY KEY CHECK(singleton=1), repository_id TEXT NOT NULL, imported INTEGER NOT NULL, generation INTEGER NOT NULL DEFAULT 0, active TEXT);
      CREATE TABLE IF NOT EXISTS tokens (id TEXT PRIMARY KEY, hash TEXT NOT NULL, access TEXT NOT NULL, ref_prefixes TEXT, expires_at INTEGER, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS restores (key TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS restore_test_images (bookmark TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS durability_gc_gate(singleton INTEGER PRIMARY KEY CHECK(singleton=1),owner TEXT NOT NULL);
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
  async mirrorAuthority() {
    return this.mirror.read();
  }
  async configureMirror(config: MirrorConfig | null, generation: number) {
    this.assertOpen(generation);
    if (config && !validMirrorConfig(config, this.env))
      throw new Error("Invalid mirror config");
    return this.mirror.configure(config);
  }
  async claimMirror(id: string, epoch: string, generation: number) {
    this.assertOpen(generation);
    return this.mirror.claim(id, epoch, generation);
  }
  async checkMirrorLease(id: string, generation: number) {
    this.assertOpen(generation);
    return this.mirror.matches(id, generation);
  }
  async releaseMirrorLease(id: string) {
    this.mirror.release(id);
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
  async needsImport(): Promise<boolean> {
    return !this.ctx.storage.sql
      .exec("SELECT 1 FROM identity WHERE imported=1")
      .toArray().length;
  }
  async verifyToken(token: string): Promise<TokenGrant | null> {
    const id = TOKEN_PATTERN.exec(token)?.[1];
    const supplied = await tokenDigest(token);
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
    this.assertOpen();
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
  /** A GC gate never expires: retry finishes its idempotent S3 deletes
   * before releasing this job gate. Otherwise a slow DELETE could race PITR. */
  async acquireGarbageCollection(owner: string, generation: number) {
    this.assertOpen(generation);
    const old = this.ctx.storage.sql
      .exec<{ owner: string }>(
        "SELECT owner FROM durability_gc_gate WHERE singleton=1",
      )
      .toArray()[0];
    if (old && old.owner !== owner) return false;
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO durability_gc_gate VALUES(1,?)",
      owner,
    );
    return true;
  }
  async releaseGarbageCollection(owner: string) {
    this.ctx.storage.sql.exec(
      "DELETE FROM durability_gc_gate WHERE owner=?",
      owner,
    );
  }
  async garbageOwner() {
    return (
      this.ctx.storage.sql
        .exec<{ owner: string }>(
          "SELECT owner FROM durability_gc_gate WHERE singleton=1",
        )
        .toArray()[0]?.owner ?? null
    );
  }
  private garbageBusy() {
    return (
      this.ctx.storage.sql.exec("SELECT 1 FROM durability_gc_gate").toArray()
        .length > 0
    );
  }
  async beginBucketRecovery(key: string): Promise<RestoreOperation> {
    await this.repository().releaseFinishedGarbageCollection();
    const old = this.operation(key);
    if (old?.action === "recover") {
      if (old.phase === "complete" || old.phase === "failed") return old;
      await this.repository().fenceForRestore(old.operation_id, old.generation);
      return old;
    }
    const state = this.readState();
    if (state.operation || this.garbageBusy()) throw new RestoreInProgress();
    const op: RestoreOperation = {
      operation_id: crypto.randomUUID(),
      key,
      at: Date.now(),
      generation: state.generation + 1,
      phase: "fencing",
      action: "recover",
      scheduled: "no",
    };
    this.ctx.storage.transactionSync(() => {
      this.save(op);
      this.ctx.storage.sql.exec(
        "UPDATE identity SET active=?,generation=? WHERE singleton=1",
        key,
        op.generation,
      );
    });
    await this.repository().fenceForRestore(op.operation_id, op.generation);
    return op;
  }
  async finishBucketRecovery(key: string, success: boolean) {
    const op = this.operation(key);
    if (op?.action !== "recover") throw new Error("Recovery operation missing");
    if (["complete", "failed"].includes(op.phase)) return op;
    if (this.readState().operation?.operation_id !== op.operation_id)
      throw new RestoreInProgress();
    if (!success) op.error = "verification_failed";
    const finished = await this.finishRelease(
      op,
      success ? "complete" : "failed",
    );
    this.ctx.storage.sql.exec(
      "DELETE FROM restores WHERE json_extract(payload,'$.action')='recover' AND json_extract(payload,'$.phase') IN ('complete','failed') AND key NOT IN (SELECT key FROM restores WHERE json_extract(payload,'$.action')='recover' ORDER BY rowid DESC LIMIT 32) AND key NOT IN (SELECT active FROM identity WHERE active IS NOT NULL)",
    );
    return finished;
  }
  async restoreStatus(key: string) {
    return this.operation(key);
  }
  async restore(
    key: string,
    at: number,
  ): Promise<
    RestoreOperation | "key_reused" | "busy" | "invalid_time" | "aborted"
  > {
    await this.repository().releaseFinishedGarbageCollection();
    let op = this.operation(key);
    if (op && (op.at !== at || op.action === "recover")) return "key_reused";
    if (op?.phase === "complete") return op;
    if (op?.phase === "aborted") return "aborted";
    if (this.driving)
      return this.drivingId === op?.operation_id ? this.driving : "busy";
    if (!op || op.phase === "failed") {
      if (at > Date.now() || at < Date.now() - 30 * 86400000)
        return "invalid_time";
      const state = this.readState();
      if (state.operation || this.garbageBusy()) return "busy";
      const created: RestoreOperation = {
        operation_id: crypto.randomUUID(),
        key,
        at,
        generation: state.generation + 1,
        phase: "fencing",
        action: "restore",
        scheduled: "no",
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
    return this.startDrive(op);
  }
  async abortRestore(
    key: string,
  ): Promise<RestoreOperation | "not_found" | "not_pending" | "busy"> {
    let op = this.operation(key);
    if (!op) return "not_found";
    if (op.action === "recover") return "busy";
    if (op.phase === "aborted") return op;
    if (op.phase === "complete" || op.phase === "failed") return "not_pending";
    if (this.driving) return "busy";
    const state = this.readState();
    if (state.operation?.operation_id !== op.operation_id) return "not_pending";
    if (op.action !== "abort") {
      op = {
        ...op,
        action: "abort",
        generation: state.generation + 1,
        phase: "fencing",
      };
      delete op.before_session;
      delete op.session;
      delete op.completion;
      delete op.error;
      delete op.refs;
      delete op.repository_exists;
      const replacement = op;
      this.ctx.storage.transactionSync(() => {
        this.save(replacement);
        this.ctx.storage.sql.exec(
          "UPDATE identity SET generation=? WHERE active=?",
          replacement.generation,
          key,
        );
      });
    }
    return this.startDrive(op);
  }
  private startDrive(op: RestoreOperation): Promise<RestoreOperation> {
    this.drivingId = op.operation_id;
    this.driving = this.drive(op).finally(() => {
      this.driving = undefined;
      this.drivingId = undefined;
    });
    return this.driving;
  }
  private saveImage(bookmark: string, snapshot: RestoreSnapshot) {
    this.ctx.storage.sql.exec(
      "INSERT INTO restore_test_images(bookmark,payload) VALUES(?,?) ON CONFLICT(bookmark) DO NOTHING",
      bookmark,
      JSON.stringify(snapshot),
    );
  }
  private async captureTestRecovery(op: RestoreOperation) {
    const bookmark = `dev:recovery:${op.operation_id}`;
    if (!(await this.restoreTestImage(op.operation_id, bookmark))) {
      const snapshot = await this.repository().restoreTestSnapshot(
        op.operation_id,
      );
      // Recovery restores data, not already-consumed injection flags or plans.
      snapshot.kv = (snapshot.kv ?? []).filter(
        (row) =>
          !String(row.key).startsWith("fault:") &&
          row.key !== "test:scheduled_restore",
      );
      this.saveImage(bookmark, snapshot);
      op.allow_absent = !snapshot.repository?.length;
    }
    op.recovery_bookmark = bookmark;
    return bookmark;
  }
  private async finishRelease(
    op: RestoreOperation,
    completion: "complete" | "failed" | "aborted",
  ): Promise<RestoreOperation> {
    op.phase = "releasing";
    op.completion = completion;
    if (completion !== "failed") delete op.error;
    this.save(op);
    const repo = this.repository();
    if (op.scheduled === "no") {
      // Read-only preparation never armed PITR. The unchanged session is safe.
      await repo.fenceForRestore(op.operation_id, op.generation);
      op.session = (await repo.restoreSession()).session;
      this.save(op);
    }
    await repo.clearRestoreFence(
      op.operation_id,
      op.session ?? "",
      op.generation,
    );
    const finished: RestoreOperation = { ...op, phase: completion };
    this.ctx.storage.transactionSync(() => {
      this.save(finished);
      this.ctx.storage.sql.exec(
        "UPDATE identity SET active=NULL WHERE active=?",
        op.key,
      );
    });
    return finished;
  }
  private async drive(op: RestoreOperation): Promise<RestoreOperation> {
    try {
      let repo = this.repository();
      if (op.phase === "fencing" || op.phase === "preparing") {
        await repo.fenceForRestore(op.operation_id, op.generation);
        op.phase = "preparing";
        delete op.error;
        this.save(op);
        if (op.action === "abort") {
          if (op.scheduled === "no")
            return await this.finishRelease(op, "aborted");
          if (op.test) {
            this.requireDev();
            op.bookmark = await this.captureTestRecovery(op);
          } else {
            const known = op.recovery_bookmark ?? op.undo_bookmark;
            if (known) op.bookmark = known;
            else {
              // Legacy operations may have lost their preparation receipt.
              // Explicit abort preserves the current state, but still arms a
              // bookmark and proves a restart before releasing the old fence.
              const current = await repo.currentRestoreBookmark(
                op.operation_id,
              );
              op.bookmark = current.bookmark;
              op.allow_absent = !current.exists;
            }
          }
        } else {
          const checkpoint = await this.testSnapshot(op.at);
          const prepared = await repo.readRestoreBookmarks(
            op.operation_id,
            op.at,
            !!checkpoint,
          );
          if (!prepared.ok) {
            op.error = "restore_unavailable";
            if (op.scheduled === "no")
              return await this.finishRelease(op, "failed");
            // Old operations without an explicit scheduling record are unknown,
            // not proof that nothing was armed by the previous implementation.
            this.save(op);
            return op;
          }
          op.bookmark = prepared.bookmark;
          op.recovery_bookmark ??= prepared.recoveryBookmark;
          op.test = !!checkpoint;
          if (checkpoint) {
            await this.captureTestRecovery(op);
            op.bookmark = `dev:target:${op.operation_id}`;
            this.saveImage(op.bookmark, checkpoint);
          }
        }
        op.phase = "scheduling";
        op.scheduled = "unknown";
        this.save(op);
      }
      if (op.phase === "scheduling") {
        repo = this.repository();
        await repo.fenceForRestore(op.operation_id, op.generation);
        const info = await repo.restoreSession();
        op.before_session = info.session;
        this.save(op);
        if (!op.bookmark) throw new Error("Restore bookmark missing");
        const scheduled = await repo.scheduleRestore(
          op.operation_id,
          op.generation,
          info.session,
          op.bookmark,
          !!op.test,
        );
        op.undo_bookmark ??= scheduled.undoBookmark;
        op.before_session = scheduled.session;
        op.scheduled = "yes";
        op.phase = "restarting";
        delete op.error;
        this.save(op);
      }
      if (op.phase === "restarting") {
        let info = await repo.restoreSession();
        if (info.session === op.before_session) {
          try {
            await repo.restartForRestore(op.operation_id, op.before_session);
          } catch {
            /* A thrown RPC is not restart proof. */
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
        if (op.scheduled === "no" && op.completion)
          return await this.finishRelease(op, op.completion);
        repo = this.repository();
        await repo.fenceForRestore(op.operation_id, op.generation);
        const verified = await repo.verifyRestore(
          op.operation_id,
          op.before_session ?? "",
          op.generation,
          op.action === "abort" && !!op.allow_absent,
        );
        if (!verified.ok) {
          op.error = "verification_failed";
          this.save(op);
          return op;
        }
        op.session = verified.session;
        op.refs = verified.refs;
        op.repository_exists = verified.exists;
        delete op.error;
        return await this.finishRelease(
          op,
          op.action === "abort" ? "aborted" : "complete",
        );
      }
      return op;
    } catch {
      op.error =
        op.phase === "scheduling" ? "schedule_unconfirmed" : "restore_failed";
      if (op.scheduled === "no" && op.phase !== "releasing") {
        try {
          return await this.finishRelease(
            op,
            op.action === "abort" ? "aborted" : "failed",
          );
        } catch {
          /* A failed release remains pending and can be retried. */
        }
      }
      this.save(op);
      return op;
    }
  }
  private requireDev() {
    if (!devHooksEnabled(this.env)) throw new Error("dev_hooks_disabled");
  }
  async restoreTestImage(
    id: string,
    bookmark: string,
  ): Promise<RestoreSnapshot | null> {
    this.requireDev();
    if (![`dev:target:${id}`, `dev:recovery:${id}`].includes(bookmark))
      return null;
    const row = this.ctx.storage.sql
      .exec<{ payload: string }>(
        "SELECT payload FROM restore_test_images WHERE bookmark=?",
        bookmark,
      )
      .toArray()[0];
    return row ? JSON.parse(row.payload) : null;
  }
  /** Local E2E simulation. Real PITR is still exercised by the remote suite. */
  async devCheckpoint(
    scenario: "valid" | "absent" | "invalid-ref" = "valid",
  ): Promise<{ at: string }> {
    if (!devHooksEnabled(this.env)) throw new Error("dev_hooks_disabled");
    this.assertOpen();
    const snapshot = await this.repository().restoreTestSnapshot();
    this.assertOpen();
    if (scenario === "absent") {
      for (const name of Object.keys(snapshot)) snapshot[name] = [];
    } else if (scenario === "invalid-ref") {
      if (!snapshot.refs?.length)
        throw new Error("A ref is required for this checkpoint");
      snapshot.refs[0] = { ...snapshot.refs[0], oid: "f".repeat(40) };
    } else if (scenario !== "valid")
      throw new Error("Invalid checkpoint scenario");
    // Emulate a pre-migration PITR image containing legacy token hashes.
    if (scenario !== "absent")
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
