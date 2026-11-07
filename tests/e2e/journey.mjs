import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile, symlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createApiFetch } from "./api.mjs";
import { createGitHarness } from "./git.mjs";
import { interruptPush } from "./journey-push.mjs";
import { responseJson } from "./stage3.mjs";

const titles = [
  "Create repository and write token",
  "Push a new repository with Git",
  "Clone elsewhere, compare everything, fsck",
  "Push again and fetch the change",
  "Read and commit through the API and TypeScript SDK",
  "Fetch the API commits and check out their files",
  "Race Git and API updates on one head",
  "Kill a push midway; nothing becomes visible",
  "Compact, then clone from the stored pack",
];
const author = { name: "POC Agent", email: "agent@litegit.invalid" };

export async function journeyChecks(context) {
  const {
    baseUrl,
    runId,
    scratch,
    target,
    check,
    checks,
    request,
    redact,
    signal,
    s3Xml,
    xmlValues,
    waitFor,
    transcript,
    saveTranscript,
    addSecret,
  } = context;
  const id = `e2e-${runId}-journey`;
  const remote = new URL(`/${id}.git`, baseUrl).href;
  const source = join(scratch, "journey", "source");
  const clone = join(scratch, "journey", "clone");
  const state = { head: undefined, apiCommits: [] };
  let helpers;
  let writeToken;
  let tokenId;
  let completed = 0;
  const cleanJson = (response, status, label) =>
    responseJson(response, status, label, redact);
  const expectOid = (oid) => assert.match(oid, /^[0-9a-f]{40}$/);
  const apiBody = (head, path, content, message) => ({
    branch: "main",
    expected_head: head,
    message,
    author,
    changes: [
      {
        op: "put",
        path,
        content_base64: Buffer.from(content).toString("base64"),
      },
    ],
  });

  async function unavailable(response, label, skip) {
    if (response.status === 404 || response.status === 501) {
      await response.body?.cancel();
      skip(`${label} returned HTTP ${response.status}; stage not available`);
    }
  }
  async function step(number, action) {
    const title = titles[number - 1];
    console.log(`\n[${number}/9] ${title}`);
    const startedAt = new Date().toISOString();
    const observations = [];
    let result;
    try {
      result = await check(`Journey ${number}: ${title}`, async ({ skip }) =>
        action({ skip, note: (detail) => observations.push(detail) }),
      );
    } catch (error) {
      result = checks.at(-1);
      transcript.steps.push({
        ...result,
        step: number,
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        observations,
        reason: redact(error.message),
      });
      completed = number;
      console.log(`  FAIL (${result.ms} ms): ${redact(error.message)}`);
      await saveTranscript();
      throw error;
    }
    transcript.steps.push({
      ...result,
      step: number,
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      observations,
    });
    completed = number;
    console.log(
      `  ${result.result} (${result.ms} ms)${result.reason ? `: ${result.reason}` : ""}`,
    );
    for (const detail of observations)
      console.log(
        `  ${redact(typeof detail === "string" ? detail : JSON.stringify(detail))}`,
      );
    await saveTranscript();
  }
  async function syncSource() {
    await helpers.git(["fetch", "-q", "origin"], {
      cwd: source,
    });
    await helpers.git(["reset", "-q", "--hard", "origin/main"], {
      cwd: source,
    });
    state.head = await helpers.gitText(["rev-parse", "HEAD"], { cwd: source });
  }
  async function freshClone(name, options = {}) {
    const directory = join(helpers.work, name);
    const result = await helpers.git(
      ["clone", "--progress", remote, directory],
      options,
    );
    const refs = (await helpers.lsRemote(remote)).refs;
    await helpers.verifyClone(directory, refs, source);
    await helpers.assertSameWorkTree(source, directory);
    return { directory, result, refs };
  }

  console.log(`Litegit POC journey (${target}), run ${runId}`);
  try {
    await step(1, async ({ note }) => {
      const repo = await cleanJson(
        await request("/api/v1/repos", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id }),
        }),
        201,
        "create repository",
      );
      assert.equal(repo.id, id);
      assert.equal(repo.remote_url, remote);
      const created = await cleanJson(
        await request(`/api/v1/repos/${id}/tokens`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            access: "write",
            expires_at: new Date(Date.now() + 60 * 60_000).toISOString(),
          }),
        }),
        201,
        "create write token",
      );
      if (typeof created.token === "string") addSecret(created.token);
      assert.equal(typeof created.token, "string");
      assert.equal(created.access, "write");
      writeToken = created.token;
      tokenId = created.id;
      addSecret(Buffer.from(`litegit-e2e:${writeToken}`).toString("base64"));
      transcript.repository = { id, remote_url: remote, token_id: tokenId };
      helpers = await createGitHarness({
        baseUrl,
        token: writeToken,
        runId,
        scratch,
        request,
        redact,
        signal,
        workName: "journey",
      });
      note({
        repository: id,
        remote_url: remote,
        token_id: tokenId,
        access: "write",
      });
    });

    await step(2, async ({ note }) => {
      await helpers.git(["init", "-q", "-b", "main", source]);
      await helpers.git(["remote", "add", "origin", remote], { cwd: source });
      await helpers.writeFileIn(source, "README.md", "Litegit POC journey\n");
      await helpers.writeFileIn(
        source,
        "docs/nested/hello.txt",
        "hello from Git\n",
      );
      await helpers.writeFileIn(
        source,
        "assets/random.bin",
        randomBytes(256 * 1024),
      );
      await helpers.writeFileIn(
        source,
        "bin/demo.sh",
        "#!/bin/sh\necho litegit\n",
        0o755,
      );
      await helpers.writeFileIn(source, "empty.txt", "");
      await symlink("docs/nested/hello.txt", join(source, "hello-link"));
      state.head = await helpers.commitAll(
        source,
        "Start the Litegit POC journey",
      );
      await helpers.git(["tag", "-a", "journey-start", "-m", "Journey start"], {
        cwd: source,
      });
      await helpers.git(["push", "--porcelain", "origin", "main", "--tags"], {
        cwd: source,
      });
      await helpers.assertRemote(
        remote,
        await helpers.refsIn(source, "refs/heads", "refs/tags"),
        source,
      );
      note({
        commit: state.head,
        files: Object.keys(await helpers.snapshot(source)).length,
      });
    });

    await step(3, async ({ note }) => {
      await helpers.git(["clone", "-q", remote, clone]);
      const refs = (await helpers.lsRemote(remote)).refs;
      const objects = await helpers.verifyClone(clone, refs, source);
      await helpers.assertSameWorkTree(source, clone);
      note({
        commit: await helpers.gitText(["rev-parse", "HEAD"], { cwd: clone }),
        objects,
        worktree: "identical, including modes and symlink",
        fsck: "passed",
      });
    });

    await step(4, async ({ note }) => {
      const previous = state.head;
      await helpers.writeFileIn(
        source,
        "docs/nested/hello.txt",
        "second Git version\n",
      );
      await helpers.writeFileIn(
        source,
        "assets/random.bin",
        randomBytes(256 * 1024),
      );
      state.head = await helpers.commitAll(source, "Push a second Git change");
      await helpers.git(["push", "-q", "origin", "main"], { cwd: source });
      await helpers.git(["fetch", "-q", "origin"], { cwd: clone });
      await helpers.git(["merge", "-q", "--ff-only", "origin/main"], {
        cwd: clone,
      });
      assert.equal(
        await helpers.gitText(["rev-parse", "HEAD"], { cwd: clone }),
        state.head,
      );
      await helpers.verifyClone(
        clone,
        (await helpers.lsRemote(remote)).refs,
        source,
      );
      await helpers.assertSameWorkTree(source, clone);
      note({ previous, commit: state.head, fetched: true });
    });

    await step(5, async ({ note, skip }) => {
      const path = `/api/v1/repos/${id}/files?${new URLSearchParams({ ref: "main", path: "README.md" })}`;
      // Before Stage 2 is merged, unknown API routes return 403 to repo tokens.
      // Only an admin probe can distinguish that from a missing endpoint.
      const probe = await request(path);
      await unavailable(probe, "Stage 2 file API (admin probe)", skip);
      await probe.body?.cancel();
      assert.equal(probe.status, 200, "Stage 2 file API capability probe");
      const response = await request(path, {}, writeToken);
      await unavailable(response, "Stage 2 file API", skip);
      assert.equal(response.status, 200);
      assert.deepEqual(
        Buffer.from(await response.arrayBuffer()),
        await readFile(join(source, "README.md")),
      );
      assert.equal(response.headers.get("x-litegit-commit"), state.head);
      note("Read README.md through the raw API");
      const content = "Created by the JSON API\n";
      const result = await request(
        `/api/v1/repos/${id}/commits`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": `journey:${runId}:rest`,
          },
          body: JSON.stringify(
            apiBody(
              state.head,
              "agent/from-api.txt",
              content,
              "Commit through the JSON API",
            ),
          ),
        },
        writeToken,
      );
      await unavailable(result, "Stage 2 commit API", skip);
      const committed = await cleanJson(result, 201, "API commit");
      expectOid(committed.commit);
      assert.deepEqual(committed.parents, [state.head]);
      state.apiCommits.push({
        commit: committed.commit,
        path: "agent/from-api.txt",
        content,
      });
      state.head = committed.commit;
      note({ via: "API", commit: committed.commit });
      const { Litegit, LitegitError } = await import(
        "../../sdks/typescript/dist/index.js"
      );
      const sdk = new Litegit({
        baseUrl,
        token: writeToken,
        fetch: createApiFetch(signal),
      });
      try {
        const file = await sdk.readFile(id, {
          ref: "main",
          path: "agent/from-api.txt",
        });
        assert.equal(Buffer.from(file.bytes).toString(), content);
        const sdkContent = "Created by the TypeScript SDK\n";
        const sdkCommit = await sdk.commit(id, {
          branch: "main",
          expectedHead: state.head,
          idempotencyKey: `journey:${runId}:sdk`,
          message: "Commit through the TypeScript SDK",
          author,
          changes: [
            { op: "put", path: "agent/from-sdk.txt", content: sdkContent },
          ],
        });
        expectOid(sdkCommit.commit);
        assert.deepEqual(sdkCommit.parents, [state.head]);
        state.apiCommits.push({
          commit: sdkCommit.commit,
          path: "agent/from-sdk.txt",
          content: sdkContent,
        });
        state.head = sdkCommit.commit;
        note({
          via: "TypeScript SDK",
          read: "agent/from-api.txt",
          commit: sdkCommit.commit,
        });
      } catch (error) {
        if (error instanceof LitegitError && [404, 501].includes(error.status))
          skip(
            `Stage 2 SDK operation returned HTTP ${error.status}; stage not available`,
          );
        throw error;
      }
    });

    await step(6, async ({ note, skip }) => {
      if (!state.apiCommits.length)
        skip("Step 5 created no API commits because Stage 2 is unavailable");
      await helpers.git(["fetch", "-q", "origin"], { cwd: clone });
      await helpers.git(["merge", "-q", "--ff-only", "origin/main"], {
        cwd: clone,
      });
      assert.equal(
        await helpers.gitText(["rev-parse", "HEAD"], { cwd: clone }),
        state.head,
      );
      for (const change of state.apiCommits) {
        await helpers.git(["cat-file", "-e", `${change.commit}^{commit}`], {
          cwd: clone,
        });
        assert.equal(
          await readFile(join(clone, change.path), "utf8"),
          change.content,
        );
      }
      await helpers.git(
        ["fsck", "--full", "--strict", "--no-progress", "--no-dangling"],
        { cwd: clone },
      );
      await syncSource();
      await helpers.assertSameWorkTree(source, clone);
      note({
        commit: state.head,
        files: state.apiCommits.map((change) => change.path),
        fsck: "passed",
      });
    });

    await step(7, async ({ note, skip }) => {
      const probe = await request(`/api/v1/repos/${id}/commits`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": `journey:${runId}:probe`,
        },
        body: "{}",
      });
      await unavailable(probe, "Stage 2 commit API", skip);
      await cleanJson(probe, 400, "non-mutating commit capability probe");
      await syncSource();
      const base = state.head;
      await helpers.writeFileIn(source, "race/from-git.txt", "Git contender\n");
      const gitHead = await helpers.commitAll(source, "Git race contender");
      const results = await Promise.allSettled([
        helpers.git(
          [
            "push",
            `--force-with-lease=refs/heads/main:${base}`,
            "origin",
            "HEAD:refs/heads/main",
          ],
          { cwd: source, allowFailure: true },
        ),
        request(
          `/api/v1/repos/${id}/commits`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Key": `journey:${runId}:race`,
            },
            body: JSON.stringify(
              apiBody(
                base,
                "race/from-api.txt",
                "API contender\n",
                "API race contender",
              ),
            ),
          },
          writeToken,
        ),
      ]);
      for (const result of results)
        if (result.status === "rejected") throw result.reason;
      const gitResult = results[0].value;
      const apiResponse = results[1].value;
      await unavailable(apiResponse, "Stage 2 commit API during race", skip);
      assert.ok(
        [201, 409].includes(apiResponse.status),
        `Unexpected API race status ${apiResponse.status}`,
      );
      const apiResult = await apiResponse.json();
      const gitWon = gitResult.code === 0;
      const apiWon = apiResponse.status === 201;
      assert.equal(
        Number(gitWon) + Number(apiWon),
        1,
        "Exactly one Git/API update must win",
      );
      if (!gitWon)
        assert.match(
          gitResult.stderr,
          /rejected|stale info|fetch first|non-fast-forward/i,
        );
      if (!apiWon) assert.equal(apiResult.error, "conflict");
      const winner = gitWon ? gitHead : apiResult.commit;
      expectOid(winner);
      assert.equal(
        (await helpers.lsRemote(remote)).refs["refs/heads/main"],
        winner,
      );
      if (apiWon) assert.deepEqual(apiResult.parents, [base]);
      else assert.equal(apiResult.current_head, winner);
      await syncSource();
      note({
        expected_head: base,
        winner: gitWon ? "Git" : "API",
        commit: winner,
        git_exit: gitResult.code,
        api_status: apiResponse.status,
      });
    });

    await step(8, async ({ note }) => {
      await syncSource();
      const base = state.head;
      const before = (await helpers.lsRemote(remote)).refs;
      for (let i = 0; i < 2; i++)
        await helpers.writeFileIn(
          source,
          `interrupted/${i}.bin`,
          randomBytes(6 * 1024 * 1024),
        );
      const attempted = await helpers.commitAll(
        source,
        "This interrupted push must not be visible",
      );
      const stopped = await interruptPush({
        baseUrl,
        repoId: id,
        source,
        git: helpers.git,
        env: helpers.env,
        signal,
        onPaused:
          target === "local"
            ? async () => {
                await waitFor(
                  "Journey: in-flight multipart upload",
                  async () =>
                    xmlValues(
                      await s3Xml({
                        uploads: "",
                        prefix: `repos/${id}/packs/`,
                      }),
                      "UploadId",
                    ).length > 0,
                );
              }
            : undefined,
      });
      await waitFor(
        "Journey: interrupted upload cleanup",
        async () =>
          xmlValues(
            await s3Xml({ uploads: "", prefix: `repos/${id}/packs/` }),
            "UploadId",
          ).length === 0,
      );
      assert.deepEqual(
        (await helpers.lsRemote(remote)).refs,
        before,
        "Interrupted push changed refs",
      );
      await helpers.git(["reset", "-q", "--hard", base], { cwd: source });
      const verified = await freshClone("after-interruption");
      assert.equal(
        await helpers.gitText(["rev-parse", "HEAD"], {
          cwd: verified.directory,
        }),
        base,
      );
      const absent = await helpers.git(["cat-file", "-e", attempted], {
        cwd: verified.directory,
        allowFailure: true,
      });
      assert.notEqual(
        absent.code,
        0,
        "Interrupted commit is visible in the clone",
      );
      note({
        ...stopped,
        attempted_commit: attempted,
        visible_head: base,
        refs: "unchanged",
        clone: "matches and fsck passed",
      });
    });

    await step(9, async ({ note, skip }) => {
      const endpoint = `/api/v1/repos/${id}/admin/compact`;
      const deadline = Date.now() + 600_000;
      let final;
      while (!final) {
        const response = await request(endpoint, { method: "POST" });
        await unavailable(response, "Stage 4 compaction API", skip);
        const { job } = await cleanJson(response, 202, "schedule compaction");
        for (;;) {
          assert.ok(Date.now() < deadline, "Compaction timed out");
          const status = await cleanJson(
            await request(`${endpoint}?job=${job.id}`),
            200,
            "compaction status",
          );
          assert.ok(
            !["failed", "abandoned"].includes(status.job?.state),
            `Compaction ${status.job?.state}: ${status.job?.error ?? "source conflict"}`,
          );
          if (["applied", "noop"].includes(status.job?.state)) {
            if (status.packs.length === 1) {
              assert.equal(
                status.cloneReady,
                true,
                "Compaction produced no stored clone pack",
              );
              final = status;
            }
            break;
          }
          await delay(150, undefined, { signal });
        }
      }
      note({
        compaction: {
          job: final.job.id,
          state: final.job.state,
          live_packs: final.packs.length,
          metrics: final.job.result,
        },
      });
      await syncSource();
      const trace = join(helpers.work, "compact-clone-headers.log");
      const verified = await freshClone("after-compaction", {
        env: {
          ...helpers.env,
          GIT_TRACE_CURL: trace,
          GIT_TRACE_CURL_NO_DATA: "1",
          GIT_TRACE_REDACT: "1",
        },
      });
      const headers = await readFile(trace, "utf8");
      const paths = [
        ...headers.matchAll(/x-litegit-pack-source:\s*([^\s\r\n]+)/gi),
      ].map((match) => match[1].toLowerCase());
      assert.ok(
        paths.length,
        "Clone response has no X-Litegit-Pack-Source marker",
      );
      assert.equal(paths.at(-1), "clone", "Compacted clone used the generator");
      note({
        clone: "matches and fsck passed",
        stored_pack: "confirmed by X-Litegit-Pack-Source: clone",
        refs: verified.refs,
      });
    });
  } catch (error) {
    for (let number = completed + 1; number <= titles.length; number++) {
      const row = {
        step: number,
        check: `Journey ${number}: ${titles[number - 1]}`,
        result: "SKIP",
        ms: "0.0",
        reason: `Blocked by step ${completed} failure`,
      };
      transcript.steps.push(row);
      console.log(`[${number}/9] SKIP: ${row.reason}`);
    }
    throw error;
  } finally {
    if (tokenId && !signal.aborted) {
      const response = await request(`/api/v1/repos/${id}/tokens/${tokenId}`, {
        method: "DELETE",
      });
      await cleanJson(response, 204, "revoke demo write token");
      transcript.token_revoked = true;
    }
    if (state.head) transcript.final_head = state.head;
    await saveTranscript();
  }
}

// Keep environment setup/cleanup in the existing runner. A child avoids a
// top-level-await import cycle when run.mjs loads this file as a suite.
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL("./run.mjs", import.meta.url)),
      "--journey",
      ...process.argv.slice(2),
    ],
    { stdio: "inherit" },
  );
  for (const signal of ["SIGINT", "SIGTERM"])
    process.on(signal, () => child.kill(signal));
  process.exitCode = await new Promise((resolveExit, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => resolveExit(code ?? 1));
  });
}
