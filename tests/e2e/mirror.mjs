import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createGitHarness } from "./git.mjs";

export async function mirrorChecks({
  baseUrl,
  token,
  runId,
  scratch,
  check,
  request,
  redact,
  signal,
  fixture,
  mirrorUrl,
  mirrorToken,
  waitFor,
  restartWorker,
}) {
  let initialized = false,
    source,
    remote,
    id,
    api,
    h,
    target,
    initialCheckpoint,
    initialRefs;
  const json = (method, body) => ({
    method,
    headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let scopes = ["refs/heads/*", "refs/tags/*"];
  const config = () => ({ url: mirrorUrl, refs: scopes });
  async function responseJson(response, expected = 200) {
    const text = await response.text();
    assert.equal(
      response.status,
      expected,
      `Mirror API: ${redact(text.slice(0, 1000))}`,
    );
    if (response.url.includes("/api/"))
      assert.equal(response.headers.get("cache-control"), "no-store");
    assert.ok(!text.includes(mirrorToken), "Mirror credential leaked");
    assert.ok(
      !text.includes(
        Buffer.from(`x-access-token:${mirrorToken}`).toString("base64"),
      ),
      "Encoded credential leaked",
    );
    return text ? JSON.parse(text) : undefined;
  }
  async function status() {
    return responseJson(await request(api));
  }
  async function expectedRefs() {
    const refs = await responseJson(await request(`/api/v1/repos/${id}/refs`));
    return Object.fromEntries(
      refs.refs
        .filter((r) =>
          scopes.some((scope) => r.name.startsWith(scope.slice(0, -1))),
        )
        .map((r) => [r.name, r.oid]),
    );
  }
  async function mirroredRefs() {
    const refs = fixture
      ? await fixture.refs()
      : (await target.lsRemote(mirrorUrl)).refs;
    return Object.fromEntries(
      Object.entries(refs).filter(([ref]) =>
        scopes.some((scope) => ref.startsWith(scope.slice(0, -1))),
      ),
    );
  }
  async function caughtUp() {
    let last;
    await waitFor("Mirror delivery", async () => {
      last = await status();
      if (last.state !== "synced") {
        if (last.last_error)
          throw new Error(
            `Mirror ${last.last_error}; lag=${last.lag}; retry=${last.next_retry_at}`,
          );
        return false;
      }
      assert.equal(last.last_mirrored_ref_version, last.desired_ref_version);
      assert.equal(last.lag, 0);
      assert.deepEqual(await mirroredRefs(), await expectedRefs());
      return true;
    });
    return last;
  }
  async function setup(skip) {
    if (!mirrorUrl || !mirrorToken)
      skip(
        "Set E2E_MIRROR_URL and E2E_MIRROR_TOKEN for an empty throwaway target",
      );
    if (initialized) return;
    h = await createGitHarness({
      baseUrl,
      token,
      runId,
      scratch,
      request,
      redact,
      signal,
      workName: "mirror-source",
    });
    target = await createGitHarness({
      baseUrl: mirrorUrl,
      token: mirrorToken,
      runId,
      scratch,
      request,
      redact,
      signal,
      workName: "mirror-client",
      username: "x-access-token",
    });
    assert.deepEqual(
      await mirroredRefs(),
      {},
      "Mirror target must be empty and disposable",
    );
    id = h.repoId("mirror");
    api = `/api/v1/repos/${id}/mirror`;
    remote = await h.createRepoOk(id);
    source = join(h.work, "source");
    await h.git(["init", "-q", "-b", "main", source]);
    await writeFile(join(source, "README.md"), "Litegit mirror E2E\n");
    await writeFile(join(source, "data.bin"), randomBytes(128 * 1024));
    await h.commitAll(source, "Initial mirror history");
    await h.git(["branch", "feature"], { cwd: source });
    await h.git(["tag", "-a", "v1", "-m", "Annotated release"], {
      cwd: source,
    });
    await h.git(
      [
        "push",
        "-q",
        "--no-thin",
        remote,
        "refs/heads/*:refs/heads/*",
        "refs/tags/*:refs/tags/*",
      ],
      { cwd: source },
    );
    if (fixture) {
      initialCheckpoint = await responseJson(
        await request(
          `/_diag/repos/${id}/security/checkpoint`,
          json("POST", {}),
        ),
      );
      initialRefs = await expectedRefs();
    }
    initialized = true;
  }
  async function commit(message) {
    return h.commitFile(source, "changes.txt", message);
  }
  async function push() {
    await h.git(["push", "-q", "--no-thin", remote, "main"], { cwd: source });
  }
  try {
    await check(
      "Mirror: admin API, scoped configuration and credential secrecy",
      async ({ skip }) => {
        await setup(skip);
        assert.equal((await request(api, {}, null)).status, 401);
        assert.equal((await responseJson(await request(api))).enabled, false);
        const minted = await responseJson(
          await request(
            `/api/v1/repos/${id}/tokens`,
            json("POST", { access: "write" }),
          ),
          201,
        );
        assert.equal((await request(api, {}, minted.token)).status, 403);
        for (const body of [
          { url: "http://127.0.0.1:1/private.git", refs: scopes },
          { url: "https://github.com/owner/repo.git?redirect=1", refs: scopes },
          { url: "https://credential@github.com/owner/repo.git", refs: scopes },
          { url: mirrorUrl, refs: ["refs/*"] },
          { url: mirrorUrl, refs: scopes, token: "not-allowed" },
        ])
          assert.equal((await request(api, json("PUT", body))).status, 400);
        const configured = await responseJson(
          await request(api, json("PUT", config())),
        );
        assert.equal(configured.url, mirrorUrl);
        assert.deepEqual(configured.refs, scopes);
      },
    );
    await check(
      "Mirror: initial branches and annotated tags, strict clone fsck",
      async ({ skip }) => {
        await setup(skip);
        await responseJson(await request(api, json("PUT", config())));
        await caughtUp();
        const clone = join(target.work, "clone");
        await target.git(["clone", "-q", mirrorUrl, clone]);
        await target.git(["fsck", "--full", "--strict"], { cwd: clone });
        assert.equal(
          await target.gitText(["rev-parse", "v1^{}"], { cwd: clone }),
          await h.gitText(["rev-parse", "main"], { cwd: source }),
        );
        if (fixture)
          assert.ok(
            fixture.stats.chunked > 0,
            "Pack upload must stream without Content-Length",
          );
      },
    );
    await check(
      "Mirror: unselected tags are preserved, re-enable sends delete-only",
      async ({ skip }) => {
        await setup(skip);
        scopes = ["refs/heads/*"];
        await responseJson(await request(api, json("PUT", config())));
        await caughtUp();
        await h.git(["push", "-q", remote, ":refs/tags/v1"], { cwd: source });
        await caughtUp();
        assert.ok(
          (await target.lsRemote(mirrorUrl)).refs["refs/tags/v1"],
          "Unselected target tag was deleted",
        );
        scopes = ["refs/heads/*", "refs/tags/*"];
        await responseJson(await request(api, json("PUT", config())));
        await caughtUp();
        assert.equal(
          (await target.lsRemote(mirrorUrl)).refs["refs/tags/v1"],
          undefined,
        );
      },
    );
    await check("Mirror: incremental push converges", async ({ skip }) => {
      await setup(skip);
      await commit("Incremental mirror");
      await push();
      await caughtUp();
    });
    await check(
      "Mirror: force update and branch deletion",
      async ({ skip }) => {
        await setup(skip);
        await h.git(["reset", "--hard", "main~1"], { cwd: source });
        await commit("Rewritten history");
        await h.git(
          [
            "push",
            "-q",
            "--no-thin",
            "--force",
            remote,
            "main",
            ":refs/heads/feature",
          ],
          { cwd: source },
        );
        await caughtUp();
      },
    );
    await check(
      "Mirror: per-ref rejection is recorded and retries converge",
      async ({ skip }) => {
        await setup(skip);
        if (!fixture) skip("Requires the local target's ref policy control");
        await fixture.git([
          "-C",
          fixture.repo,
          "config",
          "receive.denyNonFastForwards",
          "true",
        ]);
        try {
          await h.git(["reset", "--hard", "main~1"], { cwd: source });
          await commit("Protected ref rewrite");
          await h.git(["push", "-q", "--no-thin", "--force", remote, "main"], {
            cwd: source,
          });
          await waitFor("Mirror ref rejection", async () => {
            const s = await status();
            if (s.last_error !== "mirror_ref_rejected") return false;
            assert.ok(s.lag > 0);
            assert.deepEqual(s.ref_results, [
              {
                name: "refs/heads/main",
                ok: false,
                message: "mirror_ref_rejected",
              },
            ]);
            return true;
          });
        } finally {
          await fixture.git([
            "-C",
            fixture.repo,
            "config",
            "receive.denyNonFastForwards",
            "false",
          ]);
        }
        await caughtUp();
      },
    );
    await check("Mirror: API commit triggers delivery", async ({ skip }) => {
      await setup(skip);
      const head = (await expectedRefs())["refs/heads/main"];
      await responseJson(
        await request(`/api/v1/repos/${id}/commits`, {
          ...json("POST", {
            branch: "main",
            expected_head: head,
            message: "Commit from agent API",
            author: { name: "Mirror E2E", email: "e2e@litegit.invalid" },
            changes: [
              {
                op: "put",
                path: "agent.txt",
                content_base64: Buffer.from("API mirror\n").toString("base64"),
              },
            ],
          }),
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": `mirror-${randomUUID()}`,
          },
        }),
        201,
      );
      await caughtUp();
      await h.git(["fetch", "-q", remote, "main"], { cwd: source });
      await h.git(["reset", "--hard", "FETCH_HEAD"], { cwd: source });
    });
    await check(
      "Mirror: outage retry survives Worker restart and catches up",
      async ({ skip }) => {
        await setup(skip);
        if (!fixture) skip("Requires the local target's outage control");
        await fixture.stop();
        try {
          await commit("Target outage");
          await push();
          await waitFor("Mirror unreachable status", async () => {
            const s = await status();
            if (
              !["mirror_unreachable", "mirror_target_unavailable"].includes(
                s.last_error,
              )
            )
              return false;
            assert.ok(s.lag > 0);
            assert.ok(s.next_retry_at);
            return true;
          });
          const origin = await restartWorker();
          remote = new URL(`/${id}.git`, origin).href;
          assert.ok(
            (await status()).lag > 0,
            "Pending delivery was lost on restart",
          );
        } finally {
          await fixture.start();
        }
        await caughtUp();
      },
    );
    await check(
      "Mirror: early HTTP failure cancels a streaming pack and retries",
      async ({ skip }) => {
        await setup(skip);
        if (!fixture)
          skip("Requires the local target's early response control");
        fixture.rejectNext();
        await writeFile(
          join(source, "cancel.bin"),
          randomBytes(2 * 1024 * 1024),
        );
        await h.commitAll(source, "Cancel and retry an outbound pack");
        await push();
        await waitFor("Mirror early response", async () => {
          const s = await status();
          if (s.last_error === "mirror_target_unavailable") return true;
          throw new Error(
            `Mirror state=${s.state}, error=${s.last_error}, lag=${s.lag}`,
          );
        });
        await caughtUp();
        await fixture.fsck();
      },
    );
    await check(
      "Mirror: wrong credential has a stable sanitized error",
      async ({ skip }) => {
        await setup(skip);
        if (!fixture) skip("Requires the local target's credential control");
        fixture.password(randomBytes(32).toString("hex"));
        try {
          await commit("Credential failure");
          await push();
          await waitFor("Mirror authentication failure", async () => {
            const s = await status();
            if (s.last_error !== "mirror_auth_failed") return false;
            assert.ok(s.lag > 0);
            assert.ok(s.next_retry_at);
            return true;
          });
        } finally {
          fixture.password(mirrorToken);
        }
        await caughtUp();
      },
    );
    await check(
      "Mirror: running delivery racing a push converges, one writer",
      async ({ skip }) => {
        await setup(skip);
        if (!fixture) skip("Requires the local target's response barrier");
        fixture.holdNext();
        try {
          await commit("Mirror race A");
          await push();
          await waitFor("Held mirror delivery", async () => fixture.isHeld());
          const before = await status();
          assert.equal(before.state, "running");
          await commit("Mirror race B");
          await push();
          assert.ok(
            (await status()).desired_ref_version > before.desired_ref_version,
          );
        } finally {
          fixture.release();
        }
        await caughtUp();
        assert.equal(fixture.stats.maxActive, 1);
      },
    );
    await check(
      "Mirror: restore re-delivers restored refs and preserves config",
      async ({ skip }) => {
        await setup(skip);
        if (!fixture) skip("Requires local dev checkpoint restore");
        const checkpoint = initialCheckpoint;
        const before = initialRefs;
        await commit("Will be restored away");
        await push();
        await caughtUp();
        const restoreKey = `mirror-restore-${randomUUID()}`;
        await waitFor("Mirror source restore", async () => {
          const response = await request(`/api/v1/repos/${id}/admin/restore`, {
            ...json("POST", { at: checkpoint.at }),
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Key": restoreKey,
            },
          });
          assert.ok([200, 202].includes(response.status));
          const restored = await responseJson(response, response.status);
          return restored.status === "complete";
        });
        const s = await caughtUp();
        assert.equal(s.url, mirrorUrl);
        assert.deepEqual(await mirroredRefs(), before);
        await h.git(["fetch", "-q", remote, "main"], { cwd: source });
        await h.git(["reset", "--hard", "FETCH_HEAD"], { cwd: source });
      },
    );
    await check(
      "Mirror: DELETE disables delivery without modifying the target",
      async ({ skip }) => {
        await setup(skip);
        const before = await mirroredRefs();
        await responseJson(await request(api, { method: "DELETE" }), 204);
        await commit("Mirror disabled");
        await push();
        await delay(2500, undefined, { signal });
        const disabled = await status();
        assert.equal(disabled.enabled, false);
        assert.equal(disabled.next_retry_at, null);
        assert.deepEqual(await mirroredRefs(), before);
        if (fixture) await fixture.fsck();
      },
    );
  } finally {
    if (initialized) {
      // Do not leave a failed remote run mirroring a throwaway repository.
      await request(api, { method: "DELETE" }).then(async (response) => {
        await response.body?.cancel();
        assert.equal(response.status, 204, "Mirror cleanup failed");
      });
    }
  }
  // Remote mode intentionally leaves its throwaway target's final refs for
  // inspection. Its Litegit mirror is disabled above; no real GitHub is used
  // unless the caller explicitly supplied that target.
}
