import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
export async function healthChecks({
  request,
  baseUrl,
  monitorToken,
  adminToken,
  runId,
  check,
  target,
  signal,
  restartWorker,
  secrets,
}) {
  const repo = `e2e-${runId}-health`;
  const path = `/api/v1/health?repo=${repo}`;
  let setupDone = false;
  async function setup() {
    if (setupDone) return;
    const r = await request("/api/v1/repos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: repo }),
    });
    assert.equal(r.status, 201);
    setupDone = true;
  }
  async function report() {
    const r = await request(path, {}, monitorToken);
    const raw = await r.text();
    for (const secret of secrets)
      if (typeof secret === "string" && secret.length >= 32)
        assert.ok(!raw.includes(secret), "Health exposed a credential");
    return { response: r, value: JSON.parse(raw) };
  }
  async function fault(scenario) {
    const r = await request("/_diag/health", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repository: repo, scenario }),
    });
    assert.equal(r.status, 200);
  }
  async function ready() {
    const until = Date.now() + 15000;
    for (;;) {
      const r = await report();
      if (r.value.status === "ok") return r;
      if (Date.now() > until) throw new Error("Healthy fixture did not settle");
      await delay(100, undefined, { signal });
    }
  }
  await check(
    "Health: only the monitor bearer can read the endpoint",
    async ({ skip }) => {
      if (!monitorToken) {
        skip("MONITOR_TOKEN is needed for health checks");
        return;
      }
      for (const token of [null, "wrong-token", adminToken]) {
        const r = await request("/api/v1/health", {}, token);
        assert.equal(r.status, 401);
        const body = await r.json();
        assert.equal(body.error, "unauthorized");
        assert.ok(!("checks" in body));
      }
      for (const method of ["POST", "PUT", "DELETE", "HEAD"]) {
        const r = await request("/api/v1/health", { method }, monitorToken);
        assert.equal(r.status, 401);
        await r.body?.cancel();
      }
      const basic = await request(
        "/api/v1/health",
        {
          headers: {
            Authorization: `Basic ${Buffer.from(`x:${monitorToken}`).toString("base64")}`,
          },
        },
        null,
      );
      assert.equal(basic.status, 401);
      await basic.body?.cancel();
      for (const [route, method] of [
        ["/missing", "GET"],
        ["/api/v1/repos", "POST"],
        [`/api/v1/repos/${repo}`, "GET"],
        [`/api/v1/repos/${repo}/admin/gc`, "POST"],
        [`/api/v1/repos/${repo}/admin/status`, "GET"],
        ["/_diag/sha1", "POST"],
        [`/${repo}.git/info/refs?service=git-upload-pack`, "GET"],
      ]) {
        const r = await request(route, { method }, monitorToken);
        assert.equal(r.status, 401, route);
        await r.body?.cancel();
      }
    },
  );
  await check(
    "Health: registry, R2, DOs and snapshots report ok without secrets",
    async ({ skip }) => {
      if (!monitorToken) {
        skip("MONITOR_TOKEN is needed");
        return;
      }
      await setup();
      const { response, value } = await ready();
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      for (const code of [
        "r2_reachable",
        "registry_reachable",
        "durable_objects_reachable",
        "gc_jobs_ok",
        "compaction_jobs_ok",
      ])
        assert.ok(value.checks.some((c) => c.code === code));
      assert.ok(
        value.checks.every((c) => !c.repository || c.repository === repo),
      );
      const execution = await exec(
        process.execPath,
        ["scripts/health-check.mjs"],
        {
          env: {
            ...process.env,
            MONITOR_TOKEN: monitorToken,
            LITEGIT_HEALTH_URL: new URL(path, baseUrl()).href,
          },
        },
      );
      assert.match(execution.stdout, /health: ok/);
      assert.ok(!execution.stdout.includes(monitorToken));
    },
  );
  await check(
    "Health: degraded and failing conditions use stable codes",
    async ({ skip }) => {
      if (!monitorToken) {
        skip("MONITOR_TOKEN is needed");
        return;
      }
      await setup();
      try {
        for (const [scenario, status, code] of [
          ["job_failure", "degraded", "gc_job_failed"],
          ["mirror_error", "failing", "mirror_error"],
          ["mirror_lag", "failing", "mirror_lag_exceeded"],
          ["snapshot_stale", "failing", "snapshot_stale"],
          ["do_unreachable", "failing", "durable_objects_unreachable"],
          ["r2_unreachable", "failing", "r2_unreachable"],
        ]) {
          await fault(scenario);
          const r = await report();
          assert.equal(r.response.status, 503);
          assert.equal(r.value.status, status);
          assert.ok(r.value.checks.some((c) => c.code === code));
          if (scenario === "mirror_lag") {
            const m = r.value.checks.find((c) => c.code === code);
            assert.equal(m.metrics.ref_versions_behind, 1);
            assert.ok(m.metrics.lag_seconds > 900);
          }
        }
        await fault("job_failure");
        const { Litegit } = await import("../../sdks/typescript/dist/index.js");
        const sdk = await new Litegit({
          baseUrl: baseUrl(),
          token: monitorToken,
        }).health();
        assert.notEqual(sdk.status, "ok");
        assert.ok(
          sdk.checks.some(
            (c) => c.repository === repo && c.code === "gc_job_failed",
          ),
        );

        await assert.rejects(
          exec(process.execPath, ["scripts/health-check.mjs"], {
            env: {
              ...process.env,
              MONITOR_TOKEN: monitorToken,
              LITEGIT_HEALTH_URL: new URL(path, baseUrl()).href,
            },
          }),
          (error) => {
            assert.match(error.stdout, /degraded/);
            assert.match(error.stdout, /gc_job_failed/);
            assert.ok(!error.stdout.includes(monitorToken));
            assert.ok(!error.stderr.includes(monitorToken));
            return true;
          },
        );
      } finally {
        await fault("clear");
      }
      await ready();
    },
  );
  await check(
    "Health: timed-out DO calls fail cleanly within the report budget",
    async ({ skip }) => {
      if (!monitorToken) {
        skip("MONITOR_TOKEN is needed");
        return;
      }
      await setup();
      try {
        await fault("do_timeout");
        const start = performance.now();
        const r = await report();
        assert.equal(r.value.status, "failing");
        assert.ok(
          r.value.checks.some((c) => c.code === "durable_objects_unreachable"),
        );
        assert.ok(
          performance.now() - start < 10000,
          "Health exceeded its deadline",
        );
      } finally {
        await fault("clear");
      }
      await ready();
    },
  );
  if (target === "local")
    await check(
      "Health: absent and weak monitor secrets fail closed",
      async () => {
        for (const value of [undefined, "short"]) {
          await restartWorker({ MONITOR_TOKEN: value });
          try {
            const r = await request(
              "/api/v1/health",
              {},
              value ?? monitorToken,
            );
            assert.equal(r.status, 401);
            assert.equal((await r.json()).error, "unauthorized");
          } finally {
            await restartWorker();
          }
        }
        await ready();
      },
    );
}
