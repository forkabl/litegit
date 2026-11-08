import { DurableObject } from "cloudflare:workers";
import { devHooksEnabled } from "../dev";
import {
  HEALTH_FAULTS,
  HEALTH_REGISTRY,
  type HealthFault,
} from "../health/types";
import { RestoreInProgress } from "../restore-state";
import {
  type BucketSnapshot,
  DAY,
  type DeleteCandidate,
  type DurabilityJob,
  type MutationStamp,
  packId,
  RETENTION,
  SNAPSHOT_DELAY,
} from "./types";

/** Outside Repository PITR: losing metadata cannot rewind retirement clocks. */
export class RepositoryDurability extends DurableObject<Env> {
  private readonly session = crypto.randomUUID();
  async inspectForTest(ids: string[]) {
    if (!devHooksEnabled(this.env)) throw new Error("dev_hooks_disabled");
    if (ids.length > 128 || ids.some((id) => !packId(id)))
      throw new Error("Invalid pack IDs");
    return {
      session: this.session,
      sequence: this.identity()?.sequence ?? 0,
      packs: ids.flatMap((id) =>
        this.ctx.storage.sql
          .exec<{
            id: string;
            state: string;
            unreferenced: number | null;
            version: number;
          }>(
            "SELECT id,state,unreferenced,version FROM durability_packs WHERE id=?",
            id,
          )
          .toArray(),
      ),
    };
  }
  async restartForTest() {
    if (!devHooksEnabled(this.env)) throw new Error("dev_hooks_disabled");
    this.ctx.abort("Test durability restart");
  }
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS durability_identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1), repository TEXT NOT NULL, sequence INTEGER NOT NULL DEFAULT 0, generation INTEGER NOT NULL DEFAULT 0, latest INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0, snapshot_due INTEGER NOT NULL DEFAULT 0, gc_due INTEGER NOT NULL DEFAULT 0, cursor TEXT NOT NULL DEFAULT '',gc_floor INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS durability_packs(id TEXT PRIMARY KEY, version INTEGER NOT NULL, state TEXT NOT NULL, unreferenced INTEGER, owner TEXT, registered INTEGER NOT NULL DEFAULT 0,created INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS durability_pins(owner TEXT NOT NULL,pack TEXT NOT NULL,PRIMARY KEY(owner,pack));
      CREATE INDEX IF NOT EXISTS durability_pins_pack ON durability_pins(pack);
      CREATE TABLE IF NOT EXISTS durability_snapshots(version INTEGER PRIMARY KEY,created INTEGER NOT NULL,state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS durability_jobs(id TEXT PRIMARY KEY,kind TEXT NOT NULL,state TEXT NOT NULL,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS health_registry(id TEXT PRIMARY KEY,created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS health_enrollment(singleton INTEGER PRIMARY KEY CHECK(singleton=1));
      CREATE TABLE IF NOT EXISTS health_fault(singleton INTEGER PRIMARY KEY CHECK(singleton=1),repository TEXT NOT NULL,scenario TEXT NOT NULL,until INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS durability_deletes(job TEXT NOT NULL,pack TEXT NOT NULL,PRIMARY KEY(job,pack));`);
  }
  async registerHealthRepo(id: string) {
    if (!/^[a-z0-9-]{1,64}$/.test(id))
      throw new Error("Invalid health repository");
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO health_registry VALUES(?,?)",
      id,
      Date.now(),
    );
  }
  async enrollHealth(id: string, force = false) {
    if (
      !force &&
      this.ctx.storage.sql.exec("SELECT 1 FROM health_enrollment").toArray()
        .length
    )
      return;
    await this.env.REPOSITORY_DURABILITY.getByName(
      HEALTH_REGISTRY,
    ).registerHealthRepo(id);
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO health_enrollment VALUES(1)",
    );
  }
  async healthList(limit: number, repository?: string) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
      throw new Error("Invalid health limit");
    return {
      total: this.ctx.storage.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM health_registry")
        .one().n,
      repositories: repository
        ? this.ctx.storage.sql
            .exec<{ id: string; created: number }>(
              "SELECT id,created FROM health_registry WHERE id=?",
              repository,
            )
            .toArray()
        : this.ctx.storage.sql
            .exec<{ id: string; created: number }>(
              "SELECT id,created FROM health_registry ORDER BY id LIMIT ?",
              limit,
            )
            .toArray(),
    };
  }
  async setHealthFault(repository: string, scenario: HealthFault) {
    if (
      !devHooksEnabled(this.env) ||
      !HEALTH_FAULTS.includes(scenario) ||
      !/^[a-z0-9-]{1,64}$/.test(repository)
    )
      throw new Error("Invalid health fixture");
    if (scenario === "clear")
      this.ctx.storage.sql.exec("DELETE FROM health_fault");
    else
      this.ctx.storage.sql.exec(
        "INSERT INTO health_fault VALUES(1,?,?,?) ON CONFLICT(singleton) DO UPDATE SET repository=excluded.repository,scenario=excluded.scenario,until=excluded.until",
        repository,
        scenario,
        Date.now() + 120000,
      );
  }
  async healthFault() {
    if (!devHooksEnabled(this.env)) return null;
    return (
      this.ctx.storage.sql
        .exec<{ repository: string; scenario: HealthFault }>(
          "SELECT repository,scenario FROM health_fault WHERE until>?",
          Date.now(),
        )
        .toArray()[0] ?? null
    );
  }
  async healthState() {
    const s = this.identity();
    const snapshot = this.ctx.storage.sql
      .exec<{ created: number }>(
        "SELECT created FROM durability_snapshots WHERE version=? AND state='ready'",
        s?.latest ?? 0,
      )
      .toArray()[0];
    return {
      latest: s?.latest ?? 0,
      created: snapshot?.created ?? null,
      pendingSince: s?.dirty
        ? Math.max(0, s.snapshot_due - SNAPSHOT_DELAY)
        : null,
      jobs: this.ctx.storage.sql
        .exec<{
          kind: string;
          state: string;
          created: number;
          until: number | null;
          error: number;
        }>(
          "SELECT kind,state,json_extract(payload,'$.created') AS created,json_extract(payload,'$.until') AS until,CASE WHEN json_extract(payload,'$.error') IS NULL THEN 0 ELSE 1 END AS error FROM durability_jobs ORDER BY rowid DESC LIMIT 32",
        )
        .toArray(),
    };
  }
  private identity() {
    return this.ctx.storage.sql
      .exec<{
        repository: string;
        sequence: number;
        generation: number;
        latest: number;
        dirty: number;
        snapshot_due: number;
        gc_due: number;
        cursor: string;
        gc_floor: number;
      }>("SELECT * FROM durability_identity WHERE singleton=1")
      .toArray()[0];
  }
  private async wake(at: number) {
    const old = await this.ctx.storage.getAlarm();
    if (old === null || old > at) await this.ctx.storage.setAlarm(at);
  }
  async reserve(
    repository: string | null,
    previous: number,
    generation: number,
    live: string[],
    pack: string | null,
  ): Promise<MutationStamp> {
    const result = this.ctx.storage.transactionSync(() => {
      const old = this.identity();
      const id = repository ?? old?.repository;
      if (!id || !/^[a-z0-9-]{1,64}$/.test(id) || live.length > 1024)
        throw new Error("Invalid durability identity");
      if (old && (old.repository !== id || generation < old.generation))
        throw new RestoreInProgress();
      this.ctx.storage.sql.exec(
        "INSERT INTO durability_identity(singleton,repository,sequence,generation,gc_due,gc_floor) VALUES(1,?,?,?,?,?) ON CONFLICT(singleton) DO NOTHING",
        id,
        previous,
        generation,
        Date.now() + DAY,
        Date.now(),
      );
      const version = Math.max(old?.sequence ?? 0, previous) + 1;
      if (!Number.isSafeInteger(version))
        throw new Error("Repository version overflow");
      for (const p of live) this.protect(p, previous, true);
      let fresh = false;
      if (pack) {
        fresh = !this.ctx.storage.sql
          .exec("SELECT 1 FROM durability_packs WHERE id=?", pack)
          .toArray().length;
        this.protect(pack, version);
      }
      this.ctx.storage.sql.exec(
        "UPDATE durability_identity SET sequence=?,generation=?,dirty=1,snapshot_due=CASE WHEN snapshot_due=0 THEN ? ELSE snapshot_due END WHERE singleton=1",
        version,
        generation,
        Date.now() + SNAPSHOT_DELAY,
      );
      return { version, previous, fresh, pack };
    });
    await this.wake(Date.now() + SNAPSHOT_DELAY);
    const id = this.identity()?.repository;
    if (id) await this.enrollHealth(id).catch(() => {});
    return result;
  }
  private protect(id: string, version: number, registered = false) {
    const old = this.ctx.storage.sql
      .exec<{ state: string; version: number }>(
        "SELECT state,version FROM durability_packs WHERE id=?",
        id,
      )
      .toArray()[0];
    if (old && ["deleting", "deleted"].includes(old.state))
      throw new Error("Pack is reserved for deletion");
    this.ctx.storage.sql.exec(
      "INSERT INTO durability_packs(id,version,state,unreferenced,registered,created) VALUES(?,?,'live',NULL,?,?) ON CONFLICT(id) DO UPDATE SET state='live',unreferenced=NULL,version=MAX(version,excluded.version),registered=MAX(registered,excluded.registered)",
      id,
      version,
      registered ? 1 : 0,
      Date.now(),
    );
  }
  async beforeRestore(
    repository: string | null,
    version: number,
    generation: number,
    live: string[],
  ) {
    const stamp = await this.reserve(
      repository,
      version,
      generation,
      live,
      null,
    );
    // Reserved gaps are safe. Snapshot acknowledgement uses a barrier captured
    // before the Repository export, so abandoned reservations cannot spin it.
    return stamp.version;
  }
  async releaseDeletes(job: string, owner: string) {
    if ((await this.status(job)).job?.owner !== owner) return;
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "UPDATE durability_packs SET state='unreferenced',owner=NULL WHERE owner=? AND state='deleting'",
        job,
      );
      this.ctx.storage.sql.exec(
        "DELETE FROM durability_deletes WHERE job=?",
        job,
      );
    });
  }
  async cancelled(stamp: MutationStamp) {
    if (stamp.pack)
      this.ctx.storage.sql.exec(
        "UPDATE durability_packs SET state='orphan',unreferenced=NULL WHERE id=? AND version=? AND state='live'",
        stamp.pack,
        stamp.version,
      );
  }
  async observe(
    version: number,
    generation: number,
    live: string[],
    now = Date.now(),
    barrier = version,
  ) {
    if (!devHooksEnabled(this.env) && Math.abs(now - Date.now()) > 10000)
      throw new Error("Clock override disabled");
    this.ctx.storage.transactionSync(() => {
      const identity = this.identity();
      if (!identity || generation < identity.generation) return;
      for (const id of live) this.protect(id, version, true);
      const set = new Set(live);
      for (const row of this.ctx.storage.sql
        .exec<{
          id: string;
          version: number;
          state: string;
          registered: number;
        }>(
          "SELECT id,version,state,registered FROM durability_packs WHERE state='live'",
        )
        .toArray())
        if (!set.has(row.id) && row.version <= Math.max(version, barrier))
          this.ctx.storage.sql.exec(
            "UPDATE durability_packs SET state=?,unreferenced=? WHERE id=?",
            row.registered ? "unreferenced" : "orphan",
            row.registered ? now : null,
            row.id,
          );
      this.ctx.storage.sql.exec(
        "UPDATE durability_identity SET generation=MAX(generation,?) WHERE singleton=1",
        generation,
      );
    });
  }
  private pinRows(owner: string, ids: string[]) {
    if (owner.length > 160 || ids.length > 1024)
      throw new Error("Invalid durability pin");
    for (const id of ids) {
      const row = this.ctx.storage.sql
        .exec<{ state: string }>(
          "SELECT state FROM durability_packs WHERE id=?",
          id,
        )
        .toArray()[0];
      if (row && ["deleting", "deleted"].includes(row.state))
        throw new Error("Pack unavailable for pin");
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO durability_pins(owner,pack) VALUES(?,?)",
        owner,
        id,
      );
    }
  }
  async pin(owner: string, ids: string[]) {
    this.ctx.storage.transactionSync(() => this.pinRows(owner, ids));
  }
  async unpin(owner: string) {
    this.ctx.storage.sql.exec(
      "DELETE FROM durability_pins WHERE owner=?",
      owner,
    );
  }
  async available(ids: string[]) {
    for (const id of ids)
      if (
        this.ctx.storage.sql
          .exec(
            "SELECT 1 FROM durability_packs WHERE id=? AND state IN ('deleting','deleted')",
            id,
          )
          .toArray().length
      )
        throw new Error("Pack unavailable after garbage collection");
  }
  async retireLegacy(
    ids: string[],
    version: number,
    generation: number,
    now: number,
  ) {
    if (
      ids.length > 4 ||
      (!devHooksEnabled(this.env) && Math.abs(now - Date.now()) > 10000)
    )
      throw new Error("Invalid retirement observation");
    if (generation < (this.identity()?.generation ?? 0))
      throw new RestoreInProgress();
    this.ctx.storage.transactionSync(() => {
      for (const id of ids)
        this.ctx.storage.sql.exec(
          "INSERT INTO durability_packs(id,version,state,unreferenced,registered,created) VALUES(?,?,'unreferenced',?,1,?) ON CONFLICT(id) DO NOTHING",
          id,
          version,
          now,
          now,
        );
    });
  }
  async forgetRetirementForTest(id: string) {
    if (!devHooksEnabled(this.env)) throw new Error("dev_hooks_disabled");
    this.ctx.storage.sql.exec(
      "DELETE FROM durability_packs WHERE id=? AND state NOT IN ('deleting','deleted')",
      id,
    );
  }
  async claimDeletes(
    job: string,
    owner: string,
    candidates: DeleteCandidate[],
    now: number,
  ) {
    if (!devHooksEnabled(this.env) && Math.abs(now - Date.now()) > 10000)
      throw new Error("Clock override disabled");
    if (candidates.length > 4) throw new Error("Delete batch too large");
    const state = (await this.status(job)).job;
    if (
      !state ||
      state.owner !== owner ||
      state.state !== "running" ||
      state.kind !== "gc"
    )
      throw new Error("Stale GC job");
    return this.ctx.storage.transactionSync(() => {
      const resumed = this.ctx.storage.sql
        .exec<{ pack: string }>(
          "SELECT pack FROM durability_deletes WHERE job=?",
          job,
        )
        .toArray()
        .map((r) => r.pack);
      if (resumed.length) return resumed;
      const ids = [];
      for (const c of candidates) {
        const row = this.ctx.storage.sql
          .exec<{ state: string; unreferenced: number | null }>(
            "SELECT state,unreferenced FROM durability_packs WHERE id=?",
            c.id,
          )
          .toArray()[0];
        if (row && !["unreferenced", "orphan"].includes(row.state)) continue;
        const since = Math.max(
          c.modified,
          row?.unreferenced ?? c.modified,
          row ? 0 : (this.identity()?.gc_floor ?? now),
        );
        if (
          since > now - RETENTION ||
          this.ctx.storage.sql
            .exec("SELECT 1 FROM durability_pins WHERE pack=? LIMIT 1", c.id)
            .toArray().length
        )
          continue;
        this.ctx.storage.sql.exec(
          "INSERT INTO durability_packs(id,version,state,unreferenced,owner) VALUES(?,0,'deleting',?,?) ON CONFLICT(id) DO UPDATE SET state='deleting',owner=excluded.owner",
          c.id,
          since,
          job,
        );
        this.ctx.storage.sql.exec(
          "INSERT INTO durability_deletes(job,pack) VALUES(?,?)",
          job,
          c.id,
        );
        ids.push(c.id);
      }
      return ids;
    });
  }
  async pendingDeletes(job: string) {
    return this.ctx.storage.sql
      .exec<{ pack: string }>(
        "SELECT pack FROM durability_deletes WHERE job=?",
        job,
      )
      .toArray()
      .map((r) => r.pack);
  }
  async deleted(job: string, ids: string[]) {
    const now = Math.max(Date.now(), (await this.status(job)).job?.now ?? 0);
    this.ctx.storage.transactionSync(() => {
      for (const id of ids) {
        this.ctx.storage.sql.exec(
          "UPDATE durability_packs SET state='deleted',unreferenced=?,owner=NULL WHERE id=? AND owner=?",
          now,
          id,
          job,
        );
        this.ctx.storage.sql.exec(
          "DELETE FROM durability_deletes WHERE job=? AND pack=?",
          job,
          id,
        );
      }
    });
  }
  async adoptVersion(version: number) {
    if (!Number.isSafeInteger(version) || version < 0)
      throw new Error("Invalid recovery version");
    this.ctx.storage.sql.exec(
      "UPDATE durability_identity SET sequence=MAX(sequence,?) WHERE singleton=1",
      version,
    );
  }
  async sequence() {
    return this.identity()?.sequence ?? 0;
  }
  async snapshotPrepared(snapshot: BucketSnapshot) {
    return this.ctx.storage.transactionSync(() => {
      const ready =
        this.ctx.storage.sql
          .exec<{ state: string }>(
            "SELECT state FROM durability_snapshots WHERE version=?",
            snapshot.ref_version,
          )
          .toArray()[0]?.state === "ready";
      this.pinRows(
        `snapshot:${snapshot.ref_version}`,
        snapshot.packs.map((p) => p.id),
      );
      this.ctx.storage.sql.exec(
        "INSERT INTO durability_snapshots(version,created,state) VALUES(?,?,'pending') ON CONFLICT(version) DO NOTHING",
        snapshot.ref_version,
        Date.parse(snapshot.created_at),
      );
      return ready;
    });
  }
  async suspendSnapshots(barrier: number) {
    // Missing Repository metadata is not an empty repository to publish. Wait
    // for explicit bucket recovery; a newer reservation still keeps dirty set.
    this.ctx.storage.sql.exec(
      "UPDATE durability_identity SET dirty=CASE WHEN sequence<=? THEN 0 ELSE dirty END,snapshot_due=CASE WHEN sequence<=? THEN 0 ELSE snapshot_due END,gc_due=MAX(gc_due,?) WHERE singleton=1",
      barrier,
      barrier,
      Date.now() + DAY,
    );
  }
  async snapshotPublished(version: number, barrier: number) {
    this.ctx.storage.sql.exec(
      "UPDATE durability_snapshots SET state='ready' WHERE version=?",
      version,
    );
    this.ctx.storage.sql.exec(
      "UPDATE durability_identity SET latest=MAX(latest,?),dirty=CASE WHEN sequence<=? THEN 0 ELSE dirty END,snapshot_due=CASE WHEN sequence<=? THEN 0 ELSE snapshot_due END WHERE singleton=1",
      version,
      Math.max(version, barrier),
      Math.max(version, barrier),
    );
  }
  async snapshotRetention(now: number) {
    const rows = this.ctx.storage.sql
      .exec<{ version: number; created: number }>(
        "SELECT version,created FROM durability_snapshots ORDER BY version DESC",
      )
      .toArray();
    const keep = new Set<number>();
    const days = new Set<number>();
    if (rows[0]) keep.add(rows[0].version);
    for (const row of rows) {
      const day = Math.floor(row.created / DAY);
      if (row.created >= now - RETENTION && !days.has(day)) {
        days.add(day);
        keep.add(row.version);
      }
    }
    return rows
      .filter((r) => !keep.has(r.version))
      .slice(0, 32)
      .map((r) => r.version);
  }
  async snapshotRemoved(version: number) {
    await this.unpin(`snapshot:${version}`);
    this.ctx.storage.sql.exec(
      "DELETE FROM durability_snapshots WHERE version=?",
      version,
    );
  }
  async pruneTombstones(now: number) {
    if (!devHooksEnabled(this.env) && Math.abs(now - Date.now()) > 10000)
      throw new Error("Clock override disabled");
    this.ctx.storage.sql.exec(
      "DELETE FROM durability_packs WHERE state='deleted' AND unreferenced<? AND id NOT IN (SELECT pack FROM durability_pins)",
      now - RETENTION,
    );
    this.ctx.storage.sql.exec(
      "DELETE FROM durability_packs WHERE ((state='orphan' AND created<?) OR (state='unreferenced' AND unreferenced<?)) AND id NOT IN (SELECT pack FROM durability_pins)",
      now - RETENTION,
      now - 2 * RETENTION,
    );
  }
  async terminalFailure(id: string, owner: string, message: string) {
    const job = (await this.status(id)).job;
    if (!job || job.owner !== owner) return null;
    if (job.state === "complete") return job;
    job.state = "failed";
    job.error = message.slice(0, 200);
    this.save(job);
    await this.schedule();
    return job;
  }
  private save(job: DurabilityJob) {
    this.ctx.storage.sql.exec(
      "INSERT INTO durability_jobs(id,kind,state,payload) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,payload=excluded.payload",
      job.id,
      job.kind,
      job.state,
      JSON.stringify(job),
    );
    this.ctx.storage.sql.exec(
      "DELETE FROM durability_jobs WHERE state IN ('complete','failed') AND id NOT IN (SELECT id FROM durability_jobs ORDER BY rowid DESC LIMIT 32)",
    );
  }
  async status(id?: string) {
    const row = id
      ? this.ctx.storage.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM durability_jobs WHERE id=?",
            id,
          )
          .toArray()[0]
      : this.ctx.storage.sql
          .exec<{ payload: string }>(
            "SELECT payload FROM durability_jobs ORDER BY rowid DESC LIMIT 1",
          )
          .toArray()[0];
    return {
      job: row ? (JSON.parse(row.payload) as DurabilityJob) : null,
      latestSnapshot: this.identity()?.latest ?? 0,
      recoveryPins: this.ctx.storage.sql
        .exec<{ n: number }>(
          "SELECT COUNT(*) AS n FROM durability_pins WHERE owner LIKE 'recovery:%'",
        )
        .one().n,
      cursor: this.identity()?.cursor ?? "",
      retainedJobs: this.ctx.storage.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM durability_jobs")
        .one().n,
    };
  }
  /** The latest job of each kind, for the read-only admin status. */
  async latestJobs() {
    const jobs: Partial<Record<DurabilityJob["kind"], DurabilityJob>> = {};
    for (const { payload } of this.ctx.storage.sql
      .exec<{ payload: string }>(
        "SELECT payload FROM durability_jobs WHERE rowid IN (SELECT MAX(rowid) FROM durability_jobs GROUP BY kind)",
      )
      .toArray()) {
      const job = JSON.parse(payload) as DurabilityJob;
      jobs[job.kind] = job;
    }
    return { jobs, latestSnapshot: this.identity()?.latest ?? 0 };
  }
  async request(kind: DurabilityJob["kind"], now = Date.now()) {
    if (!devHooksEnabled(this.env) && Math.abs(now - Date.now()) > 10000)
      throw new Error("Clock override disabled");
    const old = (await this.status()).job;
    if (old && ["queued", "running", "pending"].includes(old.state)) {
      if (old.state === "pending") await this.wake(Date.now() + 50);
      return old;
    }
    const repository = this.identity()?.repository;
    if (!repository) throw new Error("Durability not initialized");
    const job: DurabilityJob = {
      id: crypto.randomUUID(),
      repository,
      kind,
      state: "queued",
      created: Date.now(),
      owner: "",
      generation: 0,
      now,
    };
    this.save(job);
    await this.wake(Date.now() + 50);
    return job;
  }
  async claim(id: string) {
    const job = (await this.status(id)).job;
    if (!job || ["complete", "failed"].includes(job.state)) return null;
    if (job.state === "running" && (job.until ?? 0) > Date.now()) return null;
    job.until = Date.now() + 10 * 60000;
    job.owner = crypto.randomUUID();
    job.state = "running";
    this.save(job);
    return job;
  }
  async finish(
    id: string,
    owner: string,
    result: DurabilityJob["result"],
    cursor?: string,
  ) {
    const job = (await this.status(id)).job;
    if (!job || job.owner !== owner) return null;
    if (job.kind === "gc" && (await this.pendingDeletes(id)).length)
      throw new Error("GC has pending deletes");
    if (job.state === "complete") return job;
    job.state = "complete";
    delete job.error;
    if (result) job.result = result;
    this.save(job);
    if (cursor !== undefined)
      this.ctx.storage.sql.exec(
        "UPDATE durability_identity SET cursor=?,gc_due=? WHERE singleton=1",
        cursor,
        Date.now() + DAY,
      );
    await this.schedule();
    return job;
  }
  async failed(id: string, owner: string, message: string) {
    const job = (await this.status(id)).job;
    if (!job || job.owner !== owner) return;
    if (["complete", "failed"].includes(job.state)) return;
    job.state = "pending";
    job.error = message.slice(0, 200);
    this.save(job);
    await this.wake(Date.now() + 60000);
  }
  private async schedule() {
    const s = this.identity();
    if (!s) return;
    const at = s.dirty
      ? s.snapshot_due || Date.now() + SNAPSHOT_DELAY
      : s.gc_due || Date.now() + DAY;
    await this.wake(Math.max(Date.now() + 50, at));
  }
  async alarm() {
    const state = this.identity();
    if (!state) return;
    await this.enrollHealth(state.repository).catch(() => {});
    let job = (await this.status()).job;
    if (!job || ["complete", "failed"].includes(job.state)) {
      const due = state.dirty ? state.snapshot_due : state.gc_due;
      if (due > Date.now()) {
        await this.wake(due);
        return;
      }
      job = await this.request(state.dirty ? "snapshot" : "gc");
    }
    try {
      const text = await this.env.COMPACTION_WORKER.durability(
        job.repository,
        job.id,
      );
      const result = JSON.parse(text) as DurabilityJob | { busy: true } | null;
      if (!result || "busy" in result) {
        await this.wake(Date.now() + 30000);
        return;
      }
      if (result.state === "running")
        await this.wake(result.until ?? Date.now() + 60000);
      if (result.kind === "gc" && result.state === "complete")
        await this.env.REPOSITORIES.getByName(
          job.repository,
        ).releaseFinishedGarbageCollection();
      if (result.id !== job.id) throw new Error("Durability dispatch mismatch");
    } catch (error) {
      const current = (await this.status(job.id)).job;
      if (current?.state === "complete" && current.kind === "gc")
        await this.env.REPOSITORIES.getByName(
          job.repository,
        ).releaseFinishedGarbageCollection();
      else if (current) await this.failed(job.id, current.owner, String(error));
      await this.wake(Date.now() + 60000);
    }
  }
}
