import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { deflateSync } from "node:zlib";

export async function stage4Checks({
  baseUrl,
  token,
  runId,
  scratch,
  check,
  request,
  redact,
  signal,
  target,
  directS3,
  s3Xml,
  xmlValues,
}) {
  const work = join(scratch, "stage4");
  await mkdir(work, { recursive: true });
  const askpass = join(work, "askpass.sh");
  await writeFile(
    askpass,
    '#!/bin/sh\ncase "$1" in Username*) echo e2e ;; *) printf "%s\\n" "$LITEGIT_STAGE4_TOKEN" ;; esac\n',
    { mode: 0o700 },
  );
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: askpass,
    LITEGIT_STAGE4_TOKEN: token,
    LC_ALL: "C",
  };
  async function git(args, { cwd = work, input, output } = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn("git", args, {
        cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        signal: AbortSignal.any([signal, AbortSignal.timeout(600_000)]),
      });
      const stdout = [],
        stderr = [];
      const file = output ? createWriteStream(output) : undefined;
      if (file) child.stdout.pipe(file);
      else child.stdout.on("data", (b) => stdout.push(b));
      child.stderr.on("data", (b) => stderr.push(b));
      child.on("error", reject);
      child.on("close", async (code) => {
        if (file && !file.writableFinished)
          await new Promise((done) => file.on("finish", done));
        if (code !== 0)
          reject(
            new Error(
              redact(`git ${args.join(" ")}: ${Buffer.concat(stderr)}`),
            ),
          );
        else resolve(Buffer.concat(stdout).toString().trim());
      });
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    });
  }
  const repoId = `e2e-${runId}-s4`;
  const api = `/api/v1/repos/${repoId}/admin/compact`;
  const remote = new URL(`/${repoId}.git`, baseUrl).href;
  const source = join(work, "source");
  const clone = join(work, "clone");
  let initialized = false;
  async function setup() {
    if (initialized) return;
    assert.equal(
      (
        await request("/api/v1/repos", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: repoId }),
        })
      ).status,
      201,
    );
    await git(["init", "-q", "-b", "main", source]);
    await git(["config", "user.name", "Stage4"], { cwd: source });
    await git(["config", "user.email", "e2e@litegit.invalid"], { cwd: source });
    await git(["config", "commit.gpgSign", "false"], { cwd: source });
    initialized = true;
  }
  async function push(n) {
    await writeFile(join(source, `file-${n}.txt`), `commit ${n}\n`);
    await git(["add", "."], { cwd: source });
    await git(
      ["-c", "core.hooksPath=/dev/null", "commit", "-qm", `push ${n}`],
      { cwd: source },
    );
    await git(["push", "-q", remote, "main"], { cwd: source });
  }
  async function status(id) {
    const response = await request(`${api}${id ? `?job=${id}` : ""}`);
    assert.equal(response.status, 200);
    return response.json();
  }
  async function poll(probe, ms = 600_000) {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = await probe();
      if (value) return value;
      if (Date.now() > deadline)
        throw new Error("Compaction polling timed out");
      await delay(150, undefined, { signal });
    }
  }
  async function settled(id) {
    return poll(async () => {
      const s = await status(id);
      if (["failed", "abandoned"].includes(s.job?.state))
        throw new Error(JSON.stringify(s.job));
      return ["applied", "noop"].includes(s.job?.state) ? s : null;
    });
  }
  async function compact(mode = "all") {
    for (let i = 0; i < 30; i++) {
      const response = await request(api, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode }),
      });
      assert.equal(response.status, 202);
      const { job } = await response.json();
      const final = await settled(job.id);
      if ((mode === "all" && final.packs.length === 1) || mode === "geometric")
        return final;
    }
    throw new Error("Compaction did not converge");
  }
  function geometric(packs) {
    const sizes = packs.map((p) => p.size).sort((a, b) => a - b);
    return sizes.every((size, i) => i === 0 || size >= 2 * sizes[i - 1]);
  }
  function pkt(text) {
    const bytes = Buffer.from(text);
    return Buffer.concat([
      Buffer.from((bytes.length + 4).toString(16).padStart(4, "0")),
      bytes,
    ]);
  }
  async function path(expected, subset = false, ofs = true) {
    const wants = subset
      ? [await git(["rev-parse", "HEAD"], { cwd: source })]
      : [
          ...new Set(
            (
              await git(
                [
                  "for-each-ref",
                  "--format=%(objectname)",
                  "refs/heads",
                  "refs/tags",
                ],
                { cwd: source },
              )
            ).split("\n"),
          ),
        ];
    const response = await request(
      `/${repoId}.git/git-upload-pack`,
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(`x:${token}`).toString("base64")}`,
          "Content-Type": "application/x-git-upload-pack-request",
        },
        body: Buffer.concat([
          ...wants.map((oid, i) =>
            pkt(
              `want ${oid}${i === 0 ? ` side-band-64k no-progress${ofs ? " ofs-delta" : ""}` : ""}\n`,
            ),
          ),
          Buffer.from("0000"),
          pkt("done\n"),
        ]),
      },
      null,
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-litegit-pack-source"), expected);
    const bytes = Buffer.from(await response.arrayBuffer());
    let at = 0;
    const chunks = [];
    while (at < bytes.length) {
      const length = Number.parseInt(bytes.subarray(at, at + 4).toString(), 16);
      if (length === 0) {
        at += 4;
        continue;
      }
      assert.ok(length >= 5 && length <= 65520 && at + length <= bytes.length);
      const data = bytes.subarray(at + 4, at + length);
      at += length;
      if (data.toString() === "NAK\n") continue;
      assert.equal(
        data[0],
        1,
        `side-band channel ${data[0]}: ${data.subarray(1).toString().trim()}`,
      );
      chunks.push(data.subarray(1));
    }
    const file = join(work, `raw-${expected}.pack`);
    await writeFile(file, Buffer.concat(chunks));
    await git(["index-pack", file]);
    await git(["verify-pack", "-v", file.replace(/\.pack$/, ".idx")]);
  }
  let automatic;
  await check(
    "Stage4: automatic geometric compaction after pushes",
    async () => {
      await setup();
      let retiredDuringPushes = false;
      for (let n = 0; n < 16; n++) {
        if (n >= 9) await delay(400, undefined, { signal });
        await push(n);
        if (n >= 9 && n < 15)
          retiredDuringPushes ||= (await status()).retired > 0;
      }
      assert.ok(
        retiredDuringPushes,
        "continuous pushes must not postpone the alarm",
      );
      automatic = await poll(async () => {
        const s = await status();
        if (s.job?.state === "failed") throw new Error(JSON.stringify(s.job));
        return s.retired > 0 &&
          geometric(s.packs) &&
          !["queued", "running"].includes(s.job?.state)
          ? s
          : null;
      });
      assert.ok(automatic.packs.length <= 8);
      assert.ok(geometric(automatic.packs));
    },
  );
  await check(
    "Stage4: admin-only compaction and atomic consolidation",
    async () => {
      await setup();
      assert.equal((await request(api, { method: "POST" }, null)).status, 401);
      assert.equal(
        (await request(api, { method: "POST", body: "{" })).status,
        400,
      );
      assert.equal((await request(api, { method: "POST" })).status, 202);
      const made = await request(`/api/v1/repos/${repoId}/tokens`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ access: "write" }),
      });
      const grant = await made.json();
      assert.equal(
        (await request(api, { method: "POST" }, grant.token)).status,
        403,
      );
      await git(["tag", "-a", "marker", "-m", "retained tag", "HEAD~2"], {
        cwd: source,
      });
      await git(["push", "-q", remote, "refs/tags/marker"], { cwd: source });
      const result = await compact();
      assert.equal(result.packs.length, 1);
      assert.equal(result.cloneReady, true);
      assert.ok(result.retired > 0);
    },
  );
  await check("Stage4: stored clone path preserves refs and fsck", async () => {
    await path("clone");
    await path("generator", true);
    await git(["clone", "-q", remote, clone]);
    assert.equal(
      await git(["rev-parse", "HEAD"], { cwd: clone }),
      await git(["rev-parse", "HEAD"], { cwd: source }),
    );
    assert.equal(
      await git(["rev-parse", "refs/tags/marker"], { cwd: clone }),
      await git(["rev-parse", "refs/tags/marker"], { cwd: source }),
    );
    await git(["fsck", "--full", "--strict", "--no-progress"], { cwd: clone });
  });
  await check(
    "Stage4: clone capabilities and pre-stream failures fall back",
    async ({ skip }) => {
      await path("generator", false, false);
      for (const fault of ["compact_clone_lookup", "compact_clone_get"]) {
        const armed = await request(`/_diag/repos/${repoId}/faults/${fault}`, {
          method: "POST",
        });
        if (armed.status === 404) {
          skip("failure injection requires development hooks");
          return;
        }
        assert.equal(armed.status, 200);
        await path("generator");
      }
      await path("clone");
    },
  );
  await check(
    "Stage4: bounded job history and compact tip metadata",
    async () => {
      for (let i = 0; i < 40; i++) {
        const r = await request(api, { method: "POST" });
        assert.equal(r.status, 202);
        const { job } = await r.json();
        assert.equal(job.tipCount, 2);
        assert.ok(!("tips" in job));
      }
      assert.ok((await status()).jobs <= 32);
      assert.equal(
        (
          await request(`/_internal/compact/${repoId}/removed`, {
            method: "POST",
          })
        ).status,
        404,
      );
    },
  );
  await check("Stage4: incremental fetch after compaction", async () => {
    await push(16);
    await path("generator");
    await git(["fetch", "-q", remote, "main"], { cwd: clone });
    await git(["merge", "-q", "--ff-only", "FETCH_HEAD"], { cwd: clone });
    assert.equal(
      await git(["rev-parse", "HEAD"], { cwd: clone }),
      await git(["rev-parse", "HEAD"], { cwd: source }),
    );
    await git(["fsck", "--full", "--strict"], { cwd: clone });
  });
  await check(
    "Stage4: concurrent push remains visible across pack swap",
    async ({ skip }) => {
      const armed = await request(
        `/_diag/repos/${repoId}/faults/compact_pause_before_swap`,
        { method: "POST" },
      );
      if (armed.status === 404) {
        assert.notEqual(target, "local");
        skip("deterministic overlap requires dev compaction barrier");
        return;
      }
      assert.equal(armed.status, 200);
      const scheduled = await request(api, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "all" }),
      });
      const { job } = await scheduled.json();
      await poll(async () => {
        const s = await status(job.id);
        if (s.job?.state === "failed") throw new Error(JSON.stringify(s.job));
        return s.job?.phase === "ready";
      });
      await push(17);
      assert.equal(
        (
          await request(`/_diag/repos/${repoId}/faults/compact_release`, {
            method: "POST",
          })
        ).status,
        200,
      );
      const final = await settled(job.id);
      assert.equal(final.packs.length, 2, "new push pack remains live");
      const fresh = join(work, "race-clone");
      await git(["clone", "-q", remote, fresh]);
      assert.equal(
        await git(["rev-parse", "HEAD"], { cwd: fresh }),
        await git(["rev-parse", "HEAD"], { cwd: source }),
      );
      await git(["fsck", "--full", "--strict"], { cwd: fresh });
    },
  );
  await check(
    "Stage4: unreachable objects disable the stored clone path",
    async () => {
      await git(["reset", "-q", "--hard", "HEAD~2"], { cwd: source });
      await git(["push", "-q", "--force", remote, "main"], { cwd: source });
      const result = await compact();
      assert.equal(result.packs.length, 1);
      assert.equal(result.cloneReady, false);
      await path("generator");
      const fresh = join(work, "orphan-clone");
      await git(["clone", "-q", remote, fresh]);
      await git(["fsck", "--full", "--strict"], { cwd: fresh });
    },
  );
  const recoveryId = `e2e-${runId}-s4rebuild`;
  const recoveryApi = `/api/v1/repos/${recoveryId}/admin/compact`;
  let recoveryHead = "0".repeat(40),
    recoveryReady = false;
  const hash = (b) => createHash("sha1").update(b).digest();
  const objectId = (type, b) =>
    hash(Buffer.concat([Buffer.from(`${type} ${b.length}\0`), b])).toString(
      "hex",
    );
  function entry(kind, b) {
    let n = b.length,
      first = (kind << 4) | (n & 15);
    n = Math.floor(n / 16);
    const header = [];
    while (n) {
      header.push(first | 128);
      first = n & 127;
      n = Math.floor(n / 128);
    }
    header.push(first);
    return Buffer.concat([Buffer.from(header), deflateSync(b)]);
  }
  function ofs(base, result, distance) {
    assert.ok(distance < 128);
    const d = Buffer.concat([
      Buffer.from([base.length, result.length, result.length]),
      result,
    ]);
    return Buffer.concat([
      Buffer.from([0x60 | d.length, distance]),
      deflateSync(d),
    ]);
  }
  async function raw(entries, ordinal) {
    const tree = Buffer.alloc(0),
      treeId = objectId("tree", tree);
    const commit = Buffer.from(
      `tree ${treeId}\n${recoveryHead === "0".repeat(40) ? "" : `parent ${recoveryHead}\n`}author Stage4 <e2e@litegit.invalid> 1700000000 +0000\ncommitter Stage4 <e2e@litegit.invalid> 1700000000 +0000\n\nRecovery ${ordinal}\n`,
    );
    const next = objectId("commit", commit);
    const header = Buffer.from("PACK00000000");
    header.writeUInt32BE(2, 4);
    header.writeUInt32BE(entries.length + 2, 8);
    const body = Buffer.concat([
      header,
      ...entries,
      entry(2, tree),
      entry(1, commit),
    ]);
    const pack = Buffer.concat([body, hash(body)]);
    const response = await request(
      `/${recoveryId}.git/git-receive-pack`,
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(`x:${token}`).toString("base64")}`,
          "Content-Type": "application/x-git-receive-pack-request",
        },
        body: Buffer.concat([
          pkt(
            `${recoveryHead} ${next} refs/heads/main\0report-status ofs-delta\n`,
          ),
          Buffer.from("0000"),
          pack,
        ]),
      },
      null,
    );
    assert.equal(response.status, 200);
    assert.match(await response.text(), /ok refs\/heads\/main/);
    recoveryHead = next;
  }
  async function recoveryStatus(id) {
    const r = await request(`${recoveryApi}${id ? `?job=${id}` : ""}`);
    assert.equal(r.status, 200);
    return r.json();
  }
  async function recoveryCompact() {
    const r = await request(recoveryApi, { method: "POST" });
    assert.equal(r.status, 202);
    return (await r.json()).job;
  }
  await check(
    "Stage4: rebuild verifies a merged pack with cross-source OFS bases",
    async () => {
      assert.equal(
        (
          await request("/api/v1/repos", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: recoveryId }),
          })
        ).status,
        201,
      );
      const a = Buffer.from("value-0"),
        b = Buffer.from("value-1"),
        c = Buffer.from("value-2");
      await raw([entry(3, b)], 1);
      const first = entry(3, a),
        second = ofs(a, b, first.length),
        third = ofs(b, c, second.length);
      await raw([first, second, third], 2);
      // R2 writes are visible immediately; DO PITR history is published later.
      // Match the Stage 3 drill's measured 75-second margins on both sides.
      if (target === "remote") await delay(75_000, undefined, { signal });
      const restoreAt = new Date().toISOString();
      if (target === "remote") await delay(75_000, undefined, { signal });
      const job = await recoveryCompact();
      const result = await poll(async () => {
        const s = await recoveryStatus(job.id);
        if (s.job.state === "failed") throw new Error(s.job.error);
        return s.job.state === "applied" ? s : null;
      });
      assert.ok(result.job.result.ofs_rebased > 0);
      const r = await request(
        `/api/v1/repos/${recoveryId}/admin/rebuild-objects`,
        { method: "POST" },
      );
      assert.equal(r.status, 200);
      assert.equal((await r.json()).objects, 6);
      const clone = join(work, "rebuilt-clone");
      await git([
        "clone",
        "-q",
        new URL(`/${recoveryId}.git`, baseUrl).href,
        clone,
      ]);
      await git(["fsck", "--full", "--strict"], { cwd: clone });
      assert.equal(
        await git(["rev-parse", "HEAD"], { cwd: clone }),
        recoveryHead,
      );
      const restore = () =>
        request(`/api/v1/repos/${recoveryId}/admin/restore`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": `stage4:${runId}:recovery`,
          },
          body: JSON.stringify({ at: restoreAt }),
        });
      if (target === "remote") {
        await poll(async () => {
          const restored = await restore();
          const body = await restored.json();
          assert.ok(
            [200, 202].includes(restored.status),
            `restore: ${restored.status} ${JSON.stringify(body)}`,
          );
          return restored.status === 200 ? body : null;
        });
      } else assert.equal((await restore()).status, 501);
      assert.equal(
        (await recoveryStatus()).packs.length,
        target === "remote" ? 2 : 1,
      );
      const restoredClone = join(work, "after-restore-clone");
      await git([
        "clone",
        "-q",
        new URL(`/${recoveryId}.git`, baseUrl).href,
        restoredClone,
      ]);
      await git(["fsck", "--full", "--strict"], { cwd: restoredClone });
      assert.equal(
        await git(["rev-parse", "HEAD"], { cwd: restoredClone }),
        recoveryHead,
      );
      recoveryReady = true;
    },
  );
  await check(
    "Stage4: failed source sets back off and null dispatch retries",
    async ({ skip }) => {
      if (!recoveryReady) throw new Error("Recovery fixture missing");
      const arm = async (name) =>
        request(`/_diag/repos/${recoveryId}/faults/${name}`, {
          method: "POST",
        });
      const r = await arm("compact_unique_limit");
      if (r.status === 404) {
        skip("requires development hooks");
        return;
      }
      assert.equal(r.status, 200);
      await raw([], 3);
      const failed = await recoveryCompact();
      const rejected = await poll(async () => {
        const s = await recoveryStatus(failed.id);
        return s.job.state === "failed" ? s : null;
      });
      assert.match(rejected.job.error, /unique object limit/);
      assert.ok(rejected.job.retryAt > Date.now() + 23 * 60 * 60_000);
      for (let i = 0; i < 4; i++)
        assert.equal((await recoveryCompact()).id, failed.id);
      const keys = xmlValues(
        await s3Xml({ "list-type": "2", prefix: `repos/${recoveryId}/packs/` }),
        "Key",
      );
      assert.equal(keys.length, 8, "Failed admission uploaded output");
      assert.equal(
        xmlValues(
          await s3Xml({ uploads: "", prefix: `repos/${recoveryId}/packs/` }),
          "UploadId",
        ).length,
        0,
      );
      await raw([], 4);
      assert.equal((await arm("compact_null_dispatch")).status, 200);
      const next = await recoveryCompact();
      assert.notEqual(next.id, failed.id);
      await poll(async () => {
        const s = await recoveryStatus(next.id);
        return s.job.dispatches === 1 &&
          s.job.state === "queued" &&
          s.alarmAt > Date.now()
          ? s
          : null;
      });
      await poll(async () => {
        const s = await recoveryStatus(next.id);
        if (s.job.state === "failed") throw new Error(s.job.error);
        return s.job.state === "applied" ? s : null;
      });
    },
  );
  await check(
    "Stage4: expired work is fenced and does not remain running",
    async ({ skip }) => {
      const arm = async (name) =>
        request(`/_diag/repos/${recoveryId}/faults/${name}`, {
          method: "POST",
        });
      const r = await arm("compact_pause_before_swap");
      if (r.status === 404) {
        skip("requires development hooks");
        return;
      }
      assert.equal(r.status, 200);
      await raw([], 5);
      const old = await recoveryCompact();
      await poll(async () => {
        const s = await recoveryStatus(old.id);
        return s.job.phase === "ready" ? s : null;
      });
      assert.equal((await arm("compact_expire")).status, 200);
      assert.equal((await recoveryStatus(old.id)).job.state, "abandoned");
      assert.equal((await arm("compact_release")).status, 200);
      const next = await recoveryCompact();
      assert.notEqual(next.id, old.id);
      await poll(async () => {
        const s = await recoveryStatus(next.id);
        if (s.job.state === "failed") throw new Error(s.job.error);
        return s.job.state === "applied" ? s : null;
      });
      assert.equal((await recoveryStatus(old.id)).job.state, "abandoned");
    },
  );
  await check(
    "Stage4: restore fences and generations block an active swap",
    async ({ skip }) => {
      const arm = (name) =>
        request(`/_diag/repos/${recoveryId}/faults/${name}`, {
          method: "POST",
        });
      const armed = await arm("compact_pause_before_swap");
      if (armed.status === 404) {
        skip("local restore simulation requires development hooks");
        return;
      }
      assert.equal(armed.status, 200);
      await raw([], 6);
      const old = await recoveryCompact();
      const prepared = await poll(async () => {
        const state = await recoveryStatus(old.id);
        assert.notEqual(state.job.state, "failed", state.job.error);
        return state.job.phase === "ready" ? state : null;
      });
      const checkpointResponse = await request(
        `/_diag/repos/${recoveryId}/security/checkpoint`,
        { method: "POST" },
      );
      assert.equal(checkpointResponse.status, 200);
      const checkpoint = await checkpointResponse.json();
      const key = `stage4:${runId}:fenced-swap`;
      const restore = () =>
        request(`/api/v1/repos/${recoveryId}/admin/restore`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": key,
          },
          body: JSON.stringify({ at: checkpoint.at }),
        });
      assert.equal((await arm("restore_restart_failure")).status, 200);
      const pending = await restore();
      assert.equal(pending.status, 202);
      assert.equal((await pending.json()).error, "restart_unconfirmed");
      const fenced = await request(recoveryApi, { method: "POST" });
      assert.equal(fenced.status, 503);
      assert.equal((await fenced.json()).error, "restore_in_progress");
      // The held worker observes the fence before its swap. The checkpoint also
      // contains that old claim, exercising constructor fencing after restart.
      await delay(400, undefined, { signal });
      const completed = await restore();
      assert.equal(completed.status, 200);
      const after = await recoveryStatus(old.id);
      assert.equal(after.job.state, "abandoned");
      assert.deepEqual(
        after.packs.map((p) => p.id).sort(),
        prepared.packs.map((p) => p.id).sort(),
      );
      const next = await recoveryCompact();
      assert.ok(next.generation > old.generation);
      const result = await poll(async () => {
        const state = await recoveryStatus(next.id);
        assert.notEqual(state.job.state, "failed", state.job.error);
        return state.job.state === "applied" ? state : null;
      });
      assert.equal(result.packs.length, 1);
      const clone = join(work, "after-fenced-swap");
      await git([
        "clone",
        "-q",
        new URL(`/${recoveryId}.git`, baseUrl).href,
        clone,
      ]);
      await git(["fsck", "--full", "--strict"], { cwd: clone });
      assert.equal(
        await git(["rev-parse", "HEAD"], { cwd: clone }),
        recoveryHead,
      );
    },
  );
  await check("Stage4: 92.7 MiB corpus compaction measurement", async () => {
    const id = `e2e-${runId}-s4large`;
    const endpoint = `/api/v1/repos/${id}/admin/compact`;
    assert.equal(
      (
        await request("/api/v1/repos", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id }),
        })
      ).status,
      201,
    );
    const db = join(work, "large.git");
    await git(["init", "--bare", "-q", db]);
    const sourcePack = "core/target/e2e-core/run/git-v2.35.0..v2.52.0.pack";
    const installed = join(db, "objects/pack/input.pack");
    await copyFile(sourcePack, installed);
    await git(["index-pack", installed]);
    const listed = (
      await git(["verify-pack", "-v", installed.replace(/\.pack$/, ".idx")])
    )
      .split("\n")
      .map((l) => l.split(/\s+/))
      .filter((v) => v[0]?.length === 40)
      .sort((a, b) => Number(a[4]) - Number(b[4]));
    const empty = await git(["hash-object", "-w", "-t", "tree", "--stdin"], {
      cwd: db,
      input: "",
    });
    let previous = "0".repeat(40);
    const inputBytes = [];
    for (let slice = 0; slice < 4; slice++) {
      const commit = await git(
        ["hash-object", "-w", "-t", "commit", "--stdin"],
        {
          cwd: db,
          input: `tree ${empty}\n${slice ? `parent ${previous}\n` : ""}author Stage4 <e2e@litegit.invalid> 1700000000 +0000\ncommitter Stage4 <e2e@litegit.invalid> 1700000000 +0000\n\nCorpus slice ${slice}\n`,
        },
      );
      const ids = listed
        .slice(
          Math.floor((slice * listed.length) / 4),
          Math.floor(((slice + 1) * listed.length) / 4),
        )
        .map((row) => row[0]);
      const pack = join(work, `slice-${slice}.pack`);
      await git(
        [
          "pack-objects",
          "--stdout",
          "--window=32",
          "--depth=50",
          "--threads=1",
        ],
        {
          cwd: db,
          input: [...ids, empty, commit, ""].join("\n"),
          output: pack,
        },
      );
      const size = (await stat(pack)).size;
      assert.ok(size < 95 * 2 ** 20);
      inputBytes.push(size);
      const command = pkt(
        `${previous} ${commit} refs/heads/main\0report-status ofs-delta\n`,
      );
      const file = createReadStream(pack);
      const chunks = file[Symbol.asyncIterator]();
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.concat([command, Buffer.from("0000")]));
        },
        async pull(controller) {
          const { value, done } = await chunks.next();
          if (done) controller.close();
          else controller.enqueue(value);
        },
        async cancel() {
          await chunks.return();
        },
      });
      const response = await request(
        `/${id}.git/git-receive-pack`,
        {
          method: "POST",
          headers: {
            Authorization: `Basic ${Buffer.from(`x:${token}`).toString("base64")}`,
            "Content-Type": "application/x-git-receive-pack-request",
          },
          body,
          duplex: "half",
        },
        null,
      );
      assert.equal(response.status, 200);
      assert.match(await response.text(), /ok refs\/heads\/main/);
      previous = commit;
    }
    const start = performance.now();
    const response = await request(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "all" }),
    });
    assert.equal(response.status, 202);
    const { job } = await response.json();
    const final = await poll(async () => {
      const r = await request(`${endpoint}?job=${job.id}`);
      const s = await r.json();
      if (["failed", "abandoned"].includes(s.job?.state))
        throw new Error(JSON.stringify(s.job));
      return s.job?.state === "applied" ? s : null;
    });
    assert.equal(final.packs.length, 1);
    const merged = final.packs[0];
    const file = join(work, "large-merged.pack");
    const idx = file.replace(/\.pack$/, ".idx");
    await directS3("GET", merged.key, file, {}, 180);
    await directS3("GET", merged.idxKey, idx, {}, 180);
    const oracle = join(work, "large-expected.idx");
    await git(["index-pack", "-o", oracle, file]);
    assert.deepEqual(await readFile(idx), await readFile(oracle));
    await git(["verify-pack", "-v", idx]);
    // Source pack files are deliberately retained by the application.
    const objects = xmlValues(
      await s3Xml({ "list-type": "2", prefix: `repos/${id}/packs/` }),
      "Key",
    );
    assert.equal(objects.length, 10);
    const metrics = {
      corpusPackMiB: (await stat(sourcePack)).size / 2 ** 20,
      slices: inputBytes.map((n) => n / 2 ** 20),
      ...final.job.result,
      endToEndMs: performance.now() - start,
    };
    assert.ok(metrics.wasmLinearMemory <= 64 * 2 ** 20);
    assert.ok(metrics.s3Requests < 250);
    assert.ok(metrics.s3ReadBytes <= 2.2 * metrics.input_bytes);
    assert.ok(metrics.attestationRequests > 0);
    assert.ok(metrics.combinedBudgetBytes <= 112 * 2 ** 20);
    assert.ok(metrics.metadataLimitBytes <= 16 * 2 ** 20);
    const rebuilt = await request(`/api/v1/repos/${id}/admin/rebuild-objects`, {
      method: "POST",
    });
    assert.equal(rebuilt.status, 200);
    assert.equal((await rebuilt.json()).objects, metrics.objects);
    console.log("Stage4 large compaction", JSON.stringify(metrics));
    console.table([
      {
        objects: metrics.objects,
        packs: `${metrics.packs} -> 1`,
        inputMiB: +(metrics.input_bytes / 2 ** 20).toFixed(2),
        outputMiB: +(metrics.output_bytes / 2 ** 20).toFixed(2),
        mergeMs: Math.round(metrics.mergeWallMs),
        wallMs: Math.round(metrics.wallMs),
        s3Requests: metrics.s3Requests,
        s3ReadMiB: +(metrics.s3ReadBytes / 2 ** 20).toFixed(2),
        wasmMiB: +(metrics.wasmLinearMemory / 2 ** 20).toFixed(2),
        endToEndMs: Math.round(metrics.endToEndMs),
      },
    ]);
    await writeFile(
      `core/target/stage4-${target}.json`,
      JSON.stringify(metrics, null, 2),
    );
    // Clean only this test's objects after proving retired files were kept.
    for (const key of objects)
      await directS3("DELETE", key, join(work, "deleted.txt"));
  });
}
