import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export async function durabilityChecks({
  baseUrl,
  token,
  runId,
  scratch,
  check,
  request,
  redact,
  signal,
  directS3,
  s3Xml,
  xmlValues,
}) {
  const work = join(scratch, "durability");
  await mkdir(work, { recursive: true });
  const askpass = join(work, "askpass.sh");
  await writeFile(
    askpass,
    '#!/bin/sh\ncase "$1" in Username*) echo e2e ;; *) printf "%s\\n" "$LITEGIT_DURABILITY_TOKEN" ;; esac\n',
    { mode: 0o700 },
  );
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: askpass,
    LITEGIT_DURABILITY_TOKEN: token,
    LC_ALL: "C",
  };
  const repoId = `e2e-${runId}-dur`;
  const prefix = `repos/${repoId}/`;
  const api = `/api/v1/repos/${repoId}`;
  const diag = `/_diag/repos/${repoId}`;
  const remote = new URL(`/${repoId}.git`, baseUrl).href;
  const source = join(work, "source");
  let initialized = false,
    revision = 0;
  async function git(args, cwd = source) {
    return new Promise((resolve, reject) => {
      const child = spawn("git", args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
      });
      const out = [],
        err = [];
      child.stdout.on("data", (b) => out.push(b));
      child.stderr.on("data", (b) => err.push(b));
      child.on("error", reject);
      child.on("close", (code) =>
        code
          ? reject(
              new Error(redact(`git ${args.join(" ")}: ${Buffer.concat(err)}`)),
            )
          : resolve(Buffer.concat(out).toString().trim()),
      );
    });
  }
  async function poll(probe) {
    const until = Date.now() + 120000;
    for (;;) {
      const result = await probe();
      if (result) return result;
      if (Date.now() > until) throw new Error("Durability polling timed out");
      await delay(80, undefined, { signal });
    }
  }
  async function post(path, body = {}) {
    return request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }
  async function setup() {
    if (initialized) return;
    assert.equal((await post("/api/v1/repos", { id: repoId })).status, 201);
    await git(["init", "-q", "-b", "main", source], work);
    await git(["config", "user.name", "Durability"]);
    await git(["config", "user.email", "e2e@litegit.invalid"]);
    await git(["config", "commit.gpgSign", "false"]);
    initialized = true;
    await push();
  }
  async function push() {
    revision++;
    await writeFile(join(source, `file-${revision}`), `durable ${revision}\n`);
    await git(["add", "."]);
    await git([
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "-qm",
      `change ${revision}`,
    ]);
    await git(["push", "-q", remote, "main"]);
  }
  async function status(kind, id) {
    const response = await request(
      `${api}/admin/${kind}${id ? `?job=${id}` : ""}`,
    );
    assert.equal(response.status, 200);
    return response.json();
  }
  async function finished(kind, id, allowFailure = false) {
    return poll(async () => {
      const s = await status(kind, id);
      if (s.job?.state === "failed" && !allowFailure)
        throw new Error(JSON.stringify(s.job));
      return ["complete", "failed"].includes(s.job?.state) ? s : null;
    });
  }
  async function start(kind, body = {}) {
    return poll(async () => {
      const response = await post(`${api}/admin/${kind}`, body);
      if (response.status === 409) return null;
      assert.equal(response.status, 202);
      const { job } = await response.json();
      return job;
    });
  }
  async function maintenance(kind, body = {}) {
    const job = await start(kind, body);
    return finished(kind, job.id);
  }
  async function keys(part = "packs/") {
    return xmlValues(
      await s3Xml({ "list-type": "2", prefix: prefix + part }),
      "Key",
    );
  }
  async function snapshot() {
    await maintenance("snapshot");
    const state = await status("snapshot");
    const version = state.latestSnapshot;
    assert.ok(version > 0);
    const file = join(work, "snapshot.json");
    await directS3("GET", `${prefix}snapshots/${version}.json`, file);
    return JSON.parse(await readFile(file, "utf8"));
  }
  async function packs() {
    const response = await request(`${api}/admin/compact`);
    assert.equal(response.status, 200);
    return (await response.json()).packs;
  }
  async function compact() {
    for (let i = 0; i < 10; i++) {
      const response = await post(`${api}/admin/compact`, { mode: "all" });
      assert.equal(response.status, 202);
      const { job } = await response.json();
      await poll(async () => {
        const response = await request(`${api}/admin/compact?job=${job.id}`);
        const s = await response.json();
        if (["failed", "abandoned"].includes(s.job?.state))
          throw new Error(JSON.stringify(s.job));
        return ["applied", "noop"].includes(s.job?.state);
      });
      if ((await packs()).length === 1) return;
    }
    throw new Error("Compaction did not converge");
  }
  async function verifyClone(label) {
    const path = join(work, label);
    await git(["clone", "-q", remote, path], work);
    await git(["fsck", "--full", "--strict"], path);
    assert.equal(
      await git(["rev-parse", "HEAD"], path),
      await git(["rev-parse", "HEAD"]),
    );
    assert.equal(await git(["symbolic-ref", "HEAD"], path), "refs/heads/main");
  }
  async function fault(name) {
    assert.equal((await post(`${diag}/faults/${name}`)).status, 200);
  }
  async function orphan(name) {
    const file = join(work, "orphan.bin");
    await writeFile(file, "never registered");
    for (const suffix of ["pack", "idx"])
      await directS3(
        "PUT",
        `${prefix}packs/${name}.${suffix}`,
        join(work, "put.txt"),
        {},
        30,
        file,
      );
  }
  const DAY = 86400000;
  const future = () => Date.now() + 32 * DAY;
  await check(
    "Durability: push publishes a recoverable bucket snapshot",
    async () => {
      await setup();
      const expected = await git(["rev-parse", "HEAD"]);
      // Observe only through direct S3. No force-snapshot endpoint or another
      // ref mutation is needed to deliver the last outstanding write.
      const s = await poll(async () => {
        const files = await keys("snapshots/");
        const latest = files.sort(
          (a, b) =>
            Number(b.split("/").at(-1).split(".")[0]) -
            Number(a.split("/").at(-1).split(".")[0]),
        )[0];
        if (!latest) return null;
        const file = join(work, "automatic.json");
        await directS3("GET", latest, file);
        const state = JSON.parse(await readFile(file, "utf8"));
        return state.refs.some((r) => r.oid === expected) ? state : null;
      });
      assert.equal(s.repository, repoId);
      assert.equal(s.format, 1);
      assert.equal(s.head, "refs/heads/main");
      assert.equal(
        s.refs.find((r) => r.name === "refs/heads/main").oid,
        await git(["rev-parse", "HEAD"]),
      );
      assert.equal(s.packs.length, 1);
      assert.ok(s.generation >= 0);
      assert.equal((await keys("snapshots/")).length, 1);
    },
  );
  await check(
    "Durability: API commits and ref-only deletion advance snapshots",
    async () => {
      await setup();
      const before = await snapshot();
      const response = await request(`${api}/commits`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": `durability-${runId}`,
        },
        body: JSON.stringify({
          branch: "main",
          expected_head: await git(["rev-parse", "HEAD"]),
          message: "durable API change",
          author: { name: "Durability", email: "e2e@litegit.invalid" },
          changes: [
            {
              op: "put",
              path: "from-api.txt",
              content_base64: Buffer.from("durable API\n").toString("base64"),
            },
          ],
        }),
      });
      assert.equal(response.status, 201);
      const result = await response.json();
      const apiState = await snapshot();
      assert.ok(apiState.ref_version > before.ref_version);
      assert.equal(
        apiState.refs.find((r) => r.name === "refs/heads/main").oid,
        result.commit,
      );
      await git(["fetch", "-q", remote, "main"]);
      await git(["reset", "-q", "--hard", "FETCH_HEAD"]);
      await git(["push", "-q", remote, "HEAD:refs/heads/temporary"]);
      const withRef = await snapshot();
      assert.ok(withRef.refs.some((r) => r.name === "refs/heads/temporary"));
      await git(["push", "-q", remote, ":refs/heads/temporary"]);
      const deleted = await snapshot();
      assert.ok(deleted.ref_version > withRef.ref_version);
      assert.ok(!deleted.refs.some((r) => r.name === "refs/heads/temporary"));
    },
  );
  await check(
    "Durability: GC honors 31 days and deletes orphan pack pairs only",
    async () => {
      await setup();
      await snapshot();
      await orphan("orphan-grace");
      const recent = await maintenance("gc", { now: Date.now() + 30 * DAY });
      assert.equal(recent.job.result.deleted, 0);
      assert.ok((await keys()).includes(`${prefix}packs/orphan-grace.pack`));
      const old = await maintenance("gc", { now: future() });
      assert.equal(old.job.result.deleted, 1);
      assert.ok(!(await keys()).some((k) => k.includes("orphan-grace")));
      for (const p of await packs()) {
        assert.ok((await keys()).includes(p.key));
        assert.ok((await keys()).includes(p.idxKey));
      }
      await verifyClone("grace-clone");
    },
  );
  await check(
    "Durability: compaction retires packs; retained snapshots pin their inputs",
    async () => {
      await setup();
      await push();
      const before = await snapshot();
      await compact();
      // Simulate a pre-GC deployment's retired pack with no durable clock.
      assert.equal(
        (
          await post(`${diag}/durability/forget-retirement`, {
            pack: before.packs[0].id,
          })
        ).status,
        200,
      );
      const pinned = await maintenance("gc", { now: Date.now() + 30 * DAY });
      assert.equal(pinned.job.result.deleted, 0);
      for (const p of before.packs) assert.ok((await keys()).includes(p.key));
      await snapshot();
      const result = await maintenance("gc", { now: future() });
      assert.ok(result.job.result.deleted >= before.packs.length - 1);
      assert.ok((await keys()).includes(before.packs[0].key));
      assert.equal((await keys()).length, 4);
      const legacy = await maintenance("gc", { now: Date.now() + 64 * DAY });
      assert.equal(legacy.job.result.deleted, 1);
      assert.equal((await keys()).length, 2);
      assert.equal((await keys("snapshots/")).length, 1);
      await verifyClone("compacted-clone");
    },
  );
  await check(
    "Durability: GC rechecks registrations while a push and re-registration race",
    async () => {
      await setup();
      await push();
      const before = await packs();
      await compact();
      await snapshot();
      await fault("gc_pause_before_delete");
      const job = await start("gc", { now: future() });
      await poll(async () => {
        const response = await request(`${diag}/security`);
        return (await response.json()).barriers?.includes("gc");
      });
      const old = before[0];
      assert.equal(
        (await post(`${diag}/durability/reregister`, { pack: old.id })).status,
        200,
      );
      await push();
      await fault("gc_release");
      await finished("gc", job.id);
      assert.ok((await keys()).includes(old.key));
      const live = await packs();
      for (const p of live) assert.ok((await keys()).includes(p.key));
      await verifyClone("raced-clone");
    },
  );
  await check(
    "Durability: a lost delete acknowledgement fences restore until retry",
    async () => {
      await setup();
      await snapshot();
      await orphan("orphan-retry");
      await fault("gc_fail_after_delete");
      const job = await start("gc", { now: future() });
      await poll(async () => {
        const s = await status("gc", job.id);
        return (
          s.job?.state === "pending" && s.job.error?.includes("acknowledgement")
        );
      });
      const response = await request(`${api}/admin/restore`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": `gc-gated-${runId}`,
        },
        body: JSON.stringify({ at: new Date().toISOString() }),
      });
      assert.ok(
        [409, 503].includes(response.status),
        `restore status ${response.status}`,
      );
      // Also lose metadata while the delete receipt is outstanding. Only the
      // already-authorized intent may resume, then bucket recovery can proceed.
      assert.equal((await post(`${diag}/durability/wipe`)).status, 200);
      const retried = await start("gc", { now: future() });
      assert.equal(retried.id, job.id);
      await finished("gc", job.id);
      assert.ok(!(await keys()).some((k) => k.includes("orphan-retry")));
      await maintenance("recover");
      await verifyClone("retry-clone");
    },
  );
  await check(
    "Durability: invalid snapshot cannot replace good metadata",
    async () => {
      await setup();
      const good = await snapshot();
      const bad = {
        ...good,
        ref_version: good.ref_version + 1000,
        refs: good.refs.map((r) => ({ ...r, oid: "f".repeat(40) })),
      };
      const key = `${prefix}snapshots/${bad.ref_version}.json`;
      const file = join(work, "bad-snapshot.json");
      await writeFile(file, JSON.stringify(bad));
      await directS3("PUT", key, join(work, "put.txt"), {}, 30, file);
      const job = await start("recover");
      const result = await finished("recover", job.id, true);
      assert.equal(result.job.state, "failed");
      assert.match(result.job.error, /target missing/);
      await verifyClone("failed-recovery-clone");
      assert.equal((await post(`${diag}/durability/wipe`)).status, 200);
      const missing = await start("recover");
      assert.equal(
        (await finished("recover", missing.id, true)).job.state,
        "failed",
      );
      // The automatic exporter must suspend rather than pinning a permanently
      // pending job in front of a later repair/recovery request.
      await poll(async () => {
        const s = await status("snapshot");
        return (
          s.job?.kind === "snapshot" &&
          s.job.state === "failed" &&
          s.job.error?.includes("metadata absent")
        );
      });
      await directS3("DELETE", key, join(work, "delete.txt"));
      await maintenance("recover");
      await verifyClone("unblocked-recovery-clone");
    },
  );
  await check(
    "Durability: bucket-only recovery survives metadata loss without restoring tokens",
    async () => {
      await setup();
      const read = await post(`${api}/tokens`, { access: "read" });
      assert.equal(read.status, 201);
      const credential = await read.json();
      const revoked = await post(`${api}/tokens`, { access: "write" });
      const removed = await revoked.json();
      assert.equal(
        (await request(`${api}/tokens/${removed.id}`, { method: "DELETE" }))
          .status,
        204,
      );
      const good = await snapshot();
      assert.equal((await post(`${diag}/durability/wipe`)).status, 200);
      assert.equal((await request(api)).status, 404);
      await fault("recover_lost_install_reply");
      await fault("recover_after_release");
      const job = await start("recover");
      await poll(async () => {
        const s = await status("recover", job.id);
        return (
          s.job?.state === "pending" &&
          s.job.error?.includes("lost recovery install reply")
        );
      });
      assert.equal((await request(`${api}/refs`)).status, 503);
      assert.equal((await start("recover")).id, job.id);
      await poll(async () => {
        const s = await status("recover", job.id);
        return (
          s.job?.state === "pending" &&
          s.job.error?.includes("completion loss") &&
          s.recoveryPins > 0
        );
      });
      assert.equal((await start("recover")).id, job.id);
      const result = await finished("recover", job.id);
      assert.equal((await status("recover", job.id)).recoveryPins, 0);
      assert.equal(result.job.result.snapshotVersion, good.ref_version);
      assert.equal(
        (await request(`${api}/refs`, {}, credential.token)).status,
        200,
      );
      assert.equal(
        (await request(`${api}/refs`, {}, removed.token)).status,
        401,
      );
      await verifyClone("recovered-clone");
      const latest = await snapshot();
      assert.ok(latest.ref_version > good.ref_version);
      assert.ok(latest.generation > good.generation);
    },
  );
  await check(
    "Durability: finished maintenance jobs and same-day snapshots stay bounded",
    async () => {
      await setup();
      for (let i = 0; i < 35; i++) await maintenance("snapshot");
      const s = await status("snapshot");
      assert.ok(s.retainedJobs <= 32);
      await maintenance("gc", { now: future() });
      assert.equal((await keys("snapshots/")).length, 1);
      await verifyClone("bounded-clone");
    },
  );
}
