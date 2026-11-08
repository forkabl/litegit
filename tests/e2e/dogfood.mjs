import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createGitHarness } from "./git.mjs";

const DAY = 86400000;
export async function dogfoodChecks({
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
  let h;
  async function harness() {
    h ??= await createGitHarness({
      baseUrl,
      token,
      runId,
      scratch,
      request,
      redact,
      signal,
      workName: "dogfood",
    });
    return h;
  }
  async function json(response, status = 200) {
    const text = await response.text();
    assert.equal(
      response.status,
      status,
      `Dogfood HTTP ${response.status}: ${redact(text.slice(0, 500))}`,
    );
    return JSON.parse(text);
  }
  const post = (path, body = {}) =>
    request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  async function poll(label, probe, timeout = 180000) {
    const until = Date.now() + timeout;
    let last = "not ready";
    while (Date.now() < until) {
      const result = await probe();
      if (result?.ready) return result.value;
      last = result?.detail ?? last;
      await delay(500, undefined, { signal });
    }
    throw new Error(`${label}: ${last}`);
  }
  async function repo(suffix) {
    const git = await harness();
    const id = git.repoId(`df-${suffix}`),
      api = `/api/v1/repos/${id}`,
      diag = `/_diag/repos/${id}/durability`;
    const remote = await git.createRepoOk(id),
      source = join(git.work, suffix);
    await mkdir(source, { recursive: true });
    await git.git(["init", "-q", "-b", "main", source]);
    let n = 0;
    async function push() {
      const head = await git.commitFile(
        source,
        `file-${++n}.txt`,
        `Dogfood ${n}`,
      );
      await git.git(["push", "-q", "--no-thin", remote, "main"], {
        cwd: source,
      });
      return head;
    }
    async function status(kind, job) {
      return json(
        await request(`${api}/admin/${kind}${job ? `?job=${job}` : ""}`),
      );
    }
    async function start(kind, body) {
      return poll(`Start ${kind}`, async () => {
        const response = await post(`${api}/admin/${kind}`, body);
        if (response.status === 409) {
          await response.body?.cancel();
          return { detail: "another maintenance job is active" };
        }
        return { ready: true, value: (await json(response, 202)).job };
      });
    }
    async function finished(kind, job) {
      return poll(`${kind} ${job.id}`, async () => {
        const state = await status(kind, job.id);
        if (state.job.state === "failed")
          throw new Error(JSON.stringify(state.job));
        return {
          ready: state.job.state === "complete",
          value: state,
          detail: `${state.job.state}: ${state.job.error ?? "waiting"}`,
        };
      });
    }
    async function maintenance(kind, body) {
      return finished(kind, await start(kind, body));
    }
    async function packs() {
      return (await status("compact")).packs;
    }
    async function compact() {
      const job = (
        await json(await post(`${api}/admin/compact`, { mode: "all" }), 202)
      ).job;
      await poll("Compaction", async () => {
        const s = await status("compact", job.id);
        if (["failed", "abandoned"].includes(s.job.state))
          throw new Error(JSON.stringify(s.job));
        return {
          ready: ["applied", "noop"].includes(s.job.state),
          detail: s.job.state,
        };
      });
      assert.equal((await packs()).length, 1);
    }
    async function inspect(ids = []) {
      const query = new URLSearchParams(ids.map((id) => ["pack", id]));
      return json(await request(`${diag}/state?${query}`));
    }
    async function verify(head, label) {
      const dir = join(git.work, `${suffix}-${label}`);
      await git.git(["clone", "-q", remote, dir]);
      await git.git(["fsck", "--full", "--strict"], { cwd: dir });
      assert.equal(
        await git.gitText(["rev-parse", "HEAD"], { cwd: dir }),
        head,
      );
    }
    const head = await push();
    return {
      id,
      api,
      diag,
      source,
      remote,
      head,
      push,
      status,
      start,
      finished,
      maintenance,
      packs,
      compact,
      inspect,
      verify,
      prefix: `repos/${id}/packs/`,
    };
  }
  async function listing(prefix, max = 1000, cursor) {
    const xml = await s3Xml(
      {
        "list-type": "2",
        prefix,
        "max-keys": String(max),
        ...(cursor ? { "continuation-token": cursor } : {}),
      },
      `dogfood-list-${Date.now()}.xml`,
    );
    return {
      keys: xmlValues(xml, "Key"),
      next: xmlValues(xml, "NextContinuationToken")[0],
    };
  }
  async function pool(items, fn) {
    let index = 0;
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, async () => {
        for (;;) {
          const i = index++;
          if (i >= items.length) return;
          await fn(items[i], i);
        }
      }),
    );
    const failed = results.find((r) => r.status === "rejected");
    if (failed) throw failed.reason;
  }
  await check(
    "Dogfood: S3 pagination, cross-page pairs and fresh counterpart protection",
    async () => {
      const r = await repo("pages");
      await r.maintenance("snapshot");
      const file = join(scratch, "dogfood-orphan.bin");
      await writeFile(file, "unregistered pagination fixture");
      const keys = [
        `${r.prefix}000-page-lone.idx`,
        ...Array.from({ length: 513 }, (_, i) =>
          ["idx", "pack"].map(
            (ext) => `${r.prefix}page-${String(i).padStart(4, "0")}.${ext}`,
          ),
        ).flat(),
      ];
      try {
        await pool(keys, (key, i) =>
          directS3("PUT", key, join(scratch, `page-put-${i}`), {}, 30, file),
        );
        const first = await listing(r.prefix, 512);
        assert.ok(first.next, "No continuation token for >512 objects");
        const boundary = first.keys.at(-1);
        assert.match(boundary, /page-\d{4}\.idx$/);
        const counterpart = boundary.replace(/\.idx$/, ".pack");
        assert.ok(!first.keys.includes(counterpart));
        const now = Date.now() + 31 * DAY + 500;
        await delay(2100, undefined, { signal });
        await directS3(
          "PUT",
          counterpart,
          join(scratch, "page-young-put"),
          {},
          30,
          file,
        );
        const a = await r.maintenance("gc", { now });
        assert.equal(
          a.job.result.more,
          true,
          "Two-page scan did not persist a continuation",
        );
        const b = await r.maintenance("gc", { now });
        assert.equal(b.job.result.more, false);
        const left = (await listing(r.prefix)).keys;
        assert.deepEqual(
          new Set(left),
          new Set([
            ...(await r.packs()).flatMap((p) => [p.key, p.idxKey]),
            boundary,
            counterpart,
          ]),
        );
        const aged = await r.maintenance("gc", { now: now + DAY });
        assert.equal(aged.job.result.deleted, 1);
        await r.verify(r.head, "gc-clone");
        console.log(
          `Dogfood pagination: ${a.job.result.scanned}+${b.job.result.scanned} objects scanned; ${a.job.result.s3Requests}+${b.job.result.s3Requests} S3 requests; fresh cross-page pair retained`,
        );
      } finally {
        // Only this fixture's unregistered names, never the repository's live packs.
        let cursor;
        do {
          const page = await listing(r.prefix, 1000, cursor);
          const own = page.keys.filter((key) => keys.includes(key));
          await pool(own, (key, i) =>
            directS3("DELETE", key, join(scratch, `page-clean-${i}`)),
          );
          cursor = page.next;
        } while (cursor);
      }
    },
  );
  await check(
    "Dogfood: pending GC retries from its alarm after a real DO restart",
    async () => {
      const r = await repo("restart");
      await r.maintenance("snapshot");
      const file = join(scratch, "retry-orphan.bin");
      await writeFile(file, "unregistered restart fixture");
      for (const ext of ["idx", "pack"])
        await directS3(
          "PUT",
          `${r.prefix}restart-orphan.${ext}`,
          join(scratch, `restart-${ext}`),
          {},
          30,
          file,
        );
      await json(
        await post(`/_diag/repos/${r.id}/faults/gc_fail_after_delete`),
      );
      const job = await r.start("gc", { now: Date.now() + 32 * DAY });
      await poll("Lost delete acknowledgement", async () => {
        const s = await r.status("gc", job.id);
        return {
          ready: s.job.state === "pending",
          detail: `${s.job.state}: ${s.job.error ?? ""}`,
        };
      });
      const before = await r.inspect();
      const restarted = await post(`${r.diag}/restart`);
      await restarted.body?.cancel();
      assert.equal(
        restarted.status,
        502,
        "Abort must interrupt the restarting RPC",
      );
      const after = await r.inspect();
      assert.notEqual(
        after.session,
        before.session,
        "Durability DO did not restart",
      );
      const started = performance.now();
      const result = await r.finished("gc", job);
      assert.equal(result.job.id, job.id);
      assert.ok(
        !(await listing(r.prefix)).keys.some((key) =>
          key.includes("restart-orphan"),
        ),
      );
      await r.verify(r.head, "retry-clone");
      console.log(
        `Dogfood alarm: same GC job completed ${(performance.now() - started).toFixed(0)} ms after restart, without a retry POST`,
      );
    },
  );
  await check(
    "Dogfood: real PITR after compaction preserves retirement clocks",
    async ({ skip }) => {
      if (target !== "remote")
        skip("Real PITR requires the remote SQLite history service");
      const r = await repo("pitr");
      await r.push();
      const retired = await r.packs();
      await r.maintenance("snapshot");
      await r.compact();
      const initial = await r.inspect(retired.map((p) => p.id));
      assert.ok(initial.packs.every((p) => p.unreferenced !== null));
      const head = await r.push();
      await r.maintenance("snapshot");
      const wanted = await r.packs();
      await delay(75000, undefined, { signal });
      const at = new Date().toISOString();
      await delay(75000, undefined, { signal });
      await r.push();
      await r.compact();
      await r.maintenance("snapshot");
      const afterCompaction = (await r.packs())[0];
      const before = await r.inspect(retired.map((p) => p.id));
      assert.deepEqual(
        before.packs.map((p) => p.unreferenced),
        initial.packs.map((p) => p.unreferenced),
      );
      const restored = await poll("Real PITR", async () => {
        const response = await request(`${r.api}/admin/restore`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": `dogfood-${runId}`,
          },
          body: JSON.stringify({ at }),
        });
        const body = await json(response, response.status);
        assert.ok(
          [200, 202].includes(response.status),
          `Restore HTTP ${response.status}: ${JSON.stringify(body)}`,
        );
        return {
          ready: body.status === "complete",
          value: body,
          detail: JSON.stringify(body),
        };
      });
      assert.notEqual(restored.session, restored.previous_session);
      const after = await r.inspect(retired.map((p) => p.id));
      assert.deepEqual(
        after.packs.map((p) => p.unreferenced),
        before.packs.map((p) => p.unreferenced),
      );
      assert.ok(after.sequence > before.sequence);
      assert.deepEqual(
        new Set((await r.packs()).map((p) => p.id)),
        new Set(wanted.map((p) => p.id)),
      );
      await r.maintenance("snapshot");
      const now =
        Math.max(...initial.packs.map((p) => p.unreferenced)) + 31 * DAY + 1000;
      await r.maintenance("gc", { now });
      const keys = (await listing(r.prefix)).keys;
      for (const pack of retired) {
        assert.ok(!keys.includes(pack.key));
        assert.ok(!keys.includes(pack.idxKey));
      }
      assert.ok(
        keys.includes(afterCompaction.key),
        "New retirement used an old clock",
      );
      for (const pack of wanted) assert.ok(keys.includes(pack.key));
      await r.verify(head, "restored-clone");
      console.log(
        "Dogfood PITR: new session, monotonic version, unchanged old retirement clocks, fresh retirement retained and restored clone fsck passed",
      );
    },
  );
}
