import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { createApiFetch } from "./api.mjs";
import { responseJson } from "./stage3.mjs";

export async function securityChecks({
  baseUrl,
  adminToken,
  signal,
  runId,
  check,
  request,
  redact,
  waitFor,
  target,
  restartWorker,
}) {
  const id = `e2e-${runId}-security`;
  const path = `/api/v1/repos/${id}`;
  const secrets = [];
  const clean = (value) =>
    secrets.reduce(
      (text, secret) => text.replaceAll(secret, "[redacted]"),
      redact(value),
    );
  const json = (response, status, label) =>
    responseJson(response, status, label, clean);
  let ready = false,
    writer,
    head,
    sequence = 0;
  const headers = (key) => ({
    "Content-Type": "application/json",
    "Idempotency-Key": key,
  });
  const commitBody = (expected, path = "file.txt", content = "security\n") => ({
    branch: "main",
    expected_head: expected,
    message: "Security E2E",
    author: { name: "Security E2E", email: "security@litegit.invalid" },
    changes: [
      {
        op: "put",
        path,
        content_base64: Buffer.from(content).toString("base64"),
      },
    ],
  });
  const post = (body, key = `security:${runId}:${sequence++}`) =>
    request(
      `${path}/commits`,
      { method: "POST", headers: headers(key), body: JSON.stringify(body) },
      writer,
    );
  const arm = (name) =>
    request(`/_diag/repos/${id}/faults/${name}`, { method: "POST" }).then((r) =>
      json(r, 200, `arm ${name}`),
    );
  const state = () =>
    request(`/_diag/repos/${id}/security`).then((r) =>
      json(r, 200, "security state"),
    );
  const barrier = (name) =>
    waitFor(`Security barrier ${name}`, async () =>
      (await state()).barriers.includes(name),
    );
  async function token() {
    const created = await json(
      await request(`${path}/tokens`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: '{"access":"write"}',
      }),
      201,
      "create token",
    );
    secrets.push(created.token);
    return created;
  }
  async function setup() {
    if (ready) return;
    await json(
      await request("/api/v1/repos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      }),
      201,
      "create security repository",
    );
    writer = (await token()).token;
    head = (
      await json(await post(commitBody(null)), 201, "initial security commit")
    ).commit;
    ready = true;
  }
  await check(
    "Security: hostile JSON is rejected before allocation",
    async () => {
      await setup();
      const cases = [
        ["change count", `{"changes":[${"{},".repeat(200_000).slice(0, -1)}]}`],
        ["nesting", `{"changes":${"[".repeat(100)}0${"]".repeat(100)}}`],
        [
          "string length",
          JSON.stringify({ message: "x".repeat(1024 * 1024 + 1) }),
        ],
        [
          "node count",
          `{"changes":[${Array(100)
            .fill(`[${Array(100).fill('{"x":0}').join(",")}]`)
            .join(",")}]}`,
        ],
      ];
      for (const [label, body] of cases) {
        const result = await json(
          await request(
            `${path}/commits`,
            {
              method: "POST",
              headers: headers(
                `security:${runId}:${label.replaceAll(" ", "-")}`,
              ),
              body,
            },
            writer,
          ),
          413,
          label,
        );
        assert.equal(result.error, "json_limit_exceeded", label);
      }
      const dense = `{"unexpected":[${"{},".repeat(5_000_000).slice(0, -1)}]}`;
      assert.equal(
        (
          await json(
            await request(
              `${path}/commits`,
              {
                method: "POST",
                headers: headers(`security:${runId}:dense`),
                body: dense,
              },
              writer,
            ),
            400,
            "dense unknown field",
          )
        ).error,
        "invalid_request",
      );
      const combined = commitBody(head);
      combined.changes = [0, 1].map((i) => ({
        op: "put",
        path: `large-${i}`,
        content_base64: Buffer.alloc(5 * 1024 * 1024).toString("base64"),
      }));
      assert.equal(
        (await json(await post(combined), 413, "decoded aggregate budget"))
          .error,
        "json_limit_exceeded",
      );
      for (const [url, body] of [
        ["/api/v1/repos", { id: `${id}-bad`, unknown: 0 }],
        [`${path}/tokens`, { access: "write", unknown: 0 }],
        [`${path}/admin/compact`, { mode: "all", unknown: 0 }],
        [`${path}/admin/restore`, { at: new Date().toISOString(), unknown: 0 }],
        [`${path}/admin/rebuild-objects`, { unknown: 0 }],
      ]) {
        const response = await request(url, {
          method: "POST",
          headers: headers(`security:${runId}:unknown`),
          body: JSON.stringify(body),
        });
        assert.equal(response.headers.get("cache-control"), "no-store");
        await json(response, 400, `unknown field ${url}`);
      }
      for (const body of [
        '{"branch":"main","branch":"other"}',
        '{"changes":[}',
        Buffer.from([123, 34, 255, 34, 58, 48, 125]),
        Buffer.from([123, 34, 98, 114, 97, 110, 99, 104, 34, 58, 255, 125]),
      ])
        await json(
          await request(
            `${path}/commits`,
            {
              method: "POST",
              headers: headers(`security:${runId}:bad-json`),
              body,
            },
            writer,
          ),
          400,
          "malformed JSON",
        );
      const response = await request(path, {}, writer);
      assert.equal(response.headers.get("cache-control"), "no-store");
      await json(response, 200, "repository remains available");
    },
  );

  await check(
    "Security: concurrent duplicate commits replay or reject key reuse",
    async ({ skip }) => {
      if (target !== "local")
        skip("Deterministic barriers require local dev hooks");
      await setup();
      for (const different of [false, true]) {
        const key = `security:${runId}:duplicate:${different}`;
        const firstBody = commitBody(
          head,
          `duplicate-${different}.txt`,
          "first\n",
        );
        await arm("api_pause_after_preflight");
        const first = post(firstBody, key);
        await barrier("api");
        try {
          const secondBody = different
            ? commitBody(head, "different.txt", "second\n")
            : firstBody;
          const second = await json(
            await post(secondBody, key),
            201,
            "concurrent winner",
          );
          head = second.commit;
          await arm("api_release");
          const replay = await json(
            await first,
            different ? 422 : 201,
            "paused duplicate",
          );
          if (different) assert.equal(replay.error, "idempotency_key_reused");
          else assert.deepEqual(replay, second);
          assert.equal(
            (
              await json(
                await request(`${path}/refs`, {}, writer),
                200,
                "duplicate refs",
              )
            ).refs.find((r) => r.name === "refs/heads/main").oid,
            head,
          );
        } finally {
          if ((await state()).barriers.includes("api"))
            await arm("api_release");
          await first.catch(() => {});
        }
      }
    },
  );

  await check(
    "Security: restore stays fenced on restart failure and preserves tokens",
    async ({ skip }) => {
      if (target !== "local")
        skip("Local PITR simulation; Stage3 exercises real remote recovery");
      await setup();
      const revoked = await token();
      const checkpoint = await json(
        await request(`/_diag/repos/${id}/security/checkpoint`, {
          method: "POST",
        }),
        200,
        "restore checkpoint",
      );
      const checkpointHead = head;
      await json(
        await request(`${path}/tokens/${revoked.id}`, { method: "DELETE" }),
        204,
        "revoke before restore",
      );
      const fresh = await token();
      head = (
        await json(
          await post(commitBody(head, "later.txt", "after checkpoint\n")),
          201,
          "post-checkpoint write",
        )
      ).commit;
      const before = await state();
      await arm("api_pause_after_preflight");
      const apiInFlight = post(commitBody(head, "inflight-api.txt"));
      await barrier("api");
      await arm("push_pause_before_commit");
      const command = `${head} ${"0".repeat(40)} refs/heads/main\0report-status\n`;
      const gitBody = Buffer.concat([
        Buffer.from(
          (Buffer.byteLength(command) + 4).toString(16).padStart(4, "0"),
        ),
        Buffer.from(command),
        Buffer.from("0000"),
      ]);
      const basic = `Basic ${Buffer.from(`e2e:${writer}`).toString("base64")}`;
      const gitInFlight = request(
        `/${id}.git/git-receive-pack`,
        {
          method: "POST",
          headers: {
            Authorization: basic,
            "Content-Type": "application/x-git-receive-pack-request",
          },
          body: gitBody,
        },
        null,
      );
      await barrier("push");
      // Hold a request body after authorization/generation capture. It will
      // finish only after recovery, to exercise the stale-generation guard.
      await arm("api_mark_before_body");
      const lateBody = JSON.stringify(
        commitBody(checkpointHead, "late-body.txt"),
      );
      const late = httpRequest(new URL(`${path}/commits`, baseUrl()), {
        method: "POST",
        headers: {
          ...headers(`security:${runId}:late-body`),
          Authorization: `Bearer ${writer}`,
        },
        signal: AbortSignal.timeout(60000),
      });
      const lateResponse = new Promise((resolve, reject) => {
        late.once("error", reject);
        late.once("response", (response) => {
          const chunks = [];
          response.on("data", (chunk) => chunks.push(chunk));
          response.on("end", () =>
            resolve({
              status: response.statusCode,
              body: JSON.parse(Buffer.concat(chunks).toString()),
            }),
          );
        });
      });
      lateResponse.catch(() => {});
      late.write(lateBody.slice(0, 20));
      await barrier("body");
      const key = `security:${runId}:restore`;
      const restore = () =>
        request(`${path}/admin/restore`, {
          method: "POST",
          headers: headers(key),
          body: JSON.stringify({ at: checkpoint.at }),
        });
      try {
        await arm("restore_restart_failure");
        const pending = await json(
          await restore(),
          202,
          "restart failure is pending",
        );
        assert.equal(pending.error, "restart_unconfirmed");
        assert.equal(pending.previous_session, before.session);
        for (const response of await Promise.all([apiInFlight, gitInFlight]))
          assert.equal(
            (await json(response, 503, "already-authorized write fenced"))
              .error,
            "restore_in_progress",
          );
        for (const [url, method, credential] of [
          [path, "GET", writer],
          [`${path}/refs`, "GET", fresh.token],
          [`${path}/files?ref=main&path=file.txt`, "GET", writer],
          [`${path}/operations/missing`, "GET", writer],
          [`${path}/commits`, "POST", writer],
          [`${path}/tokens`, "POST", undefined],
          [`${path}/tokens/${fresh.id}`, "DELETE", undefined],
          [`${path}/admin/rebuild-objects`, "POST", undefined],
          [`${path}/admin/compact`, "POST", undefined],
          [`${path}/refs`, "GET", null],
          [`/_diag/repos/${id}/security`, "GET", undefined],
        ])
          assert.equal(
            (
              await json(
                await request(url, { method }, credential),
                503,
                `fenced ${method} ${url}`,
              )
            ).error,
            "restore_in_progress",
          );
        await json(
          await request(
            `/${id}.git/info/refs?service=git-upload-pack`,
            { headers: { Authorization: basic } },
            null,
          ),
          503,
          "Git reads fenced",
        );
        const status = await json(
          await request(
            `${path}/admin/restore?operation=${encodeURIComponent(key)}`,
          ),
          202,
          "pending restore status",
        );
        assert.equal(status.operation_id, pending.operation_id);
        // A natural new session must also bootstrap the fence. The local test
        // checkpoint is applied there, like prepared PITR on a real restart.
        // Keep the open HTTP body alive: restarting Wrangler would cancel it.
        const complete = await json(
          await restore(),
          200,
          "retry completes restore",
        );
        assert.notEqual(complete.session, complete.previous_session);
        assert.equal(complete.operation_id, pending.operation_id);
        assert.equal(
          complete.refs.find((r) => r.name === "refs/heads/main").oid,
          checkpointHead,
        );
        late.end(lateBody.slice(20));
        const stale = await lateResponse;
        assert.equal(
          stale.status,
          503,
          "old grant cannot commit after the fence clears",
        );
        assert.equal(stale.body.error, "restore_in_progress");
        assert.deepEqual(
          await json(await restore(), 200, "idempotent restore replay"),
          complete,
        );
        await restartWorker();
        await json(
          await request(`${path}/refs`, {}, revoked.token),
          401,
          "restored legacy row cannot revive token",
        );
        await json(
          await request(`${path}/refs`, {}, fresh.token),
          200,
          "post-checkpoint token survives restore",
        );
        await json(
          await request(`${path}/files?ref=main&path=later.txt`, {}, writer),
          404,
          "later file rolled back",
        );
        const restored = await json(
          await request(`${path}/refs`, {}, writer),
          200,
          "restored refs",
        );
        assert.equal(
          restored.refs.find((r) => r.name === "refs/heads/main").oid,
          checkpointHead,
        );
        head = checkpointHead;
      } finally {
        late.destroy();
        await lateResponse.catch(() => {});
        await Promise.allSettled([apiInFlight, gitInFlight]);
      }
    },
  );
  await check(
    "Security: pending restore fence survives a Worker restart",
    async ({ skip }) => {
      if (target !== "local") skip("Needs local restart and dev checkpoint");
      await setup();
      const checkpoint = await json(
        await request(`/_diag/repos/${id}/security/checkpoint`, {
          method: "POST",
        }),
        200,
        "persistent fence checkpoint",
      );
      await arm("restore_restart_failure");
      const key = `security:${runId}:restart-worker`;
      const { Litegit } = await import("../../sdks/typescript/dist/index.js");
      const client = () =>
        new Litegit({
          baseUrl: baseUrl(),
          token: adminToken,
          fetch: createApiFetch(signal),
        });
      const restore = () => client().restore(id, checkpoint.at, key);
      const pending = await restore();
      assert.equal(pending.status, "pending");
      assert.equal(pending.error, "restart_unconfirmed");
      assert.deepEqual(await client().restoreStatus(id, key), pending);
      await restartWorker();
      assert.equal(
        (
          await json(
            await request(`${path}/refs`, {}, writer),
            503,
            "constructor learned persistent fence",
          )
        ).error,
        "restore_in_progress",
      );
      const complete = await restore();
      assert.equal(complete.status, "complete");
      assert.equal(complete.operation_id, pending.operation_id);
      assert.notEqual(complete.session, pending.previous_session);
      await json(
        await request(`${path}/refs`, {}, writer),
        200,
        "fence released after verification",
      );
    },
  );
}
