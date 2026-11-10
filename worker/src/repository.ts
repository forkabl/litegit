import { DurableObject } from "cloudflare:workers";
import {
  type CompactJob,
  type CompactMode,
  type CompactRow,
  FAILURE_BACKOFF_MS,
  MAX_MERGED_BYTES,
  PACK_THRESHOLD,
  selectPacks,
  sourceFingerprint,
} from "./compaction-policy";
import { devHooksEnabled } from "./dev";
import type {
  BucketSnapshot,
  DeleteCandidate,
  MutationStamp,
  RecoveryReceipt,
} from "./durability/types";
import {
  MAX_NEGOTIATION_IDS,
  MAX_REF_UPDATES,
  type ObjectLocation,
  type ObjectRow,
  OID,
  type PackMeta,
  type RefResult,
  type RefUpdate,
  type RepositoryRefs,
  type StoredObject,
  validRefName,
  ZERO_OID,
} from "./git/types";
import type { RepositoryHealth } from "./health/types";
import {
  MIRROR_DELAY,
  MIRROR_SCHEMA,
  type MirrorConfig,
  type MirrorResult,
  type MirrorRun,
  MirrorState,
} from "./mirror-state";
import { CURSOR_SCHEMA, ReadCursorState } from "./read-api/cursor-state";
import type { LegacyTokenRow } from "./repository-auth";
import {
  isRestoreInProgress,
  RestoreInProgress,
  type RestoreSnapshot,
} from "./restore-state";
import { toHex } from "./tokens";

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE repository (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), head TEXT NOT NULL);
   CREATE TABLE refs (name TEXT PRIMARY KEY, oid TEXT NOT NULL);
   CREATE TABLE packs (id TEXT PRIMARY KEY, key TEXT NOT NULL UNIQUE, idx_key TEXT NOT NULL UNIQUE,
     object_count INTEGER NOT NULL, size INTEGER NOT NULL, state TEXT NOT NULL);
   CREATE TABLE objects (oid TEXT PRIMARY KEY, pack_id TEXT NOT NULL REFERENCES packs(id),
     offset INTEGER NOT NULL, type TEXT NOT NULL, peeled_oid TEXT);
   CREATE INDEX objects_by_pack ON objects(pack_id);
   CREATE TABLE transactions (id TEXT PRIMARY KEY, request_hash TEXT NOT NULL, result TEXT NOT NULL, created_at INTEGER NOT NULL);`,
  // Entry end offsets and immediate tag targets. Existing rows take the next
  // stored offset in their pack, or the pack size minus its 20-byte trailer.
  `CREATE TABLE objects_v2 (oid TEXT PRIMARY KEY, pack_id TEXT NOT NULL REFERENCES packs(id),
     offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, type TEXT NOT NULL,
     tag_target TEXT, peeled_oid TEXT, CHECK (end_offset > offset));
   INSERT INTO objects_v2 (oid, pack_id, offset, end_offset, type, peeled_oid)
     SELECT objects.oid, objects.pack_id, objects.offset,
       COALESCE(LEAD(objects.offset) OVER (PARTITION BY objects.pack_id ORDER BY objects.offset), packs.size - 20),
       objects.type, objects.peeled_oid
     FROM objects JOIN packs ON packs.id = objects.pack_id;
   DROP TABLE objects;
   ALTER TABLE objects_v2 RENAME TO objects;
   CREATE INDEX objects_by_pack ON objects(pack_id, offset);`,
  // Repository tokens, stored as SHA-256 hashes; times are epoch milliseconds.
  `CREATE TABLE tokens (id TEXT PRIMARY KEY, hash TEXT NOT NULL,
     access TEXT NOT NULL CHECK (access IN ('read', 'write')),
     ref_prefixes TEXT, expires_at INTEGER, created_at INTEGER NOT NULL);`,
  // API commit idempotency: one row per actor (token ID or "admin") and key.
  `CREATE TABLE operations (actor TEXT NOT NULL, key TEXT NOT NULL,
     request_hash TEXT NOT NULL, result TEXT NOT NULL, created_at INTEGER NOT NULL,
     PRIMARY KEY (actor, key));`,
  `ALTER TABLE repository ADD COLUMN repo_id TEXT;
   ALTER TABLE repository ADD COLUMN ref_version INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE compaction_jobs (id TEXT PRIMARY KEY, state TEXT NOT NULL, payload TEXT NOT NULL);
   CREATE TABLE compaction_rows (oid TEXT PRIMARY KEY, offset INTEGER NOT NULL, end_offset INTEGER NOT NULL);
   CREATE TABLE clone_pack (singleton INTEGER PRIMARY KEY CHECK(singleton=1), pack_id TEXT NOT NULL, ref_version INTEGER NOT NULL);`,
  `CREATE TABLE compaction_failures (source_set TEXT PRIMARY KEY, job_id TEXT NOT NULL, retry_at INTEGER NOT NULL, error TEXT NOT NULL);
   UPDATE compaction_jobs SET payload=json_remove(json_set(payload,'$.tipCount',json_array_length(payload,'$.tips')),'$.tips') WHERE json_type(payload,'$.tips')='array';`,
  `CREATE TABLE durability_write_intents(id TEXT PRIMARY KEY,session TEXT NOT NULL,expires INTEGER NOT NULL);
    CREATE TABLE durability_recovery_rows(job TEXT NOT NULL,pack_id TEXT NOT NULL,oid TEXT NOT NULL,offset INTEGER NOT NULL,end_offset INTEGER NOT NULL,type TEXT NOT NULL,tag_target TEXT,PRIMARY KEY(job,pack_id,oid));`,
];

/** The 201 body of an API commit, stored for replays and operation lookups. */
export interface CommitResult {
  commit: string;
  tree: string;
  branch: string;
  parents: string[];
  operation_id: string;
}
export type CommitOutcome =
  | { status: "committed" | "replayed"; result: CommitResult }
  | { status: "key_reused" | "forbidden" }
  | { status: "conflict"; currentHead: string | null }
  | { status: "rejected"; message: string };
const DEV_FAULTS = new Set([
  "drop_response_after_commit",
  "compact_pause_before_swap",
  "compact_release",
  "restore_restart_failure",
  "restore_history_unavailable",
  "restore_schedule_failure",
  "api_pause_after_preflight",
  "api_release",
  "api_mark_before_body",
  "push_pause_before_commit",
  "gc_pause_before_delete",
  "gc_release",
  "gc_fail_after_delete",
  "recover_lost_install_reply",
  "recover_after_release",
  "push_release",
  "compact_null_dispatch",
  "compact_unique_limit",
  "compact_expire",
  "compact_clone_lookup",
  "compact_clone_get",
]);

export type RestorePreparation =
  | { ok: true; bookmark: string; recoveryBookmark: string; session: string }
  | { ok: false };
export type RebuildResult =
  | { ok: true; packs: number; objects: number; refs: number }
  | { ok: false; error: "conflict" | "verification_failed"; message: string };

function invalidRow(row: ObjectRow, packSize: number): boolean {
  return (
    !OID.test(row.oid) ||
    row.oid === ZERO_OID ||
    !Number.isSafeInteger(row.offset) ||
    !Number.isSafeInteger(row.endOffset) ||
    row.offset < 12 ||
    row.endOffset <= row.offset ||
    row.endOffset > packSize - 20 ||
    !["commit", "tree", "blob", "tag"].includes(row.type) ||
    (row.tagTarget !== undefined &&
      (!OID.test(row.tagTarget) ||
        row.tagTarget === ZERO_OID ||
        row.type !== "tag"))
  );
}
const MAX_TAG_DEPTH = 64;
const RESTORE_TEST_TABLES = [
  "repository",
  "packs",
  "objects",
  "refs",
  "operations",
  "tokens",
  "kv",
  "compaction_jobs",
  "compaction_rows",
  "clone_pack",
  "compaction_failures",
  "durability_write_intents",
  "durability_recovery_rows",
  "mirror_state",
] as const;

export class Repository extends DurableObject<Env> {
  private readonly session = crypto.randomUUID();
  private restoreFence: string | null = null;
  private generation = 0;
  private readonly barriers = new Set<string>();
  private auth() {
    return this.env.REPOSITORY_AUTH.getByName(this.ctx.id.toString());
  }
  private async refreshFence() {
    const state = await this.auth().state();
    if (state.operation || state.generation < this.generation)
      throw new RestoreInProgress();
    // Only the durable coordinator can authorize reopening. A stale reply
    // cannot roll back a generation installed by fenceForRestore.
    this.generation = state.generation;
    this.restoreFence = null;
  }
  private assertOpen(expectedGeneration?: number) {
    if (
      this.restoreFence !== null ||
      (expectedGeneration !== undefined &&
        expectedGeneration !== this.generation)
    )
      throw new RestoreInProgress();
  }
  private requireDev() {
    if (!devHooksEnabled(this.env)) throw new Error("dev_hooks_disabled");
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.transactionSync(() => {
        const sql = ctx.storage.sql;
        sql.exec(
          "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY)",
        );
        // Independent branches reserve explicit versions. Apply missing versions,
        // not MAX(version), so durability migration 7 can merge after mirror 8.
        const migrations = [
          ...MIGRATIONS.map((sql, i) => ({ version: i + 1, sql })),
          { version: 8, sql: MIRROR_SCHEMA },
          { version: 9, sql: CURSOR_SCHEMA },
        ];
        const applied = new Set(
          sql
            .exec<{ version: number }>("SELECT version FROM schema_migrations")
            .toArray()
            .map((row) => row.version),
        );
        if ([...applied].some((version) => version > 9))
          throw new Error("Unsupported repository schema version");
        for (const migration of migrations) {
          if (applied.has(migration.version)) continue;
          sql.exec(migration.sql);
          sql.exec(
            "INSERT INTO schema_migrations (version) VALUES (?)",
            migration.version,
          );
        }
      });
      ctx.storage.sql.exec(
        "DELETE FROM durability_write_intents WHERE session<>? OR expires<=?",
        this.session,
        Date.now(),
      );
      const auth = this.auth();
      await auth.importLegacy(
        ctx.id.toString(),
        ctx.storage.sql.exec<LegacyTokenRow>("SELECT * FROM tokens").toArray(),
      );
      const state = await auth.state();
      this.generation = state.generation;
      this.restoreFence = state.operation?.operation_id ?? null;
      const planRow = ctx.storage.sql
        .exec<{ value: string }>(
          "SELECT value FROM kv WHERE key='test:scheduled_restore'",
        )
        .toArray()[0];
      const plan = planRow
        ? (JSON.parse(planRow.value) as { id: string; bookmark: string })
        : null;
      if (plan && state.operation?.operation_id === plan.id) {
        this.requireDev();
        const snapshot = await auth.restoreTestImage(plan.id, plan.bookmark);
        if (!snapshot) throw new Error("Restore checkpoint missing");
        this.applyTestSnapshot(snapshot);
        ctx.storage.sql.exec(
          "DELETE FROM kv WHERE key='test:scheduled_restore'",
        );
      } else if (
        state.operation?.test &&
        state.operation.scheduled === undefined &&
        state.operation.phase === "restarting"
      ) {
        // Compatibility with a local checkpoint prepared by the previous POC.
        this.requireDev();
        const snapshot = await auth.testSnapshot(state.operation.at);
        if (!snapshot) throw new Error("Restore checkpoint missing");
        this.applyTestSnapshot(snapshot);
      }
      // This also removes token rows resurrected by an old PITR image. The auth
      // object's one-time import marker is outside that image.
      ctx.storage.sql.exec("DELETE FROM tokens");
      if (this.restoreFence) this.abandonCompactions();
      else await this.scheduleMirror();
      await this.scheduleReadCursors();
    });
  }

  async create(id?: string): Promise<boolean> {
    if (!id || !/^[a-z0-9-]{1,64}$/.test(id))
      throw new Error("Invalid repository ID");
    await this.refreshFence();
    return this.durableMutation(
      null,
      this.generation,
      () => {
        const created =
          this.ctx.storage.sql
            .exec(
              "INSERT OR IGNORE INTO repository(singleton,head,repo_id) VALUES(1,'refs/heads/main',?) RETURNING singleton",
              id,
            )
            .toArray().length === 1;
        return created;
      },
      (value) => value,
      false,
      undefined,
      id,
    );
  }

  private durability() {
    return this.env.REPOSITORY_DURABILITY.getByName(this.ctx.id.toString());
  }
  private stateVersion() {
    return (
      this.ctx.storage.sql
        .exec<{ ref_version: number }>(
          "SELECT ref_version FROM repository WHERE singleton=1",
        )
        .toArray()[0]?.ref_version ?? 0
    );
  }
  private repositoryName() {
    return (
      this.ctx.storage.sql
        .exec<{ repo_id: string | null }>(
          "SELECT repo_id FROM repository WHERE singleton=1",
        )
        .toArray()[0]?.repo_id ??
      this.livePacks()[0]?.key.split("/")[1] ??
      null
    );
  }
  /** Version reservation is outside PITR. The CAS prevents an older reserved
   * write from committing after a newer snapshot/state version. */
  private async durableMutation<T>(
    pack: string | null,
    generation: number,
    action: () => T,
    committed: (value: T) => boolean,
    refChange = false,
    restoreId?: string,
    repository?: string,
  ): Promise<T> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const previous = this.stateVersion();
      const intent = crypto.randomUUID();
      this.ctx.storage.sql.exec(
        "INSERT INTO durability_write_intents(id,session,expires) VALUES(?,?,?)",
        intent,
        this.session,
        Date.now() + 30000,
      );
      let stamp: MutationStamp | undefined;
      try {
        stamp = await this.durability().reserve(
          repository ?? this.repositoryName(),
          previous,
          generation,
          this.livePacks().map((p) => p.id),
          pack,
        );
        const result = this.ctx.storage.transactionSync(() => {
          if (restoreId) {
            if (
              this.restoreFence !== restoreId ||
              this.generation !== generation
            )
              throw new RestoreInProgress();
          } else this.assertOpen(generation);
          const valid = this.ctx.storage.sql
            .exec(
              "SELECT 1 FROM durability_write_intents WHERE id=? AND session=? AND expires>?",
              intent,
              this.session,
              Date.now(),
            )
            .toArray().length;
          if (!valid) throw new Error("Durability write reservation expired");
          if (this.stateVersion() !== previous) {
            this.ctx.storage.sql.exec(
              "DELETE FROM durability_write_intents WHERE id=?",
              intent,
            );
            return { retry: true as const };
          }
          const value = action();
          if (committed(value)) {
            this.ctx.storage.sql.exec(
              "UPDATE repository SET ref_version=? WHERE singleton=1",
              stamp?.version ?? 0,
            );
            this.ctx.storage.sql.exec(
              "UPDATE clone_pack SET ref_version=? WHERE ref_version=?",
              stamp?.version ?? 0,
              previous,
            );
            if (refChange) this.mirrorState().changed(this.stateVersion());
            this.bucketSnapshot();
          }
          this.ctx.storage.sql.exec(
            "DELETE FROM durability_write_intents WHERE id=?",
            intent,
          );
          return { retry: false as const, value };
        });
        if (result.retry) continue;
        if (
          !committed(result.value) &&
          stamp.fresh &&
          pack &&
          !this.ctx.storage.sql
            .exec("SELECT 1 FROM packs WHERE id=?", pack)
            .toArray().length
        )
          await this.durability().cancelled(stamp);
        // The reservation already armed an outside-PITR alarm. Observation is
        // retried there if the caller ends after this SQL commit.
        if (committed(result.value))
          await this.durability()
            .observe(
              this.stateVersion(),
              generation,
              this.livePacks().map((p) => p.id),
            )
            .catch(() => {});
        return result.value;
      } finally {
        this.ctx.storage.sql.exec(
          "DELETE FROM durability_write_intents WHERE id=?",
          intent,
        );
      }
    }
    throw new Error("Repository state changed repeatedly");
  }

  private readRefs(): RepositoryRefs | null {
    const head = this.ctx.storage.sql
      .exec<{ head: string }>("SELECT head FROM repository WHERE singleton = 1")
      .toArray()[0];
    if (!head) return null;
    const refs = this.ctx.storage.sql
      .exec<{ name: string; oid: string; peeled_oid: string | null }>(
        "SELECT refs.name, refs.oid, objects.peeled_oid FROM refs LEFT JOIN objects ON refs.oid = objects.oid ORDER BY refs.name COLLATE BINARY",
      )
      .toArray()
      .map((row) => ({
        name: row.name,
        oid: row.oid,
        ...(row.peeled_oid ? { peeledOid: row.peeled_oid } : {}),
      }));
    return { head: head.head, refs };
  }

  async initializeAuth(): Promise<boolean> {
    await this.refreshFence();
    return this.exists();
  }
  async requestGeneration(): Promise<number> {
    this.assertOpen();
    return this.generation;
  }
  private async scheduleReadCursors() {
    const cursors = new ReadCursorState(this.ctx.storage);
    cursors.prune();
    const at = cursors.nextExpiry();
    if (at !== null) await this.scheduleAlarmAt(at);
  }
  async putReadCursor(
    binding: string,
    resolved: string,
    bytes: Uint8Array,
    generation: number,
  ) {
    await this.refreshFence();
    this.assertOpen(generation);
    const result = new ReadCursorState(this.ctx.storage).put(
      binding,
      resolved,
      bytes,
    );
    await this.scheduleReadCursors();
    return result;
  }
  async getReadCursor(token: string) {
    this.assertOpen();
    return new ReadCursorState(this.ctx.storage).get(token);
  }
  async getRefs(): Promise<RepositoryRefs | null> {
    this.assertOpen();
    return this.readRefs();
  }

  async lookupObjects(oids: string[]): Promise<StoredObject[]> {
    this.assertOpen();
    if (oids.length > MAX_NEGOTIATION_IDS || oids.some((oid) => !OID.test(oid)))
      throw new Error("Invalid object lookup");
    const found: StoredObject[] = [];
    for (const oid of new Set(oids)) {
      const row = this.object(oid);
      if (row) found.push(row);
    }
    return found;
  }

  /** Bounds generator metadata to this repository, without loading its object table. */
  async packReadObjectCount(): Promise<number> {
    this.assertOpen();
    return this.ctx.storage.sql
      .exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM objects JOIN packs ON objects.pack_id = packs.id WHERE packs.state = 'live'",
      )
      .one().count;
  }

  /** One reply per requested OID, including nulls and duplicate positions. */
  async lookupObjectLocations(
    oids: string[],
  ): Promise<(ObjectLocation | null)[]> {
    return this.readObjectLocations(oids);
  }

  /** Bounded read-ahead for dependent walks. Both queries run synchronously
   * against the existing (pack_id, offset) index; no new persistent state. */
  async lookupObjectLocationsWithNeighbors(oids: string[]) {
    const locations = this.readObjectLocations(oids);
    const nearby: ObjectLocation[] = [];
    const point = locations.find((row) => row !== null);
    if (point && oids.length <= 16) {
      for (const [op, order] of [
        ["<", "DESC"],
        [">=", "ASC"],
      ] as const) {
        const rows = this.ctx.storage.sql.exec<{
          oid: string;
          offset: number;
          end_offset: number;
          type: StoredObject["type"];
        }>(
          `SELECT oid,offset,end_offset,type FROM objects
            WHERE pack_id=? AND offset ${op} ? ORDER BY offset ${order} LIMIT 128`,
          point.packId,
          point.offset,
        );
        for (const row of rows)
          nearby.push({
            oid: row.oid,
            packId: point.packId,
            offset: row.offset,
            endOffset: row.end_offset,
            type: row.type,
            packSize: point.packSize,
          });
      }
    }
    return { locations, nearby };
  }

  private readObjectLocations(oids: string[]): (ObjectLocation | null)[] {
    this.assertOpen();
    if (oids.length > 128 || oids.some((oid) => !OID.test(oid)))
      throw new Error("Invalid object lookup batch");
    const found = new Map<string, ObjectLocation>();
    const unique = [...new Set(oids)];
    // SQLite permits 100 bound parameters; leave room below that ceiling.
    for (let i = 0; i < unique.length; i += 90) {
      const batch = unique.slice(i, i + 90);
      const rows = this.ctx.storage.sql.exec<{
        oid: string;
        pack_id: string;
        offset: number;
        end_offset: number;
        type: StoredObject["type"];
        pack_size: number;
      }>(
        `SELECT objects.oid, objects.pack_id, objects.offset, objects.end_offset, objects.type, packs.size AS pack_size
          FROM objects JOIN packs ON objects.pack_id = packs.id
          WHERE packs.state = 'live' AND objects.oid IN (${batch.map(() => "?").join(",")})`,
        ...batch,
      );
      for (const row of rows)
        found.set(row.oid, {
          oid: row.oid,
          packId: row.pack_id,
          offset: row.offset,
          endOffset: row.end_offset,
          type: row.type,
          packSize: row.pack_size,
        });
    }
    return oids.map((oid) => found.get(oid) ?? null);
  }

  private object(oid: string): StoredObject | undefined {
    const row = this.ctx.storage.sql
      .exec<{
        oid: string;
        pack_id: string;
        offset: number;
        end_offset: number;
        type: StoredObject["type"];
        tag_target: string | null;
        peeled_oid: string | null;
      }>(
        "SELECT objects.* FROM objects JOIN packs ON objects.pack_id = packs.id WHERE oid = ? AND packs.state = 'live'",
        oid,
      )
      .toArray()[0];
    return row
      ? {
          oid: row.oid,
          packId: row.pack_id,
          offset: row.offset,
          endOffset: row.end_offset,
          type: row.type,
          ...(row.tag_target ? { tagTarget: row.tag_target } : {}),
          ...(row.peeled_oid ? { peeledOid: row.peeled_oid } : {}),
        }
      : undefined;
  }

  async commitPush(
    packMeta: PackMeta | null,
    objectRows: ObjectRow[],
    refUpdates: RefUpdate[],
    // Write tokens may be limited to ref prefixes; null means any ref.
    refPrefixes: readonly string[] | null,
    generation: number,
  ): Promise<RefResult[]> {
    await this.refreshFence();
    try {
      const result = await this.durableMutation(
        packMeta?.id ?? null,
        generation,
        () => {
          this.assertOpen(generation);
          return this.pushTransaction(
            packMeta,
            objectRows,
            refUpdates,
            refPrefixes,
          );
        },
        (rows) => rows.every((r) => r.ok),
        true,
      );
      if (result.every((row) => row.ok)) await this.scheduleAfterWrite();
      return result;
    } catch (error) {
      if (isRestoreInProgress(error)) throw error;
      return refUpdates.map(({ name }) => ({
        name,
        ok: false,
        message: "repository transaction failed",
      }));
    }
  }

  /** The atomic push body shared by receive-pack and API commits. Runs inside
   * the caller's transaction and writes nothing unless every update passes. */
  private pushTransaction(
    packMeta: PackMeta | null,
    objectRows: ObjectRow[],
    refUpdates: RefUpdate[],
    refPrefixes: readonly string[] | null,
  ): RefResult[] {
    this.assertOpen();
    const rejectAll = (message: string): RefResult[] =>
      refUpdates.map(({ name }) => ({ name, ok: false, message }));
    if (!refUpdates.length || refUpdates.length > MAX_REF_UPDATES)
      return rejectAll("invalid update count");
    const sql = this.ctx.storage.sql;
    if (
      !sql.exec("SELECT 1 FROM repository WHERE singleton = 1").toArray().length
    )
      return rejectAll("repository does not exist");
    const names = new Set<string>();
    for (const update of refUpdates) {
      if (
        !validRefName(update.name) ||
        !OID.test(update.oldOid) ||
        !OID.test(update.newOid) ||
        names.has(update.name)
      )
        return rejectAll("invalid ref update");
      names.add(update.name);
    }
    const newObjects = new Map(objectRows.map((row) => [row.oid, row]));
    if (!packMeta && objectRows.length)
      return rejectAll("missing pack metadata");
    if (packMeta) {
      if (
        !/^[a-z0-9-]{1,64}$/.test(packMeta.id) ||
        packMeta.state !== "live" ||
        !Number.isSafeInteger(packMeta.size) ||
        packMeta.size < 32 ||
        packMeta.objectCount !== objectRows.length ||
        newObjects.size !== objectRows.length ||
        !/^repos\/[a-z0-9-]{1,64}\/packs\/[a-z0-9-]{1,64}\.pack$/.test(
          packMeta.key,
        ) ||
        !packMeta.key.endsWith(`/${packMeta.id}.pack`) ||
        packMeta.idxKey !== packMeta.key.replace(/\.pack$/, ".idx")
      )
        return rejectAll("invalid pack metadata");
      for (const row of objectRows)
        if (invalidRow(row, packMeta.size))
          return rejectAll("invalid object metadata");
    }
    // Fully peel annotated tags through new rows and stored objects.
    const peeled = new Map<string, string>();
    const peel = (oid: string): string | undefined => {
      let current = oid;
      for (let depth = 0; depth < MAX_TAG_DEPTH; depth++) {
        const known = peeled.get(current);
        if (known) return known;
        const fresh = newObjects.get(current);
        if (fresh) {
          if (fresh.type !== "tag") return current;
          if (!fresh.tagTarget) return undefined;
          current = fresh.tagTarget;
          continue;
        }
        const stored = this.object(current);
        if (!stored) return undefined;
        if (stored.type !== "tag") return current;
        if (stored.peeledOid) return stored.peeledOid;
        if (!stored.tagTarget) return undefined;
        current = stored.tagTarget;
      }
      return undefined;
    };
    for (const row of objectRows) {
      if (row.type !== "tag") continue;
      const target = peel(row.oid);
      if (target) peeled.set(row.oid, target);
    }
    const errors = new Map<string, string>();
    const finalNames = new Set(
      sql
        .exec<{ name: string }>("SELECT name FROM refs")
        .toArray()
        .map((r) => r.name),
    );
    for (const update of refUpdates) {
      const current = sql
        .exec<{ oid: string }>(
          "SELECT oid FROM refs WHERE name = ?",
          update.name,
        )
        .toArray()[0]?.oid;
      if (update.newOid === ZERO_OID && !current)
        errors.set(update.name, "ref does not exist");
      else if ((current ?? ZERO_OID) !== update.oldOid)
        errors.set(update.name, "stale old oid");
      if (update.newOid === ZERO_OID) finalNames.delete(update.name);
      else {
        finalNames.add(update.name);
        const object =
          newObjects.get(update.newOid) ?? this.object(update.newOid);
        if (!object) errors.set(update.name, "missing ref target");
        else if (
          update.name.startsWith("refs/heads/") &&
          object.type !== "commit"
        )
          errors.set(update.name, "branch target is not a commit");
        else if (object.type === "tag") {
          const target = peel(update.newOid);
          const final = target
            ? (newObjects.get(target) ?? this.object(target))
            : undefined;
          if (!final || final.type === "tag")
            errors.set(update.name, "missing fully peeled tag target");
        }
      }
    }
    if (refPrefixes)
      for (const update of refUpdates)
        if (!refPrefixes.some((prefix) => update.name.startsWith(prefix)))
          errors.set(update.name, "permission denied");
    for (const name of finalNames) {
      const components = name.split("/");
      for (let i = 1; i < components.length; i++) {
        if (finalNames.has(components.slice(0, i).join("/")))
          return rejectAll("ref namespace conflict");
      }
    }
    if (errors.size)
      return refUpdates.map(({ name }) => ({
        name,
        ok: false,
        message: errors.get(name) ?? "atomic push rejected",
      }));
    if (packMeta) {
      sql.exec(
        "INSERT INTO packs (id, key, idx_key, object_count, size, state) VALUES (?, ?, ?, ?, ?, ?)",
        packMeta.id,
        packMeta.key,
        packMeta.idxKey,
        packMeta.objectCount,
        packMeta.size,
        packMeta.state,
      );
      for (const row of objectRows)
        sql.exec(
          "INSERT INTO objects (oid, pack_id, offset, end_offset, type, tag_target, peeled_oid) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(oid) DO UPDATE SET tag_target = COALESCE(objects.tag_target, excluded.tag_target), peeled_oid = COALESCE(objects.peeled_oid, excluded.peeled_oid)",
          row.oid,
          packMeta.id,
          row.offset,
          row.endOffset,
          row.type,
          row.tagTarget ?? null,
          peeled.get(row.oid) ?? null,
        );
    }
    for (const update of refUpdates) {
      if (update.newOid === ZERO_OID)
        sql.exec("DELETE FROM refs WHERE name = ?", update.name);
      else
        sql.exec(
          "INSERT INTO refs (name, oid) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET oid = excluded.oid",
          update.name,
          update.newOid,
        );
    }
    sql.exec(
      "UPDATE repository SET ref_version = ref_version + 1 WHERE singleton = 1",
    );
    sql.exec("DELETE FROM clone_pack");
    return refUpdates.map(({ name }) => ({ name, ok: true }));
  }

  /** The stored result of a committed API operation, for replays. */
  async getOperation(
    actor: string,
    key: string,
  ): Promise<{ requestHash: string; result: CommitResult } | null> {
    this.assertOpen();
    const row = this.ctx.storage.sql
      .exec<{ request_hash: string; result: string }>(
        "SELECT request_hash, result FROM operations WHERE actor = ? AND key = ?",
        actor,
        key,
      )
      .toArray()[0];
    return row
      ? { requestHash: row.request_hash, result: JSON.parse(row.result) }
      : null;
  }

  async commitPreflight(
    actor: string,
    key: string,
    ref: string,
    generation: number,
  ) {
    this.assertOpen(generation);
    const row = this.ctx.storage.sql
      .exec<{ request_hash: string; result: string }>(
        "SELECT request_hash,result FROM operations WHERE actor=? AND key=?",
        actor,
        key,
      )
      .toArray()[0];
    const currentHead =
      this.ctx.storage.sql
        .exec<{ oid: string }>("SELECT oid FROM refs WHERE name=?", ref)
        .toArray()[0]?.oid ?? null;
    return {
      operation: row
        ? {
            requestHash: row.request_hash,
            result: JSON.parse(row.result) as CommitResult,
          }
        : null,
      currentHead,
    };
  }

  /** Commits an API change set through the push transaction and records its
   * idempotency entry atomically with the ref update. */
  async commitApi(
    packMeta: PackMeta,
    objectRows: ObjectRow[],
    update: RefUpdate,
    refPrefixes: readonly string[] | null,
    operation: {
      actor: string;
      key: string;
      requestHash: string;
      result: CommitResult;
    },
    generation: number,
  ): Promise<CommitOutcome> {
    await this.refreshFence();
    try {
      const result = await this.durableMutation(
        packMeta.id,
        generation,
        (): CommitOutcome => {
          this.assertOpen(generation);
          const sql = this.ctx.storage.sql;
          const prior = sql
            .exec<{ request_hash: string; result: string }>(
              "SELECT request_hash, result FROM operations WHERE actor = ? AND key = ?",
              operation.actor,
              operation.key,
            )
            .toArray()[0];
          if (prior)
            return prior.request_hash === operation.requestHash
              ? { status: "replayed", result: JSON.parse(prior.result) }
              : { status: "key_reused" };
          const [result] = this.pushTransaction(
            packMeta,
            objectRows,
            [update],
            refPrefixes,
          );
          if (!result?.ok) {
            const current =
              sql
                .exec<{ oid: string }>(
                  "SELECT oid FROM refs WHERE name = ?",
                  update.name,
                )
                .toArray()[0]?.oid ?? null;
            if (result?.message === "permission denied")
              return { status: "forbidden" };
            if (
              result?.message === "stale old oid" ||
              result?.message === "ref does not exist"
            )
              return { status: "conflict", currentHead: current };
            return {
              status: "rejected",
              message: result?.message ?? "rejected",
            };
          }
          sql.exec(
            "INSERT INTO operations (actor, key, request_hash, result, created_at) VALUES (?, ?, ?, ?, ?)",
            operation.actor,
            operation.key,
            operation.requestHash,
            JSON.stringify(operation.result),
            Date.now(),
          );
          return { status: "committed", result: operation.result };
        },
        (value) => value.status === "committed",
        true,
      );
      if (result.status === "committed") await this.scheduleAfterWrite();
      return result;
    } catch (error) {
      if (isRestoreInProgress(error)) throw error;
      return { status: "rejected", message: "repository transaction failed" };
    }
  }

  /** The current commit of a ref, or null. */
  async refOid(name: string): Promise<string | null> {
    this.assertOpen();
    return (
      this.ctx.storage.sql
        .exec<{ oid: string }>("SELECT oid FROM refs WHERE name = ?", name)
        .toArray()[0]?.oid ?? null
    );
  }

  /** Peels a stored tag through stored objects only. */
  private peelStored(oid: string): string | undefined {
    let current = oid;
    for (let depth = 0; depth < MAX_TAG_DEPTH; depth++) {
      const stored = this.object(current);
      if (!stored) return undefined;
      if (stored.type !== "tag") return current;
      if (!stored.tagTarget) return undefined;
      current = stored.tagTarget;
    }
    return undefined;
  }

  private exists(): boolean {
    return (
      this.ctx.storage.sql
        .exec("SELECT 1 FROM repository WHERE singleton = 1")
        .toArray().length === 1
    );
  }

  private mirrorState() {
    return new MirrorState(this.ctx.storage.sql);
  }
  private refVersion() {
    return (
      this.ctx.storage.sql
        .exec<{ ref_version: number }>(
          "SELECT ref_version FROM repository WHERE singleton=1",
        )
        .toArray()[0]?.ref_version ?? 0
    );
  }
  private async scheduleAlarmAt(at: number) {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at)
      await this.ctx.storage.setAlarm(Math.max(Date.now() + 10, at));
  }
  private async scheduleMirror() {
    if (!this.exists()) return;
    const authority = await this.auth().mirrorAuthority();
    const state = this.mirrorState().sync(
      authority,
      this.generation,
      this.refVersion(),
    );
    if (authority.config) {
      const at = state.run?.until ?? state.next;
      if (at !== null) await this.scheduleAlarmAt(at);
    }
    // Disabled configurations still reap crash-left pack pins after the
    // bounded client lifetime. Never release a live invocation's pins.
    if (authority.lease) await this.scheduleAlarmAt(authority.lease.until);
  }
  async configureMirror(config: MirrorConfig | null, generation: number) {
    const name = this.repositoryName();
    if (name) await this.durability().enrollHealth(name);
    await this.refreshFence();
    this.assertOpen(generation);
    if (!this.exists()) return null;
    // Install a wakeup before the cross-object config write; a process loss
    // cannot leave a successfully stored configuration permanently idle.
    await this.scheduleAlarmAt(Date.now() + MIRROR_DELAY);
    const authority = await this.auth().configureMirror(config, generation);
    this.assertOpen(generation);
    this.mirrorState().sync(authority, this.generation, this.refVersion());
    await this.scheduleMirror();
    return this.mirrorState().status(authority.config);
  }
  async mirrorStatus() {
    const name = this.repositoryName();
    if (name) await this.durability().enrollHealth(name, true);
    await this.refreshFence();
    if (!this.exists()) return null;
    const authority = await this.auth().mirrorAuthority();
    this.mirrorState().sync(authority, this.generation, this.refVersion());
    await this.scheduleMirror();
    return this.mirrorState().status(authority.config);
  }
  private async mirrorAlarm() {
    try {
      await this.refreshFence();
    } catch (error) {
      if (isRestoreInProgress(error)) return;
      throw error;
    }
    if (!this.exists()) return;
    const authority = await this.auth().mirrorAuthority();
    if (authority.lease && authority.lease.until <= Date.now()) {
      await this.releaseMirrorPins(authority.lease.id);
      await this.auth().releaseMirrorLease(authority.lease.id);
    }
    const state = this.mirrorState().sync(
      authority,
      this.generation,
      this.refVersion(),
    );
    if (
      !authority.config ||
      (state.run && state.run.until > Date.now()) ||
      state.next === null ||
      state.next > Date.now()
    )
      return;
    if (state.run)
      this.mirrorState().finish(state.run.id, {
        ok: false,
        error: "mirror_timeout",
        refs: [],
      });
    const repoId = this.ctx.storage.sql
      .exec<{ repo_id: string }>(
        "SELECT repo_id FROM repository WHERE singleton=1",
      )
      .one().repo_id;
    try {
      const response = JSON.parse(
        await this.env.COMPACTION_WORKER.mirror(repoId),
      );
      if (response?.busy) {
        const latest = this.mirrorState().read();
        if (latest && !latest.run) {
          latest.next = Date.now() + MIRROR_DELAY;
          this.mirrorState().save(latest);
        }
      } else if (
        response?.idle !== true &&
        !(typeof response?.id === "string" && typeof response?.ok === "boolean")
      )
        throw new Error("Invalid mirror dispatch response");
    } catch (error) {
      if (isRestoreInProgress(error) || this.restoreFence) return;
      const latest = this.mirrorState().read();
      if (latest?.run)
        this.mirrorState().finish(latest.run.id, {
          ok: false,
          error: "mirror_dispatch_failed",
          refs: [],
        });
      else if (latest) {
        latest.error = "mirror_dispatch_failed";
        latest.next = Date.now() + 30_000;
        this.mirrorState().save(latest);
      }
    }
  }
  async claimMirror(): Promise<MirrorRun | null> {
    await this.refreshFence();
    const authority = await this.auth().mirrorAuthority();
    const generation = this.generation;
    const state = this.mirrorState().sync(
      authority,
      generation,
      this.refVersion(),
    );
    if (
      !authority.config ||
      (state.run && state.run.until > Date.now()) ||
      state.next === null ||
      state.next > Date.now()
    )
      return null;
    const id = crypto.randomUUID();
    const lease = await this.auth().claimMirror(
      id,
      authority.epoch,
      generation,
    );
    this.assertOpen(generation);
    if (!lease) {
      const latest = this.mirrorState().read();
      if (!latest || latest.run || latest.epoch !== authority.epoch)
        return null;
      latest.next = Math.max(
        Date.now() + MIRROR_DELAY,
        authority.lease?.until ?? 0,
      );
      this.mirrorState().save(latest);
      return null;
    }
    if (lease.previous) await this.releaseMirrorPins(lease.previous);
    if (!this.exists()) {
      await this.auth().releaseMirrorLease(id);
      return null;
    }
    // One sentinel row lets the client return mirror_limit without loading
    // an unbounded ref table into either isolate.
    const refs = this.ctx.storage.sql
      .exec<{ name: string; oid: string }>(
        "SELECT name,oid FROM refs ORDER BY name COLLATE BINARY LIMIT 4097",
      )
      .toArray();
    const run: MirrorRun = {
      id,
      epoch: authority.epoch,
      generation,
      version: this.refVersion(),
      until: lease.until,
      config: authority.config,
      refs,
    };
    // Re-read after awaits: concurrent pushes may have advanced desired.
    const latest = this.mirrorState().sync(
      authority,
      generation,
      this.refVersion(),
    );
    latest.run = {
      id,
      epoch: run.epoch,
      generation,
      version: run.version,
      until: run.until,
    };
    latest.desired = run.version;
    latest.pendingSince ??= latest.lastAttempt ?? Date.now();
    latest.lastAttempt = Date.now();
    latest.next = run.until;
    this.mirrorState().save(latest);
    await this.scheduleAlarmAt(run.until);
    return run;
  }
  async mirrorLeaseValid(id: string, generation: number) {
    await this.refreshFence();
    this.assertOpen(generation);
    return this.auth().checkMirrorLease(id, generation);
  }
  async mirrorObjectLocations(id: string, generation: number, oids: string[]) {
    if (!(await this.mirrorLeaseValid(id, generation)))
      throw new Error("mirror_stale");
    const rows = await this.lookupObjectLocations(oids);
    await this.pinDurabilityPacks(`mirror:${id}`, [
      ...new Set(rows.flatMap((row) => (row ? [row.packId] : []))),
    ]);
    if (!(await this.auth().checkMirrorLease(id, generation))) {
      await this.releaseMirrorPins(id);
      throw new Error("mirror_stale");
    }
    return rows;
  }
  private async releaseMirrorPins(id: string) {
    await this.releaseDurabilityPins(`mirror:${id}`);
  }
  async finishMirror(id: string, result: MirrorResult) {
    await this.releaseMirrorPins(id);
    await this.auth().releaseMirrorLease(id);
    // A stale pre-restore callback must never mark the restored refs delivered.
    const state = this.mirrorState().read();
    if (
      state?.run?.id === id &&
      state.run.generation === this.generation &&
      !this.restoreFence
    )
      this.mirrorState().finish(id, result);
    else if (state && !state.run && state.next !== null) {
      // Config changed during delivery. The old target may have accepted the
      // push, but the new configuration can reconcile as soon as I/O stopped.
      state.next = Date.now() + MIRROR_DELAY;
      this.mirrorState().save(state);
    }
    await this.scheduleMirror();
  }

  private async scheduleAfterWrite() {
    await this.scheduleMirror();
    try {
      await this.scheduleAutomatic();
    } catch {
      console.error(JSON.stringify({ event: "compaction-schedule-failed" }));
    }
  }

  private job(id?: string): CompactJob | null {
    this.ctx.storage.sql.exec(
      "UPDATE compaction_jobs SET state='abandoned',payload=json_set(payload,'$.state','abandoned','$.phase','lease-expired','$.fence','') WHERE state IN ('queued','running') AND json_extract(payload,'$.until') <= ?",
      Date.now(),
    );
    const row = id
      ? this.ctx.storage.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM compaction_jobs WHERE id = ?",
            id,
          )
          .toArray()[0]
      : this.ctx.storage.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM compaction_jobs ORDER BY rowid DESC LIMIT 1",
          )
          .toArray()[0];
    if (!row) return null;
    const job = JSON.parse(row.payload) as CompactJob & { tips?: string[] };
    if (job.tips) {
      job.tipCount = job.tips.length;
      delete job.tips;
    }
    job.sourceSet ??= sourceFingerprint(job.sources);
    job.generation ??= 0;
    return job;
  }
  private saveJob(job: CompactJob) {
    this.ctx.storage.sql.exec(
      "INSERT INTO compaction_jobs(id,state,payload) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,payload=excluded.payload",
      job.id,
      job.state,
      JSON.stringify(job),
    );
    this.ctx.storage.sql.exec(
      "DELETE FROM compaction_jobs WHERE state NOT IN ('queued','running') AND id NOT IN (SELECT id FROM compaction_jobs ORDER BY rowid DESC LIMIT 32) AND id NOT IN (SELECT job_id FROM compaction_failures)",
    );
  }
  private blockedCompactions() {
    return new Set(
      this.ctx.storage.sql
        .exec<{ source_set: string }>(
          "SELECT source_set FROM compaction_failures WHERE retry_at > ?",
          Date.now(),
        )
        .toArray()
        .map((row) => row.source_set),
    );
  }
  private recordCompactionFailure(
    job: CompactJob,
    message: string,
    backoffMs = FAILURE_BACKOFF_MS,
  ) {
    job.state = "failed";
    job.phase = "failed";
    job.error = message.slice(0, 200);
    job.retryAt = Date.now() + backoffMs;
    this.ctx.storage.sql.exec(
      "INSERT INTO compaction_failures(source_set,job_id,retry_at,error) VALUES(?,?,?,?) ON CONFLICT(source_set) DO UPDATE SET job_id=excluded.job_id,retry_at=excluded.retry_at,error=excluded.error",
      job.sourceSet,
      job.id,
      job.retryAt,
      job.error,
    );
    this.ctx.storage.sql.exec(
      "DELETE FROM compaction_failures WHERE source_set NOT IN (SELECT source_set FROM compaction_failures ORDER BY retry_at DESC LIMIT 128)",
    );
    this.saveJob(job);
  }

  async compactionStatus(id?: string) {
    this.assertOpen();
    const job = this.job(id);
    return {
      job,
      packs: await this.listPacks(),
      alarmAt: await this.ctx.storage.getAlarm(),
      jobs: this.ctx.storage.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM compaction_jobs")
        .one().n,
      cloneReady:
        this.ctx.storage.sql
          .exec(
            "SELECT 1 FROM clone_pack JOIN packs ON packs.id=clone_pack.pack_id JOIN repository ON repository.singleton=1 WHERE packs.state='live' AND clone_pack.ref_version=repository.ref_version AND (SELECT COUNT(*) FROM packs WHERE state='live')=1",
          )
          .toArray().length === 1,
      retired: this.ctx.storage.sql
        .exec<{ count: number }>(
          "SELECT COUNT(*) AS count FROM packs WHERE state='retired'",
        )
        .one().count,
    };
  }
  async requestCompaction(
    mode: CompactMode,
    automatic = false,
    generation = this.generation,
  ): Promise<CompactJob> {
    await this.refreshFence();
    this.assertOpen(generation);
    const job = this.ctx.storage.transactionSync(() => {
      this.assertOpen(generation);
      if (!this.exists()) throw new Error("Repository not found");
      const current = this.job();
      if (current && ["queued", "running"].includes(current.state))
        return current;
      const packs = this.livePacks();
      const blocked = this.blockedCompactions();
      const intended = selectPacks(packs, mode);
      const sources =
        mode === "geometric" ? selectPacks(packs, mode, blocked) : intended;
      const sourceSet = sourceFingerprint(sources.length ? sources : intended);
      if (blocked.has(sourceSet)) {
        const failure = this.ctx.storage.sql
          .exec<{ job_id: string }>(
            "SELECT job_id FROM compaction_failures WHERE source_set=?",
            sourceSet,
          )
          .one();
        const previous = this.job(failure.job_id);
        if (previous) return previous;
      }
      const row = this.ctx.storage.sql
        .exec<{ repo_id: string | null; ref_version: number }>(
          "SELECT repo_id,ref_version FROM repository WHERE singleton=1",
        )
        .one();
      const repoId = row.repo_id ?? packs[0]?.key.split("/")[1];
      if (!repoId) throw new Error("Repository identity unavailable");
      const tipCount = this.ctx.storage.sql
        .exec<{ n: number }>("SELECT COUNT(DISTINCT oid) AS n FROM refs")
        .one().n;
      const created: CompactJob = {
        id: crypto.randomUUID(),
        repoId,
        mode,
        state: sources.length ? "queued" : "noop",
        phase: sources.length ? "queued" : "complete",
        sources,
        sourceSet,
        tipCount,
        refVersion: row.ref_version,
        until: Date.now() + 20 * 60_000,
        attempt: 0,
        dispatches: 0,
        fence: "",
        createdAt: Date.now(),
        generation: this.generation,
      };
      this.saveJob(created);
      return created;
    });
    const at =
      job.state === "queued"
        ? Date.now() + (automatic ? 2000 : 50)
        : job.retryAt;
    if (at !== undefined) {
      const scheduled = await this.ctx.storage.getAlarm();
      if (scheduled === null || at < scheduled) await this.scheduleAlarmAt(at);
    }
    return job;
  }
  private async scheduleAutomatic(continuePolicy = false) {
    const packs = await this.listPacks();
    if (
      (packs.length > PACK_THRESHOLD || continuePolicy) &&
      selectPacks(packs, "geometric").length
    )
      await this.requestCompaction("geometric", true);
  }
  async alarm(): Promise<void> {
    await this.scheduleReadCursors();
    try {
      await this.mirrorAlarm();
      await this.compactionAlarm();
    } finally {
      // Compaction may have installed its lease/retry alarm while a new ref
      // commit scheduled a mirror. Always preserve the earlier deadline.
      if (!this.restoreFence) await this.scheduleMirror();
      await this.scheduleReadCursors();
    }
  }
  private async compactionAlarm(): Promise<void> {
    try {
      await this.refreshFence();
    } catch (error) {
      if (isRestoreInProgress(error)) return;
      throw error;
    }
    if (this.restoreFence) return;
    const job = this.job();
    if (!job) return;
    if (
      job.phase === "lease-expired" ||
      (job.state === "failed" && (job.retryAt ?? 0) <= Date.now())
    ) {
      await this.requestCompaction(job.mode, true);
      return;
    }
    if (job.state === "failed" && job.retryAt) {
      await this.scheduleAlarmAt(job.retryAt);
      return;
    }
    if (!["queued", "running"].includes(job.state)) return;
    if (job.state === "running") {
      await this.scheduleAlarmAt(job.until);
      return;
    }
    job.dispatches++;
    this.saveJob(job);
    try {
      const reply =
        devHooksEnabled(this.env) &&
        (await this.takeFault("compact_null_dispatch"))
          ? null
          : await this.env.COMPACTION_WORKER.compact(job.repoId, job.id);
      if (reply !== null && typeof reply !== "string")
        throw new Error("Compaction RPC must return data-only JSON");
      const result: CompactJob | { busy: true } | null =
        reply === null ? null : JSON.parse(reply);
      if (result && "busy" in result) {
        job.dispatches--;
        this.saveJob(job);
        await this.scheduleAlarmAt(Date.now() + 30_000);
        return;
      }
      if (!result || result.id !== job.id || result.repoId !== job.repoId)
        throw new Error("Compaction dispatch returned no matching job");
      if (result.state === "failed" && result.retryAt)
        await this.scheduleAlarmAt(result.retryAt);
    } catch (error) {
      if (isRestoreInProgress(error) || this.restoreFence) return;
      this.assertOpen(job.generation);
      console.error(
        JSON.stringify({ event: "compaction-dispatch-failed", job: job.id }),
      );
      const latest = this.job(job.id);
      if (latest && ["queued", "running"].includes(latest.state)) {
        if (latest.dispatches >= 3) {
          this.recordCompactionFailure(latest, "Worker dispatch retry limit");
          await this.scheduleAlarmAt(
            latest.retryAt ?? Date.now() + FAILURE_BACKOFF_MS,
          );
        } else await this.scheduleAlarmAt(Date.now() + 30_000);
      }
    }
  }
  async compactionTips(id: string, fence: string): Promise<string[] | null> {
    await this.refreshFence();
    this.assertOpen();
    const job = this.job(id);
    const version = this.ctx.storage.sql
      .exec<{ ref_version: number }>(
        "SELECT ref_version FROM repository WHERE singleton=1",
      )
      .one().ref_version;
    if (
      job?.state !== "running" ||
      job.fence !== fence ||
      job.generation !== this.generation ||
      version !== job.refVersion
    )
      return null;
    return this.ctx.storage.sql
      .exec<{ oid: string }>("SELECT DISTINCT oid FROM refs")
      .toArray()
      .map((r) => r.oid);
  }

  async claimCompaction(id: string, claim: string): Promise<CompactJob | null> {
    await this.refreshFence();
    this.assertOpen();
    const job = this.job(id);
    if (job && job.generation !== this.generation) return null;
    if (job?.state === "running" && job.fence === claim) return job;
    if (
      !job ||
      (job.state !== "queued" &&
        !(job.state === "running" && job.until <= Date.now()))
    )
      return null;
    job.state = "running";
    job.phase = "merging";
    job.fence = claim;
    job.generation = this.generation;
    job.attempt++;
    job.until = Date.now() + 20 * 60_000;
    this.saveJob(job);
    await this.scheduleAlarmAt(job.until);
    return job;
  }
  async compactionPhase(
    id: string,
    fence: string,
    phase: string,
  ): Promise<boolean> {
    await this.refreshFence();
    this.assertOpen();
    const job = this.job(id);
    if (job) this.assertOpen(job.generation);
    if (job?.state !== "running" || job.fence !== fence) return false;
    job.phase = phase;
    this.saveJob(job);
    return true;
  }
  async failCompaction(
    id: string,
    fence: string,
    message: string,
    temporaryStorageFailure = false,
  ): Promise<void> {
    await this.refreshFence();
    this.assertOpen();
    const job = this.job(id);
    if (job) this.assertOpen(job.generation);
    if (job?.state !== "running" || job.fence !== fence) return;
    this.recordCompactionFailure(
      job,
      message,
      temporaryStorageFailure ? 5 * 60_000 : FAILURE_BACKOFF_MS,
    );
    await this.scheduleAlarmAt(job.retryAt ?? Date.now() + FAILURE_BACKOFF_MS);
  }
  async commitCompaction(
    id: string,
    fence: string,
    meta: PackMeta,
    rows: CompactRow[],
    cloneSafe: boolean,
    metrics: Record<string, string | number | boolean | null>,
    generation: number,
  ): Promise<CompactJob | null> {
    await this.refreshFence();
    const swapStarted = performance.now();
    let changed = false;
    const result = await this.durableMutation(
      meta.id,
      generation,
      () => {
        this.assertOpen(generation);
        const sql = this.ctx.storage.sql;
        const job = this.job(id);
        if (job && job.generation !== this.generation)
          throw new RestoreInProgress();
        if (job?.state === "applied" && job.result?.packId === meta.id)
          return job;
        if (job?.state !== "running" || job.fence !== fence) return null;
        const live = sql
          .exec<{ id: string }>("SELECT id FROM packs WHERE state='live'")
          .toArray();
        const ids = new Set(live.map((p) => p.id));
        if (job.sources.some((p) => !ids.has(p.id))) {
          job.state = "abandoned";
          job.phase = "source-conflict";
          this.saveJob(job);
          return job;
        }
        if (
          !Number.isSafeInteger(meta.size) ||
          meta.size < 32 ||
          meta.size > MAX_MERGED_BYTES ||
          rows.length !== meta.objectCount ||
          meta.id === job.sources[0]?.id ||
          meta.key !== `repos/${job.repoId}/packs/${meta.id}.pack` ||
          meta.idxKey !== meta.key.replace(/\.pack$/, ".idx")
        )
          throw new Error("Invalid merged pack metadata");
        sql.exec("DELETE FROM compaction_rows");
        for (let i = 0; i < rows.length; i += 30) {
          const batch = rows.slice(i, i + 30);
          const bindings: (string | number)[] = [];
          for (const row of batch) {
            if (
              !OID.test(row.oid) ||
              !Number.isSafeInteger(row.offset) ||
              !Number.isSafeInteger(row.endOffset) ||
              row.offset < 12 ||
              row.endOffset <= row.offset ||
              row.endOffset > meta.size - 20
            )
              throw new Error("Invalid merged object row");
            bindings.push(row.oid, row.offset, row.endOffset);
          }
          sql.exec(
            `INSERT INTO compaction_rows(oid,offset,end_offset) VALUES ${batch.map(() => "(?,?,?)").join(",")}`,
            ...bindings,
          );
        }
        const sourceIds = job.sources.map((p) => p.id);
        const placeholders = sourceIds.map(() => "?").join(",");
        const missing = sql
          .exec<{ n: number }>(
            `SELECT COUNT(*) AS n FROM objects WHERE pack_id IN (${placeholders}) AND oid NOT IN (SELECT oid FROM compaction_rows)`,
            ...sourceIds,
          )
          .one().n;
        const unknown = sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM compaction_rows LEFT JOIN objects USING(oid) WHERE objects.oid IS NULL",
          )
          .one().n;
        if (missing || unknown)
          throw new Error("Merged object set differs from registered sources");
        sql.exec(
          "INSERT INTO packs(id,key,idx_key,object_count,size,state) VALUES(?,?,?,?,?,'live')",
          meta.id,
          meta.key,
          meta.idxKey,
          meta.objectCount,
          meta.size,
        );
        sql.exec(
          `UPDATE objects SET pack_id=?,offset=staged.offset,end_offset=staged.end_offset FROM compaction_rows AS staged WHERE staged.oid=objects.oid AND objects.pack_id IN (${placeholders})`,
          meta.id,
          ...sourceIds,
        );
        sql.exec(
          `UPDATE packs SET state='retired' WHERE id IN (${placeholders})`,
          ...sourceIds,
        );
        sql.exec("DELETE FROM compaction_rows");
        sql.exec("DELETE FROM clone_pack");
        const version = sql
          .exec<{ ref_version: number }>(
            "SELECT ref_version FROM repository WHERE singleton=1",
          )
          .one().ref_version;
        const objects = sql
          .exec<{ n: number }>("SELECT COUNT(*) AS n FROM objects")
          .one().n;
        if (
          cloneSafe &&
          version === job.refVersion &&
          live.length === job.sources.length &&
          objects === meta.objectCount
        )
          sql.exec(
            "INSERT INTO clone_pack(singleton,pack_id,ref_version) VALUES(1,?,?)",
            meta.id,
            version,
          );
        changed = true;
        job.state = "applied";
        job.phase = "complete";
        job.result = {
          ...metrics,
          swapMs: performance.now() - swapStarted,
          wallMs: Number(metrics.wallMs) + performance.now() - swapStarted,
          packId: meta.id,
          cloneReady:
            cloneSafe &&
            version === job.refVersion &&
            live.length === job.sources.length &&
            objects === meta.objectCount,
        };
        this.saveJob(job);
        return job;
      },
      (value) => changed && value?.state === "applied",
    );
    if (result?.state === "applied" && result.mode === "geometric")
      await this.scheduleAutomatic(true);
    return result;
  }
  async clonePack(
    wants: string[],
  ): Promise<{ key: string; size: number } | null> {
    this.assertOpen();
    const candidate = this.ctx.storage.sql
      .exec<{ key: string; size: number }>(
        "SELECT packs.key,packs.size FROM clone_pack JOIN packs ON packs.id=clone_pack.pack_id JOIN repository ON repository.singleton=1 WHERE packs.state='live' AND clone_pack.ref_version=repository.ref_version AND (SELECT COUNT(*) FROM packs WHERE state='live')=1",
      )
      .toArray()[0];
    if (!candidate) return null;
    const refs = await this.getRefs();
    const required = new Set(refs?.refs.map((r) => r.oid));
    const allowed = new Set(
      refs?.refs.flatMap((r) => (r.peeledOid ? [r.oid, r.peeledOid] : [r.oid])),
    );
    const wanted = new Set(wants);
    if (
      !required.size ||
      wants.some((oid) => !allowed.has(oid)) ||
      [...required].some((oid) => !wanted.has(oid))
    )
      return null;
    return candidate;
  }

  async listPacks(): Promise<
    {
      id: string;
      key: string;
      idxKey: string;
      objectCount: number;
      size: number;
    }[]
  > {
    this.assertOpen();
    return this.livePacks();
  }

  private livePacks() {
    return this.ctx.storage.sql
      .exec<{
        id: string;
        key: string;
        idx_key: string;
        object_count: number;
        size: number;
      }>(
        "SELECT id, key, idx_key, object_count, size FROM packs WHERE state = 'live' ORDER BY rowid",
      )
      .toArray()
      .map((row) => ({
        id: row.id,
        key: row.key,
        idxKey: row.idx_key,
        objectCount: row.object_count,
        size: row.size,
      }));
  }

  /** Replaces the object table with rows re-indexed from every live pack, in
   * registration order, then verifies it. Any failure leaves it unchanged. */
  async rebuildObjects(
    packs: { id: string; rows: ObjectRow[] }[],
    generation: number,
  ): Promise<RebuildResult> {
    await this.refreshFence();
    const failure = (
      error: "conflict" | "verification_failed",
      message: string,
    ): RebuildResult => ({ ok: false, error, message });
    try {
      return this.ctx.storage.transactionSync(() => {
        this.assertOpen(generation);
        const sql = this.ctx.storage.sql;
        const live = sql
          .exec<{ id: string; size: number; object_count: number }>(
            "SELECT id, size, object_count FROM packs WHERE state = 'live' ORDER BY rowid",
          )
          .toArray();
        if (
          live.length !== packs.length ||
          live.some((pack, i) => pack.id !== packs[i]?.id)
        )
          return failure("conflict", "The pack set changed during rebuild");
        sql.exec("DELETE FROM objects");
        for (const [i, pack] of packs.entries()) {
          const meta = live[i];
          if (!meta || pack.rows.length !== meta.object_count)
            throw new Error(`pack ${pack.id} object count differs`);
          for (const row of pack.rows) {
            if (invalidRow(row, meta.size))
              throw new Error(`pack ${pack.id} has invalid object metadata`);
            sql.exec(
              "INSERT INTO objects (oid, pack_id, offset, end_offset, type, tag_target) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(oid) DO NOTHING",
              row.oid,
              pack.id,
              row.offset,
              row.endOffset,
              row.type,
              row.tagTarget ?? null,
            );
          }
        }
        for (const { oid } of sql
          .exec<{ oid: string }>("SELECT oid FROM objects WHERE type = 'tag'")
          .toArray()) {
          const peeled = this.peelStored(oid);
          if (peeled)
            sql.exec(
              "UPDATE objects SET peeled_oid = ? WHERE oid = ?",
              peeled,
              oid,
            );
        }
        const refs = sql
          .exec<{ name: string; oid: string }>("SELECT name, oid FROM refs")
          .toArray();
        for (const ref of refs) {
          const object = this.object(ref.oid);
          if (!object) throw new Error(`ref ${ref.name} target is missing`);
          if (ref.name.startsWith("refs/heads/") && object.type !== "commit")
            throw new Error(`ref ${ref.name} target is not a commit`);
          if (object.type === "tag" && !this.peelStored(ref.oid))
            throw new Error(`ref ${ref.name} tag cannot be peeled`);
        }
        const objects = sql
          .exec<{ count: number }>("SELECT COUNT(*) AS count FROM objects")
          .one().count;
        return { ok: true, packs: packs.length, objects, refs: refs.length };
      });
    } catch (error) {
      if (isRestoreInProgress(error)) throw error;
      return failure("verification_failed", "Object table verification failed");
    }
  }

  async exportBucketSnapshot(): Promise<BucketSnapshot | null> {
    await this.refreshFence();
    this.assertOpen();
    this.ctx.storage.sql.exec(
      "DELETE FROM durability_write_intents WHERE expires<=? OR session<>?",
      Date.now(),
      this.session,
    );
    if (
      this.ctx.storage.sql
        .exec("SELECT 1 FROM durability_write_intents LIMIT 1")
        .toArray().length
    )
      throw new Error("Snapshot waits for metadata commit");
    return this.bucketSnapshot();
  }
  private bucketSnapshot(): BucketSnapshot | null {
    const refs = this.readRefs();
    const repository = this.repositoryName();
    if (!refs || !repository) return null;
    const packs = this.livePacks();
    if (packs.length > 1024 || refs.refs.length > 16000)
      throw new Error("Snapshot metadata limit exceeded");
    const snapshot: BucketSnapshot = {
      format: 1,
      repository,
      ref_version: this.stateVersion(),
      generation: this.generation,
      created_at: new Date().toISOString(),
      head: refs.head,
      refs: refs.refs,
      packs,
    };
    if (
      new TextEncoder().encode(JSON.stringify(snapshot)).byteLength >
      4 * 1024 * 1024
    )
      throw new Error("Snapshot byte budget exceeded");
    return snapshot;
  }
  async pinDurabilityPacks(owner: string, ids: string[]) {
    await this.refreshFence();
    this.assertOpen();
    await this.durability().pin(owner, ids);
  }
  async releaseDurabilityPins(owner: string) {
    await this.durability().unpin(owner);
  }
  async healthState(delayed = false): Promise<RepositoryHealth> {
    if (delayed) {
      this.requireDev();
      await scheduler.wait(4500);
    }
    const [auth, authority, durability] = await Promise.all([
      this.auth().state(),
      this.auth().mirrorAuthority(),
      this.durability().healthState(),
    ]);
    const m = this.mirrorState().read();
    const valid =
      m?.epoch === authority.epoch && m.generation === auth.generation;
    return {
      exists: this.exists(),
      restoring: !!auth.operation,
      version: this.stateVersion(),
      mirror: {
        enabled: !!authority.config,
        desired: valid ? m.desired : this.stateVersion(),
        mirrored: valid ? m.mirrored : null,
        pendingSince: valid ? (m.pendingSince ?? m.lastAttempt) : null,
        error: valid ? m.error : null,
        state: !authority.config
          ? "disabled"
          : !valid
            ? "pending"
            : this.mirrorState().status(authority.config).state,
      },
      compaction: this.ctx.storage.sql
        .exec<{
          state: string;
          created: number;
          until: number | null;
          error: number;
        }>(
          "SELECT state,json_extract(payload,'$.createdAt') AS created,json_extract(payload,'$.until') AS until,CASE WHEN json_extract(payload,'$.error') IS NULL THEN 0 ELSE 1 END AS error FROM compaction_jobs ORDER BY rowid DESC LIMIT 32",
        )
        .toArray(),
      durability,
    };
  }
  async durabilityStatus(id?: string) {
    const name = this.repositoryName();
    if (name) await this.durability().enrollHealth(name);
    return this.durability().status(id);
  }
  async durabilityJobs() {
    return this.durability().latestJobs();
  }
  async inspectDurabilityForTest(ids: string[]) {
    this.requireDev();
    await this.refreshFence();
    return this.durability().inspectForTest(ids);
  }
  async restartDurabilityForTest() {
    this.requireDev();
    await this.refreshFence();
    await this.durability().restartForTest();
  }
  async requestBucketRecovery(repository: string) {
    if (
      this.env.REPOSITORIES.idFromName(repository).toString() !==
      this.ctx.id.toString()
    )
      throw new Error("Recovery identity mismatch");
    const ledger = this.durability();
    if (!(await ledger.sequence()))
      await ledger.reserve(
        repository,
        this.stateVersion(),
        this.generation,
        this.livePacks().map((p) => p.id),
        null,
      );
    const job = await ledger.request("recover");
    if (job.kind !== "recover") throw new Error("Maintenance job busy");
    return job;
  }
  async requestDurability(kind: "gc" | "snapshot", now?: number) {
    await this.refreshFence();
    this.assertOpen();
    if (now !== undefined) this.requireDev();
    if (!(await this.durability().sequence()))
      await this.durability().reserve(
        this.repositoryName(),
        this.stateVersion(),
        this.generation,
        this.livePacks().map((p) => p.id),
        null,
      );
    const job = await this.durability().request(kind, now ?? Date.now());
    if (job.kind !== kind) throw new Error("Maintenance job busy");
    return job;
  }
  async authorizeGarbageBatch(
    job: string,
    owner: string,
    candidates: DeleteCandidate[],
    now: number,
    generation: number,
  ) {
    await this.refreshFence();
    this.assertOpen(generation);
    if (!this.exists()) throw new Error("GC requires repository metadata");
    const active = (await this.durability().status(job)).job;
    if (
      active?.owner !== owner ||
      active.state !== "running" ||
      active.kind !== "gc"
    )
      throw new Error("Stale GC job");
    if (!(await this.auth().acquireGarbageCollection(job, generation)))
      throw new Error("Maintenance gate busy");
    let ids: string[] = [];
    const resuming = (await this.durability().pendingDeletes(job)).length > 0;
    try {
      const version = this.stateVersion();
      const live = this.livePacks().map((p) => p.id);
      await this.durability().observe(version, generation, live, now);
      const legacy = candidates
        .filter(
          (c) =>
            this.ctx.storage.sql
              .exec("SELECT 1 FROM packs WHERE id=? AND state='retired'", c.id)
              .toArray().length,
        )
        .map((c) => c.id);
      // Pre-GC deployments had no retirement timestamp. First observation is
      // conservative; LastModified cannot stand in for unregistration time.
      await this.durability().retireLegacy(legacy, version, generation, now);
      ids = await this.durability().claimDeletes(job, owner, candidates, now);
      this.ctx.storage.transactionSync(() => {
        this.assertOpen(generation);
        if (this.stateVersion() !== version)
          throw new Error("GC registration changed");
        for (const id of ids)
          if (
            this.ctx.storage.sql
              .exec(
                "SELECT 1 FROM packs WHERE id=? AND state='live' UNION ALL SELECT 1 FROM clone_pack WHERE pack_id=?",
                id,
                id,
              )
              .toArray().length
          )
            throw new Error("GC candidate is live");
      });
      return ids;
    } catch (error) {
      if (!resuming) await this.durability().releaseDeletes(job, owner);
      throw error;
    }
  }
  async resumeGarbageBatch(job: string, owner: string) {
    await this.refreshFence();
    this.assertOpen();
    const state = (await this.durability().status(job)).job;
    if (
      state?.owner !== owner ||
      state.state !== "running" ||
      state.kind !== "gc"
    )
      throw new Error("Stale GC job");
    const ids = await this.durability().pendingDeletes(job);
    if (!ids.length) return [];
    if ((await this.auth().garbageOwner()) !== job)
      throw new Error("GC gate missing");
    for (const id of ids)
      if (
        this.ctx.storage.sql
          .exec(
            "SELECT 1 FROM packs WHERE id=? AND state='live' UNION ALL SELECT 1 FROM clone_pack WHERE pack_id=?",
            id,
            id,
          )
          .toArray().length
      )
        throw new Error("GC candidate is live");
    return ids;
  }
  async finishGarbageBatch(job: string, ids: string[]) {
    await this.durability().deleted(job, ids);
    for (const id of ids)
      this.ctx.storage.sql.exec(
        "DELETE FROM packs WHERE id=? AND state='retired' AND id NOT IN (SELECT pack_id FROM objects)",
        id,
      );
  }
  async releaseFinishedGarbageCollection() {
    const owner = await this.auth().garbageOwner();
    if (!owner) return;
    const job = (await this.durability().status(owner)).job;
    if (
      (!job || job.state === "complete") &&
      !(await this.durability().pendingDeletes(owner)).length
    )
      await this.auth().releaseGarbageCollection(owner);
  }
  async wipeForBucketRecovery() {
    this.requireDev();
    await this.refreshFence();
    this.assertOpen();
    this.ctx.storage.transactionSync(() => {
      for (const table of [...RESTORE_TEST_TABLES].reverse())
        this.ctx.storage.sql.exec(`DELETE FROM ${table}`);
    });
  }
  async beginBucketRecovery(job: string) {
    return this.auth().beginBucketRecovery(`bucket:${job}`);
  }
  async finishBucketRecovery(job: string, success: boolean) {
    return this.auth().finishBucketRecovery(`bucket:${job}`, success);
  }
  async forgetRetirementForTest(id: string) {
    this.requireDev();
    await this.refreshFence();
    this.assertOpen();
    if (
      !this.ctx.storage.sql
        .exec("SELECT 1 FROM packs WHERE id=? AND state='retired'", id)
        .toArray().length
    )
      throw new Error("Retired pack required");
    await this.durability().forgetRetirementForTest(id);
  }
  async reregisterDurabilityPack(id: string) {
    this.requireDev();
    await this.refreshFence();
    this.assertOpen();
    const row = this.ctx.storage.sql
      .exec("SELECT 1 FROM packs WHERE id=?", id)
      .toArray()[0];
    if (!row) throw new Error("Pack missing");
    await this.durableMutation(
      id,
      this.generation,
      () => {
        this.ctx.storage.sql.exec(
          "UPDATE packs SET state='live' WHERE id=?",
          id,
        );
        this.ctx.storage.sql.exec("DELETE FROM clone_pack");
        return true;
      },
      () => true,
    );
  }
  async stageBucketRecovery(
    id: string,
    pack: { id: string; size: number } | null,
    rows: ObjectRow[],
  ) {
    const state = await this.auth().state();
    if (
      state.operation?.operation_id !== id ||
      state.operation.action !== "recover" ||
      this.restoreFence !== id
    )
      throw new RestoreInProgress();
    if (rows.length > 500) throw new Error("Recovery batch too large");
    this.ctx.storage.transactionSync(() => {
      if (!pack) {
        this.ctx.storage.sql.exec("DELETE FROM durability_recovery_rows");
        return;
      }
      for (const row of rows) {
        if (invalidRow(row, pack.size))
          throw new Error("Invalid recovery object");
        this.ctx.storage.sql.exec(
          "INSERT OR IGNORE INTO durability_recovery_rows(job,pack_id,oid,offset,end_offset,type,tag_target) VALUES(?,?,?,?,?,?,?)",
          id,
          pack.id,
          row.oid,
          row.offset,
          row.endOffset,
          row.type,
          row.tagTarget ?? null,
        );
      }
    });
  }
  async bucketRecoveryReceipt(id: string): Promise<RecoveryReceipt | null> {
    const raw = this.ctx.storage.sql
      .exec<{ value: string }>(
        "SELECT value FROM kv WHERE key='durability:recovery'",
      )
      .toArray()[0]?.value;
    if (!raw) return null;
    const receipt = JSON.parse(raw) as RecoveryReceipt & { operation: string };
    if (receipt.operation !== id) return null;
    const { snapshotVersion, packs, objects } = receipt;
    return { snapshotVersion, packs, objects };
  }
  async installBucketRecovery(
    snapshot: BucketSnapshot,
    id: string,
    generation: number,
  ) {
    const state = await this.auth().state();
    if (
      state.operation?.operation_id !== id ||
      state.operation.action !== "recover"
    )
      throw new RestoreInProgress();
    await this.durability().available(snapshot.packs.map((p) => p.id));
    await this.durability().adoptVersion(snapshot.ref_version);
    await this.durableMutation(
      null,
      generation,
      () => {
        if (
          snapshot.repository !== this.repositoryName() &&
          this.repositoryName() !== null
        )
          throw new Error("Snapshot repository mismatch");
        for (const table of [
          "refs",
          "objects",
          "packs",
          "operations",
          "clone_pack",
          "compaction_rows",
          "compaction_jobs",
          "compaction_failures",
        ])
          this.ctx.storage.sql.exec(`DELETE FROM ${table}`);
        this.ctx.storage.sql.exec(
          "INSERT INTO repository(singleton,head,repo_id,ref_version) VALUES(1,?,?,?) ON CONFLICT(singleton) DO UPDATE SET head=excluded.head,repo_id=excluded.repo_id",
          snapshot.head,
          snapshot.repository,
          snapshot.ref_version,
        );
        for (const pack of snapshot.packs) {
          const count = this.ctx.storage.sql
            .exec<{ n: number }>(
              "SELECT COUNT(*) AS n FROM durability_recovery_rows WHERE job=? AND pack_id=?",
              id,
              pack.id,
            )
            .one().n;
          if (count !== pack.objectCount)
            throw new Error("Recovery object count mismatch");
          this.ctx.storage.sql.exec(
            "INSERT INTO packs(id,key,idx_key,object_count,size,state) VALUES(?,?,?,?,?,'live')",
            pack.id,
            pack.key,
            pack.idxKey,
            pack.objectCount,
            pack.size,
          );
          this.ctx.storage.sql.exec(
            "INSERT OR IGNORE INTO objects(oid,pack_id,offset,end_offset,type,tag_target) SELECT oid,pack_id,offset,end_offset,type,tag_target FROM durability_recovery_rows WHERE job=? AND pack_id=?",
            id,
            pack.id,
          );
        }
        for (const ref of snapshot.refs) {
          const target = this.object(ref.oid);
          if (
            !validRefName(ref.name) ||
            !OID.test(ref.oid) ||
            !target ||
            (ref.name.startsWith("refs/heads/") && target.type !== "commit")
          )
            throw new Error("Snapshot ref target missing");
          this.ctx.storage.sql.exec(
            "INSERT INTO refs(name,oid) VALUES(?,?)",
            ref.name,
            ref.oid,
          );
        }
        for (const row of this.ctx.storage.sql
          .exec<{ oid: string }>("SELECT oid FROM objects WHERE type='tag'")
          .toArray()) {
          const peeled = this.peelStored(row.oid);
          if (!peeled) throw new Error("Recovery tag target missing");
          this.ctx.storage.sql.exec(
            "UPDATE objects SET peeled_oid=? WHERE oid=?",
            peeled,
            row.oid,
          );
        }
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO kv(key,value) VALUES('durability:recovery',?)",
          JSON.stringify({
            operation: id,
            snapshotVersion: snapshot.ref_version,
            packs: snapshot.packs.length,
            objects: snapshot.packs.reduce((n, p) => n + p.objectCount, 0),
          }),
        );
        this.ctx.storage.sql.exec(
          "DELETE FROM durability_recovery_rows WHERE job=?",
          id,
        );
        return true;
      },
      () => true,
      false,
      id,
      snapshot.repository,
    );
    if (
      devHooksEnabled(this.env) &&
      (await this.takeFault("recover_lost_install_reply"))
    )
      throw new Error("Injected lost recovery install reply");
  }

  // Development-only hooks. The Worker exposes them only when ENVIRONMENT=dev.
  async wipeObjects(): Promise<number> {
    this.requireDev();
    this.assertOpen();
    return this.ctx.storage.sql.exec("DELETE FROM objects").rowsWritten;
  }

  /** Row count and a SHA-256 over every object row, for comparing tables. */
  async objectsDigest(): Promise<{ objects: number; digest: string }> {
    this.requireDev();
    this.assertOpen();
    const rows = this.ctx.storage.sql
      .exec<Record<string, string | number | null>>(
        "SELECT oid, pack_id, offset, end_offset, type, tag_target, peeled_oid FROM objects ORDER BY oid",
      )
      .toArray();
    const text = rows.map((row) => Object.values(row).join(" ")).join("\n");
    return {
      objects: rows.length,
      digest: toHex(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
      ),
    };
  }

  async setFault(name: string): Promise<boolean> {
    this.requireDev();
    this.assertOpen();
    if (!DEV_FAULTS.has(name)) return false;
    if (name === "compact_expire") {
      const job = this.job();
      if (job?.state !== "running") return false;
      job.until = Date.now() - 1;
      this.saveJob(job);
      await this.scheduleAlarmAt(Date.now() + 1);
      return true;
    }
    await this.put(`fault:${name}`, "1", this.generation);
    return true;
  }

  /** Consumes a one-shot fault. */
  async takeFault(name: string): Promise<boolean> {
    this.requireDev();
    if (name.startsWith("compact_")) this.assertOpen();
    return (
      this.ctx.storage.sql
        .exec("DELETE FROM kv WHERE key = ? RETURNING key", `fault:${name}`)
        .toArray().length === 1
    );
  }

  private abandonCompactions() {
    for (const row of this.ctx.storage.sql
      .exec<{ payload: string }>(
        "SELECT payload FROM compaction_jobs WHERE state IN ('queued','running')",
      )
      .toArray()) {
      const job = JSON.parse(row.payload) as CompactJob;
      job.state = "abandoned";
      job.phase = "restore";
      this.saveJob(job);
    }
  }
  async fenceForRestore(id: string, generation: number) {
    const state = await this.auth().state();
    if (state.operation?.operation_id !== id || state.generation !== generation)
      throw new Error("Invalid restore fence");
    this.restoreFence = id;
    this.generation = generation;
    this.abandonCompactions();
    await this.durability().beforeRestore(
      this.repositoryName(),
      this.stateVersion(),
      generation,
      this.livePacks().map((p) => p.id),
    );
    return this.restoreSession();
  }
  async restoreSession() {
    return {
      session: this.session,
      fence: this.restoreFence,
      generation: this.generation,
    };
  }
  /** Read-only preparation. A negative result proves no bookmark was armed. */
  async readRestoreBookmarks(
    id: string,
    at: number,
    test = false,
  ): Promise<RestorePreparation> {
    if (this.restoreFence !== id) throw new Error("Restore fence required");
    try {
      if (
        devHooksEnabled(this.env) &&
        (await this.takeFault("restore_history_unavailable"))
      )
        return { ok: false };
      if (test) {
        this.requireDev();
        return {
          ok: true,
          bookmark: `dev:${at}`,
          recoveryBookmark: `dev:recovery:${id}`,
          session: this.session,
        };
      }
      const bookmark = await this.ctx.storage.getBookmarkForTime(at);
      const recoveryBookmark = await this.ctx.storage.getCurrentBookmark();
      return { ok: true, bookmark, recoveryBookmark, session: this.session };
    } catch {
      return { ok: false };
    }
  }
  async currentRestoreBookmark(id: string) {
    if (this.restoreFence !== id) throw new Error("Restore fence required");
    return {
      bookmark: await this.ctx.storage.getCurrentBookmark(),
      exists: this.exists(),
    };
  }
  /** The coordinator records 'unknown' durably before invoking this RPC. */
  async scheduleRestore(
    id: string,
    generation: number,
    session: string,
    bookmark: string,
    test = false,
  ) {
    if (
      this.restoreFence !== id ||
      this.generation !== generation ||
      this.session !== session
    )
      throw new Error("Restore session changed");
    let undoBookmark: string;
    if (test) {
      this.requireDev();
      this.ctx.storage.sql.exec(
        "INSERT INTO kv(key,value) VALUES('test:scheduled_restore',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        JSON.stringify({ id, bookmark }),
      );
      undoBookmark = `dev:recovery:${id}`;
    } else
      undoBookmark =
        await this.ctx.storage.onNextSessionRestoreBookmark(bookmark);
    if (
      devHooksEnabled(this.env) &&
      (await this.takeFault("restore_schedule_failure"))
    )
      throw new Error("Injected lost scheduling response");
    return { undoBookmark, session: this.session };
  }
  async restartForRestore(id: string, session: string) {
    if (this.restoreFence !== id || this.session !== session)
      throw new Error("Restore session changed");
    if (
      devHooksEnabled(this.env) &&
      (await this.takeFault("restore_restart_failure"))
    )
      throw new Error("Injected restart failure");
    this.ctx.abort("restore");
  }
  async verifyRestore(
    id: string,
    before: string,
    generation: number,
    allowAbsent = false,
  ) {
    if (
      this.restoreFence !== id ||
      this.session === before ||
      this.generation !== generation
    )
      return { ok: false as const };
    await this.durability().available(this.livePacks().map((p) => p.id));
    const refs = this.readRefs();
    if (!refs)
      return allowAbsent
        ? { ok: true as const, session: this.session, refs: [], exists: false }
        : { ok: false as const };
    for (const ref of refs.refs) {
      const object = this.object(ref.oid);
      if (
        !object ||
        (ref.name.startsWith("refs/heads/") && object.type !== "commit") ||
        (object.type === "tag" && !this.peelStored(ref.oid))
      )
        return { ok: false as const };
    }
    return {
      ok: true as const,
      session: this.session,
      refs: refs.refs.map(({ name, oid }) => ({ name, oid })),
      exists: true,
    };
  }
  async clearRestoreFence(id: string, session: string, generation: number) {
    const state = await this.auth().state();
    if (
      state.operation?.operation_id !== id ||
      state.operation.phase !== "releasing" ||
      this.session !== session ||
      this.generation !== generation
    )
      throw new Error("Restore release not verified");
    await this.durableMutation(
      null,
      generation,
      () => true,
      () => true,
      false,
      id,
    );
    this.restoreFence = null;
    // Auth config and lease survive PITR; the new generation invalidates any
    // old delivery status, including a restore to before mirror setup.
    await this.scheduleMirror();
  }
  async markBodyStarted() {
    this.requireDev();
    this.barriers.add("body");
  }
  async securityState() {
    this.requireDev();
    this.assertOpen();
    return { ...(await this.restoreSession()), barriers: [...this.barriers] };
  }
  async pauseForTest(kind: "api" | "push" | "gc") {
    if (kind === "gc" && !devHooksEnabled(this.env)) return;
    this.requireDev();
    const flag =
      kind === "api"
        ? "api_pause_after_preflight"
        : kind === "gc"
          ? "gc_pause_before_delete"
          : "push_pause_before_commit";
    if (!(await this.takeFault(flag))) return;
    this.barriers.add(kind);
    const until = Date.now() + 30000;
    try {
      while (!this.restoreFence && !(await this.takeFault(`${kind}_release`))) {
        if (Date.now() > until) throw new Error("Test barrier timed out");
        await scheduler.wait(10);
      }
    } finally {
      this.barriers.delete(kind);
    }
  }
  async restoreTestSnapshot(restoreId?: string): Promise<RestoreSnapshot> {
    this.requireDev();
    if (restoreId !== undefined) {
      if (this.restoreFence !== restoreId)
        throw new Error("Restore fence required");
    } else this.assertOpen();
    const snapshot: RestoreSnapshot = {};
    let count = 0;
    for (const table of RESTORE_TEST_TABLES) {
      const rows = this.ctx.storage.sql
        .exec<Record<string, string | number | null>>(
          `SELECT * FROM ${table} LIMIT 1001`,
        )
        .toArray();
      count += rows.length;
      if (count > 1000) throw new Error("Test checkpoint too large");
      snapshot[table] = rows;
    }
    if (JSON.stringify(snapshot).length > 1024 * 1024)
      throw new Error("Test checkpoint too large");
    return snapshot;
  }
  private applyTestSnapshot(snapshot: RestoreSnapshot) {
    this.requireDev();
    this.ctx.storage.transactionSync(() => {
      // Derived binary cursors are not part of the JSON dev checkpoint. Real
      // PITR restores SQLite itself; a dev restore discards these cached reads.
      this.ctx.storage.sql.exec("DELETE FROM read_cursor_chunks");
      this.ctx.storage.sql.exec("DELETE FROM read_cursors");
      for (const table of [...RESTORE_TEST_TABLES].reverse())
        this.ctx.storage.sql.exec(`DELETE FROM ${table}`);
      for (const table of RESTORE_TEST_TABLES)
        for (const row of snapshot[table] ?? []) {
          const columns = Object.keys(row);
          if (columns.some((column) => !/^[a-z_]+$/.test(column)))
            throw new Error("Invalid test snapshot");
          this.ctx.storage.sql.exec(
            `INSERT INTO ${table}(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})`,
            ...Object.values(row),
          );
        }
    });
  }

  async put(key: string, value: string, generation: number): Promise<void> {
    await this.refreshFence();
    this.assertOpen(generation);
    this.ctx.storage.sql.exec(
      "INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }
  async get(key: string): Promise<string | null> {
    this.assertOpen();
    return (
      this.ctx.storage.sql
        .exec<{ value: string }>("SELECT value FROM kv WHERE key = ?", key)
        .toArray()[0]?.value ?? null
    );
  }
}
