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
  "compact_null_dispatch",
  "compact_unique_limit",
  "compact_expire",
  "compact_clone_lookup",
  "compact_clone_get",
]);

export type RestorePreparation =
  | { ok: true; bookmark: string; undoBookmark: string }
  | { ok: false; message: string };
export type RebuildResult =
  | { ok: true; packs: number; objects: number; refs: number }
  | { ok: false; error: "conflict" | "verification_failed"; message: string };

// A type alias, not an interface, so it satisfies the SQL row constraint.
type TokenRow = {
  id: string;
  hash: string;
  access: TokenAccess;
  ref_prefixes: string | null;
  expires_at: number | null;
  created_at: number;
};
function describeToken(row: TokenRow): TokenDescription {
  return {
    id: row.id,
    access: row.access,
    ref_prefixes: row.ref_prefixes ? JSON.parse(row.ref_prefixes) : null,
    expires_at:
      row.expires_at === null ? null : new Date(row.expires_at).toISOString(),
    created_at: new Date(row.created_at).toISOString(),
  };
}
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

export class Repository extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.transactionSync(() => {
        const sql = ctx.storage.sql;
        sql.exec(
          "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY)",
        );
        const version = sql
          .exec<{ version: number }>(
            "SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations",
          )
          .one().version;
        if (version > MIGRATIONS.length)
          throw new Error("Unsupported repository schema version");
        for (let i = version; i < MIGRATIONS.length; i++) {
          const migration = MIGRATIONS[i];
          if (!migration) throw new Error("Missing migration");
          sql.exec(migration);
          sql.exec("INSERT INTO schema_migrations (version) VALUES (?)", i + 1);
        }
      });
    });
  }

  async create(id?: string): Promise<boolean> {
    if (id && !/^[a-z0-9-]{1,64}$/.test(id))
      throw new Error("Invalid repository ID");
    const created = this.ctx.storage.transactionSync(
      () =>
        this.ctx.storage.sql
          .exec(
            "INSERT OR IGNORE INTO repository (singleton, head) VALUES (1, 'refs/heads/main') RETURNING singleton",
          )
          .toArray().length === 1,
    );
    if (id)
      this.ctx.storage.sql.exec(
        "UPDATE repository SET repo_id = COALESCE(repo_id, ?) WHERE singleton = 1",
        id,
      );
    return created;
  }

  async getRefs(): Promise<RepositoryRefs | null> {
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

  async lookupObjects(oids: string[]): Promise<StoredObject[]> {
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
    refPrefixes: readonly string[] | null = null,
  ): Promise<RefResult[]> {
    try {
      const result = this.ctx.storage.transactionSync(() =>
        this.pushTransaction(packMeta, objectRows, refUpdates, refPrefixes),
      );
      if (result.every((row) => row.ok)) await this.scheduleAfterWrite();
      return result;
    } catch {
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
  ): Promise<CommitOutcome> {
    try {
      const result = this.ctx.storage.transactionSync((): CommitOutcome => {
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
          return { status: "rejected", message: result?.message ?? "rejected" };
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
      });
      if (result.status === "committed") await this.scheduleAfterWrite();
      return result;
    } catch {
      return { status: "rejected", message: "repository transaction failed" };
    }
  }

  /** The current commit of a ref, or null. */
  async refOid(name: string): Promise<string | null> {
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

  private async scheduleAfterWrite() {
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
  private recordCompactionFailure(job: CompactJob, message: string) {
    job.state = "failed";
    job.phase = "failed";
    job.error = message.slice(0, 200);
    job.retryAt = Date.now() + FAILURE_BACKOFF_MS;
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
  ): Promise<CompactJob> {
    const job = this.ctx.storage.transactionSync(() => {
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
      if (scheduled === null || at < scheduled)
        await this.ctx.storage.setAlarm(at);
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
      await this.ctx.storage.setAlarm(job.retryAt);
      return;
    }
    if (!["queued", "running"].includes(job.state)) return;
    if (job.state === "running") {
      await this.ctx.storage.setAlarm(job.until);
      return;
    }
    job.dispatches++;
    this.saveJob(job);
    try {
      const result = (await this.takeFault("compact_null_dispatch"))
        ? null
        : await this.env.COMPACTION_WORKER.compact(job.repoId, job.id);
      if (result && "busy" in result) {
        job.dispatches--;
        this.saveJob(job);
        await this.ctx.storage.setAlarm(Date.now() + 30_000);
        return;
      }
      if (!result || result.id !== job.id || result.repoId !== job.repoId)
        throw new Error("Compaction dispatch returned no matching job");
      if (result.state === "failed" && result.retryAt)
        await this.ctx.storage.setAlarm(result.retryAt);
    } catch {
      console.error(
        JSON.stringify({ event: "compaction-dispatch-failed", job: job.id }),
      );
      const latest = this.job(job.id);
      if (latest && ["queued", "running"].includes(latest.state)) {
        if (latest.dispatches >= 3) {
          this.recordCompactionFailure(latest, "Worker dispatch retry limit");
          await this.ctx.storage.setAlarm(
            latest.retryAt ?? Date.now() + FAILURE_BACKOFF_MS,
          );
        } else await this.ctx.storage.setAlarm(Date.now() + 30_000);
      }
    }
  }
  async compactionTips(id: string, fence: string): Promise<string[] | null> {
    const job = this.job(id);
    const version = this.ctx.storage.sql
      .exec<{ ref_version: number }>(
        "SELECT ref_version FROM repository WHERE singleton=1",
      )
      .one().ref_version;
    if (
      job?.state !== "running" ||
      job.fence !== fence ||
      version !== job.refVersion
    )
      return null;
    return this.ctx.storage.sql
      .exec<{ oid: string }>("SELECT DISTINCT oid FROM refs")
      .toArray()
      .map((r) => r.oid);
  }

  async claimCompaction(id: string, claim: string): Promise<CompactJob | null> {
    const job = this.job(id);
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
    job.attempt++;
    job.until = Date.now() + 20 * 60_000;
    this.saveJob(job);
    await this.ctx.storage.setAlarm(job.until);
    return job;
  }
  async compactionPhase(
    id: string,
    fence: string,
    phase: string,
  ): Promise<boolean> {
    const job = this.job(id);
    if (job?.state !== "running" || job.fence !== fence) return false;
    job.phase = phase;
    this.saveJob(job);
    return true;
  }
  async failCompaction(
    id: string,
    fence: string,
    message: string,
  ): Promise<void> {
    const job = this.job(id);
    if (job?.state !== "running" || job.fence !== fence) return;
    this.recordCompactionFailure(job, message);
    await this.ctx.storage.setAlarm(
      job.retryAt ?? Date.now() + FAILURE_BACKOFF_MS,
    );
  }
  async commitCompaction(
    id: string,
    fence: string,
    meta: PackMeta,
    rows: CompactRow[],
    cloneSafe: boolean,
    metrics: Record<string, string | number | boolean | null>,
  ): Promise<CompactJob | null> {
    const swapStarted = performance.now();
    const result = this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const job = this.job(id);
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
    });
    if (result?.state === "applied" && result.mode === "geometric")
      await this.scheduleAutomatic(true);
    return result;
  }
  async clonePack(
    wants: string[],
  ): Promise<{ key: string; size: number } | null> {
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

  // Tokens. Management is admin-only in the Worker.
  async createToken(
    access: TokenAccess,
    refPrefixes: string[] | null,
    expiresAt: number | null,
  ): Promise<(TokenDescription & { token: string }) | null> {
    if (!this.exists()) return null;
    const { id, token } = newToken();
    const row: TokenRow = {
      id,
      hash: toHex(await tokenDigest(token)),
      access,
      ref_prefixes: refPrefixes ? JSON.stringify(refPrefixes) : null,
      expires_at: expiresAt,
      created_at: Date.now(),
    };
    this.ctx.storage.sql.exec(
      "INSERT INTO tokens (id, hash, access, ref_prefixes, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      row.id,
      row.hash,
      row.access,
      row.ref_prefixes,
      row.expires_at,
      row.created_at,
    );
    return { ...describeToken(row), token };
  }

  async listTokens(): Promise<TokenDescription[] | null> {
    if (!this.exists()) return null;
    return this.ctx.storage.sql
      .exec<TokenRow>("SELECT * FROM tokens ORDER BY created_at, id")
      .toArray()
      .map(describeToken);
  }

  async revokeToken(id: string): Promise<boolean> {
    return (
      this.ctx.storage.sql
        .exec("DELETE FROM tokens WHERE id = ? RETURNING id", id)
        .toArray().length === 1
    );
  }

  /** Returns the grant for a valid, unexpired token of this repository. */
  async verifyToken(token: string): Promise<TokenGrant | null> {
    const id = TOKEN_PATTERN.exec(token)?.[1];
    const supplied = await tokenDigest(token);
    const row = id
      ? this.ctx.storage.sql
          .exec<TokenRow>("SELECT * FROM tokens WHERE id = ?", id)
          .toArray()[0]
      : undefined;
    // Compare a digest even for unknown IDs so both paths do the same work.
    const expected = row ? fromHex(row.hash) : new Uint8Array(32);
    const matches = crypto.subtle.timingSafeEqual(supplied, expected);
    if (!row || !matches || !this.exists()) return null;
    if (row.expires_at !== null && row.expires_at <= Date.now()) return null;
    return {
      id: row.id,
      access: row.access,
      refPrefixes: row.ref_prefixes ? JSON.parse(row.ref_prefixes) : null,
    };
  }

  async tokenIds(): Promise<string[]> {
    return this.ctx.storage.sql
      .exec<{ id: string }>("SELECT id FROM tokens")
      .toArray()
      .map((row) => row.id);
  }

  /** After a restore, removes tokens that did not exist just before it, so
   * tokens revoked after the restore point are not revived. */
  async reconcileTokens(liveIds: string[]): Promise<number> {
    const live = new Set(liveIds);
    let removed = 0;
    for (const id of await this.tokenIds())
      if (!live.has(id)) {
        this.ctx.storage.sql.exec("DELETE FROM tokens WHERE id = ?", id);
        removed++;
      }
    return removed;
  }

  // Point-in-time recovery: https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api
  async prepareRestore(at: number): Promise<RestorePreparation> {
    try {
      const bookmark = await this.ctx.storage.getBookmarkForTime(at);
      const undoBookmark =
        await this.ctx.storage.onNextSessionRestoreBookmark(bookmark);
      return { ok: true, bookmark, undoBookmark };
    } catch (error) {
      return {
        ok: false,
        message: (error instanceof Error ? error.message : String(error)).slice(
          0,
          200,
        ),
      };
    }
  }

  /** Restarts the object so a prepared restore takes effect. Callers see
   * this call fail, then use a new stub. */
  async restart(): Promise<void> {
    this.ctx.abort("restore");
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
  ): Promise<RebuildResult> {
    const failure = (
      error: "conflict" | "verification_failed",
      message: string,
    ): RebuildResult => ({ ok: false, error, message });
    try {
      return this.ctx.storage.transactionSync(() => {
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
      return failure(
        "verification_failed",
        (error instanceof Error ? error.message : String(error)).slice(0, 200),
      );
    }
  }

  // Development-only hooks. The Worker exposes them only when ENVIRONMENT=dev.
  async wipeObjects(): Promise<number> {
    return this.ctx.storage.sql.exec("DELETE FROM objects").rowsWritten;
  }

  /** Row count and a SHA-256 over every object row, for comparing tables. */
  async objectsDigest(): Promise<{ objects: number; digest: string }> {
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
    if (!DEV_FAULTS.has(name)) return false;
    if (name === "compact_expire") {
      const job = this.job();
      if (job?.state !== "running") return false;
      job.until = Date.now() - 1;
      this.saveJob(job);
      await this.ctx.storage.setAlarm(Date.now() + 1);
      return true;
    }
    await this.put(`fault:${name}`, "1");
    return true;
  }

  /** Consumes a one-shot fault. */
  async takeFault(name: string): Promise<boolean> {
    return (
      this.ctx.storage.sql
        .exec("DELETE FROM kv WHERE key = ? RETURNING key", `fault:${name}`)
        .toArray().length === 1
    );
  }

  async put(key: string, value: string): Promise<void> {
    this.ctx.storage.sql.exec(
      "INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }
  async get(key: string): Promise<string | null> {
    return (
      this.ctx.storage.sql
        .exec<{ value: string }>("SELECT value FROM kv WHERE key = ?", key)
        .toArray()[0]?.value ?? null
    );
  }
}
