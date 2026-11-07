import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { createApiFetch } from "./api.mjs";
import { responseJson } from "./stage3.mjs";

export async function securityChecks({
  baseUrl,
  adminToken,
  signal,
  runId,
  scratch,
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
  async function token(extra = {}) {
    const created = await json(
      await request(`${path}/tokens`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ access: "write", ...extra }),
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
    "Security: malformed credentials never create Durable Objects",
    async ({ skip }) => {
      if (target !== "local")
        skip("Local storage inspection requires the local target");
      const databases = async () =>
        (await readdir(join(scratch, "state"), { recursive: true }))
          .filter(
            (name) =>
              name.includes("litegit-dev-Repository") &&
              name.endsWith(".sqlite"),
          )
          .sort();
      const before = await databases();
      for (const [i, credential] of [
        null,
        "wrong-token",
        "lgt_bad",
        `lgt_${"a".repeat(16)}_short`,
      ].entries()) {
        const unknown = `e2e-${runId}-unknown-${i}`;
        await json(
          await request(`/api/v1/repos/${unknown}`, {}, credential),
          401,
          "malformed API credential",
        );
        const auth =
          credential === null
            ? {}
            : {
                Authorization: `Basic ${Buffer.from(`user:${credential}`).toString("base64")}`,
              };
        await json(
          await request(
            `/${unknown}.git/info/refs?service=git-upload-pack`,
            { headers: auth },
            null,
          ),
          401,
          "malformed Git credential",
        );
      }
      assert.deepEqual(
        await databases(),
        before,
        "Malformed credentials created DO storage",
      );
    },
  );
  await check(
    "Security: hostile JSON is rejected before allocation",
    async () => {
      await setup();
      const cases = [
        [
          "whitespace",
          `${" ".repeat(65537)}${JSON.stringify(commitBody(null))}`,
        ],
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
      const dense = `{"unexpected":[${"{},".repeat(4_000_000).slice(0, -1)}]}`;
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
      const oversized = await json(
        await request(
          `${path}/commits`,
          {
            method: "POST",
            headers: headers(`security:${runId}:wire-limit`),
            body: " ".repeat(12 * 1024 * 1024 + 1),
          },
          writer,
        ),
        413,
        "12 MiB wire limit",
      );
      assert.equal(oversized.error, "payload_too_large");
      const literal = commitBody(null);
      literal.message = " ".repeat(65537);
      await json(
        await post(literal),
        409,
        "whitespace inside strings is content",
      );
      const compact = JSON.stringify(commitBody(null));
      await json(
        await request(
          `${path}/commits`,
          {
            method: "POST",
            headers: headers(`security:${runId}:white-boundary`),
            body: `${" ".repeat(65536)}${compact}`,
          },
          writer,
        ),
        409,
        "64 KiB whitespace boundary",
      );
      const large = commitBody(
        null,
        "concurrent.bin",
        Buffer.alloc(7 * 1024 * 1024),
      );
      for (const response of await Promise.all([post(large), post(large)]))
        await json(
          response,
          409,
          "concurrent near-limit JSON remains available",
        );
      const combined = commitBody(head);
      combined.changes = [0, 1].map((i) => ({
        op: "put",
        path: `large-${i}`,
        content_base64: Buffer.alloc(4 * 1024 * 1024 + 1024).toString("base64"),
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
      const expired = await token({
        expires_at: new Date(Date.now() - 1000).toISOString(),
      });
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
        for (const credential of [
          null,
          "wrong-token",
          "lgt_bad",
          revoked.token,
          expired.token,
          writer.slice(0, -1) + (writer.endsWith("A") ? "B" : "A"),
        ]) {
          await json(
            await request(`${path}/refs`, {}, credential),
            401,
            "restore state is not revealed to invalid credentials",
          );
          const authorization =
            credential === null
              ? {}
              : {
                  Authorization: `Basic ${Buffer.from(`user:${credential}`).toString("base64")}`,
                };
          await json(
            await request(
              `/${id}.git/info/refs?service=git-upload-pack`,
              { headers: authorization },
              null,
            ),
            401,
            "Git restore state is not revealed",
          );
        }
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
  await check(
    "Security: unavailable restore releases its fence immediately",
    async ({ skip }) => {
      if (target !== "local") skip("Real remote PITR may be available");
      const isolated = `e2e-${runId}-unavailable`;
      const api = `/api/v1/repos/${isolated}`;
      await json(
        await request("/api/v1/repos", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: isolated }),
        }),
        201,
        "create unavailable fixture",
      );
      const at = new Date(Date.now() - 1000).toISOString();
      for (const key of [
        `unscheduled:${runId}`,
        `unscheduled:${runId}`,
        `another:${runId}`,
      ]) {
        const error = await json(
          await request(`${api}/admin/restore`, {
            method: "POST",
            headers: headers(key),
            body: JSON.stringify({ at }),
          }),
          501,
          "nothing scheduled",
        );
        assert.equal(error.error, "restore_unavailable");
        assert.equal(error.status, "failed");
        await json(
          await request(api),
          200,
          "repository is immediately available",
        );
      }
    },
  );
  await check(
    "Security: history-not-ready failure releases and can retry",
    async ({ skip }) => {
      if (target !== "local") skip("Needs a dev checkpoint");
      await setup();
      const checkpoint = await json(
        await request(`/_diag/repos/${id}/security/checkpoint`, {
          method: "POST",
        }),
        200,
        "history checkpoint",
      );
      const key = `history:${runId}`;
      const restore = () =>
        request(`${path}/admin/restore`, {
          method: "POST",
          headers: headers(key),
          body: JSON.stringify({ at: checkpoint.at }),
        });
      await arm("restore_history_unavailable");
      const failed = await json(
        await restore(),
        501,
        "history not yet available",
      );
      assert.equal(failed.status, "failed");
      assert.equal(failed.scheduled, "no");
      const { Litegit } = await import("../../sdks/typescript/dist/index.js");
      const client = new Litegit({
        baseUrl: baseUrl(),
        token: adminToken,
        fetch: createApiFetch(signal),
      });
      const inspected = await client.restoreStatus(id, key);
      assert.equal(inspected.status, "failed");
      assert.equal(inspected.error, "restore_unavailable");
      await json(
        await request(`${path}/refs`, {}, writer),
        200,
        "history error released the fence",
      );
      const retried = await json(
        await restore(),
        200,
        "same-key retry when history is ready",
      );
      assert.equal(retried.status, "complete");
    },
  );
  await check(
    "Security: failed verification and absent targets can be aborted",
    async ({ skip }) => {
      if (target !== "local") skip("Needs dev checkpoint fault images");
      await setup();
      for (const scenario of ["absent", "invalid-ref"]) {
        const before = await json(
          await request(`${path}/refs`, {}, writer),
          200,
          "refs before failure",
        );
        if (scenario === "invalid-ref") await arm("restore_restart_failure");
        const checkpoint = await json(
          await request(`/_diag/repos/${id}/security/checkpoint`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ scenario }),
          }),
          200,
          "fault image",
        );
        const key = `abort:${runId}:${scenario}`;
        const restore = () =>
          request(`${path}/admin/restore`, {
            method: "POST",
            headers: headers(key),
            body: JSON.stringify({ at: checkpoint.at }),
          });
        let failed = await json(
          await restore(),
          202,
          "bad restored state remains fenced",
        );
        if (failed.error === "restart_unconfirmed")
          failed = await json(
            await restore(),
            202,
            "retry reaches the failing verification",
          );
        assert.equal(failed.error, "verification_failed");
        assert.equal(failed.scheduled, "yes");
        await json(
          await request(`${path}/refs`, {}, writer),
          503,
          "failed verification is not unfenced",
        );
        const abort = () =>
          request(
            `${path}/admin/restore?operation=${encodeURIComponent(key)}`,
            { method: "DELETE" },
          );
        let response = await abort();
        if (scenario === "invalid-ref") {
          const pendingAbort = await json(
            response,
            202,
            "failed abort restart remains fenced",
          );
          assert.equal(pendingAbort.action, "abort");
          assert.equal(pendingAbort.error, "restart_unconfirmed");
          await json(
            await request(`${path}/refs`, {}, writer),
            503,
            "pending abort never releases early",
          );
          response = await abort();
        }
        const aborted = await json(
          response,
          200,
          "abort restores known pre-restore state",
        );
        assert.equal(aborted.status, "aborted");
        assert.equal(aborted.action, "abort");
        assert.notEqual(aborted.session, aborted.previous_session);
        assert.equal(aborted.repository_exists, true);
        assert.deepEqual(
          await json(
            await request(`${path}/refs`, {}, writer),
            200,
            "serves after abort",
          ),
          before,
        );
        assert.deepEqual(
          await json(await abort(), 200, "idempotent abort"),
          aborted,
        );
        const { Litegit } = await import("../../sdks/typescript/dist/index.js");
        const client = new Litegit({
          baseUrl: baseUrl(),
          token: adminToken,
          fetch: createApiFetch(signal),
        });
        assert.deepEqual(await client.abortRestore(id, key), aborted);
        assert.equal(
          (
            await json(
              await restore(),
              409,
              "old restore cannot undo its abort",
            )
          ).error,
          "restore_aborted",
        );
      }
      const checkpoint = await json(
        await request(`/_diag/repos/${id}/security/checkpoint`, {
          method: "POST",
        }),
        200,
        "new valid checkpoint",
      );
      await json(
        await request(`${path}/admin/restore`, {
          method: "POST",
          headers: headers(`after-abort:${runId}`),
          body: JSON.stringify({ at: checkpoint.at }),
        }),
        200,
        "new restore allowed after abort",
      );
    },
  );
  await check(
    "Security: unknown scheduling stays fenced until a verified abort",
    async ({ skip }) => {
      if (target !== "local") skip("Needs dev lost-response hook");
      await setup();
      const checkpoint = await json(
        await request(`/_diag/repos/${id}/security/checkpoint`, {
          method: "POST",
        }),
        200,
        "uncertain checkpoint",
      );
      const current = (
        await json(
          await request(`${path}/refs`, {}, writer),
          200,
          "current refs",
        )
      ).refs.find((r) => r.name === "refs/heads/main").oid;
      head = (
        await json(
          await post(
            commitBody(current, "after-checkpoint.txt", "must survive abort\n"),
          ),
          201,
          "pre-restore recovery state",
        )
      ).commit;
      await arm("restore_schedule_failure");
      const key = `uncertain:${runId}`;
      const pending = await json(
        await request(`${path}/admin/restore`, {
          method: "POST",
          headers: headers(key),
          body: JSON.stringify({ at: checkpoint.at }),
        }),
        202,
        "lost schedule response",
      );
      assert.equal(pending.error, "schedule_unconfirmed");
      assert.equal(pending.scheduled, "unknown");
      await json(
        await request(`${path}/refs`, {}, writer),
        503,
        "uncertain scheduling never releases",
      );
      await restartWorker();
      await json(
        await request(`${path}/refs`, {}, writer),
        503,
        "unknown outcome remains fenced after restart",
      );
      const aborted = await json(
        await request(
          `${path}/admin/restore?operation=${encodeURIComponent(key)}`,
          { method: "DELETE" },
        ),
        200,
        "verified abort after uncertain outcome",
      );
      assert.equal(aborted.status, "aborted");
      assert.notEqual(aborted.session, aborted.previous_session);
      const refs = await json(
        await request(`${path}/refs`, {}, writer),
        200,
        "original state restored by abort",
      );
      assert.equal(
        refs.refs.find((r) => r.name === "refs/heads/main").oid,
        head,
      );
      const file = await request(
        `${path}/files?ref=main&path=after-checkpoint.txt`,
        {},
        writer,
      );
      assert.equal(file.status, 200);
      assert.equal(await file.text(), "must survive abort\n");
    },
  );
}
