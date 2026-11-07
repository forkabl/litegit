import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  readlink,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";

const USERNAME = "litegit-e2e";
const GIT_TIMEOUT_MS = 5 * 60_000;
const MiB = 1024 * 1024;
const author = { name: "Agent E2E", email: "agent@litegit.invalid" };

export function createApiFetch(signal) {
  return function timedFetch(input, init) {
    const timeout = AbortSignal.timeout(120_000);
    const combined = AbortSignal.any([signal, timeout]);
    return input instanceof Request
      ? fetch(new Request(input, { signal: combined }))
      : fetch(input, { ...init, signal: combined });
  };
}

// Runs the Stage 2 agent API checks (docs/contract-stage2.md) through the
// TypeScript SDK, with the real git CLI for interop. Raw fetch is used only for
// malformed requests the SDK cannot express. `check`, `request`, and `redact`
// come from run.mjs; checks share state, so the first failure stops the rest.
export async function apiChecks({
  baseUrl,
  token,
  runId,
  scratch,
  check,
  request,
  redact,
  signal,
}) {
  const work = join(scratch, "api");
  const home = join(work, "home");
  const basic = `Basic ${Buffer.from(`${USERNAME}:${token}`).toString("base64")}`;
  const secrets = new Set([basic]);
  const clean = (text) => {
    let result = redact(String(text));
    for (const secret of secrets)
      result = result.replaceAll(secret, "[redacted]");
    return result;
  };
  let sdk;
  // Admin client; `writer` and `reader` use repository tokens where the
  // contract allows them (docs/contract-stage3.md).
  let client;
  let writer;
  let writeToken;
  let reader;
  let env;

  // Loaded lazily so `--only` runs of other suites do not need a built SDK.
  async function setup() {
    if (client) return;
    try {
      sdk = await import("../../sdks/typescript/dist/index.js");
    } catch (error) {
      throw new Error(
        `SDK not built (run: npm run build --prefix sdks/typescript): ${error.message}`,
      );
    }
    client = new sdk.Litegit({ baseUrl, token, fetch: timedFetch });
    await mkdir(join(home, "hooks"), { recursive: true });
    await writeFile(
      join(home, "gitconfig"),
      [
        "[user]",
        "\tname = Git E2E",
        "\temail = git@litegit.invalid",
        "[init]",
        "\tdefaultBranch = main",
        "[core]",
        "\tautocrlf = false",
        `\thooksPath = ${join(home, "hooks")}`,
        "[advice]",
        "\tdetachedHead = false",
        "[transfer]",
        "\tfsckObjects = true",
        "[gc]",
        "\tauto = 0",
        "[commit]",
        "\tgpgSign = false",
        "",
      ].join("\n"),
    );
    const askpass = join(home, "askpass.sh");
    await writeFile(
      askpass,
      [
        "#!/bin/sh",
        'case "$1" in',
        `  Username*) echo ${USERNAME} ;;`,
        '  *) printf "%s\\n" "$LITEGIT_E2E_PASSWORD" ;;',
        "esac",
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    env = {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: askpass,
      LITEGIT_E2E_PASSWORD: token,
      LANG: "C",
      LC_ALL: "C",
    };
    for (const name of ["TMPDIR", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"])
      if (process.env[name]) env[name] = process.env[name];
  }

  const timedFetch = createApiFetch(signal);

  function git(args, { cwd = work, allowFailure = false } = {}) {
    return new Promise((resolveRun, reject) => {
      const child = spawn("git", args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        signal: AbortSignal.any([signal, AbortSignal.timeout(GIT_TIMEOUT_MS)]),
      });
      const stdout = [];
      const stderr = [];
      child.stdout.on("data", (chunk) => stdout.push(chunk));
      child.stderr.on("data", (chunk) => stderr.push(chunk));
      child.on("error", (error) =>
        reject(new Error(clean(`git ${args.join(" ")}: ${error.message}`))),
      );
      child.on("close", (code, exitSignal) => {
        const result = {
          code,
          stdout: Buffer.concat(stdout).toString(),
          stderr: clean(Buffer.concat(stderr).toString()),
        };
        if (code === 0 || (allowFailure && code !== null)) resolveRun(result);
        else
          reject(
            new Error(
              clean(
                `git ${args.join(" ")} (in ${cwd}) exited ${code ?? exitSignal}\n${result.stderr.slice(-4000)}`,
              ),
            ),
          );
      });
    });
  }

  const gitText = async (args, options) =>
    (await git(args, options)).stdout.trim();

  // Runs an SDK call that must fail and returns the typed error.
  async function rejects(promise, status, label) {
    const allowed = Array.isArray(status) ? status : [status];
    try {
      const value = await promise;
      assert.fail(
        `${label}: expected HTTP ${status}, got success ${summarize(value)}`,
      );
    } catch (error) {
      if (error instanceof assert.AssertionError) throw error;
      if (!(error instanceof sdk.LitegitError)) {
        const cause = error.cause?.code ?? error.cause?.message;
        throw new Error(
          clean(`${label}: ${error.message}${cause ? ` (${cause})` : ""}`),
        );
      }
      assert.ok(
        allowed.includes(error.status),
        `${label}: expected HTTP ${allowed.join(" or ")}, got ${error.status} ${clean(JSON.stringify(error.body)).slice(0, 300)}`,
      );
      return error;
    }
  }

  function summarize(value) {
    const shown =
      value?.bytes instanceof Uint8Array
        ? { ...value, bytes: `${value.bytes.length} bytes` }
        : value;
    return clean(JSON.stringify(shown)).slice(0, 300);
  }

  async function headOf(repo, branch = "main") {
    const refs = await reader.refs(repo);
    return (
      refs.refs.find((ref) => ref.name === `refs/heads/${branch}`)?.oid ?? null
    );
  }

  async function fsck(dir) {
    await git(
      ["fsck", "--full", "--strict", "--no-progress", "--no-dangling"],
      {
        cwd: dir,
      },
    );
  }

  const key = (label) => `e2e-${label}-${randomBytes(6).toString("hex")}`;
  const repoId = (name) => {
    const id = `e2e-${runId}-${name}`;
    assert.match(id, /^[a-z0-9-]{1,64}$/, `Invalid test repo ID ${id}`);
    return id;
  };
  const putChange = (path, content, executable) => ({
    op: "put",
    path,
    content,
    ...(executable === undefined ? {} : { executable }),
  });

  // Every check sets up lazily, so name filters can select any subset.
  const apiCheck = (name, run) =>
    check(name, async (context) => {
      await setup();
      await run(context);
    });

  const repo = repoId("api");
  const files = {
    "README.md": Buffer.from("# Agent commit\n"),
    "nested/deep/path/data.txt": Buffer.from("nested content\n"),
    "bin/run.sh": Buffer.from("#!/bin/sh\necho api\n"),
    "assets/random.bin": randomBytes(64 * 1024),
  };
  const message = "Initial commit from the API\n\nWith a body line.";
  let first;
  let remoteUrl;
  const clone = join(work, "clone");

  await apiCheck("API: auth failures and unknown repo", async () => {
    const anonymous = new sdk.Litegit({
      baseUrl,
      token: `wrong-${randomBytes(16).toString("hex")}`,
      fetch: timedFetch,
    });
    const missing = repoId("missing");
    for (const [label, call] of [
      ["create", () => anonymous.createRepo(missing)],
      ["refs", () => anonymous.refs(missing)],
      ["file", () => anonymous.readFile(missing, { ref: "main", path: "a" })],
      [
        "commit",
        () =>
          anonymous.commit(missing, {
            idempotencyKey: key("auth"),
            branch: "main",
            expectedHead: null,
            message: "x",
            author,
            changes: [putChange("a", "a")],
          }),
      ],
      ["operation", () => anonymous.operation(missing, key("auth"))],
    ]) {
      const error = await rejects(call(), 401, `${label} with wrong token`);
      assert.equal(typeof error.code, "string", `${label}: JSON error code`);
    }
    for (const [label, call] of [
      ["get", () => client.getRepo(missing)],
      ["refs", () => client.refs(missing)],
      ["file", () => client.readFile(missing, { ref: "main", path: "a" })],
      ["operation", () => client.operation(missing, key("missing"))],
    ])
      await rejects(call(), 404, `${label} on unknown repo`);
  });

  await apiCheck("API: create repo and repository tokens", async () => {
    const created = await client.createRepo(repo);
    remoteUrl = created.remote_url;
    assert.equal(remoteUrl, new URL(`/${repo}.git`, baseUrl).href);
    const write = await client.createToken(repo, { access: "write" });
    const read = await client.createToken(repo, {
      access: "read",
      expiresAt: new Date(Date.now() + 60 * 60_000),
    });
    for (const created of [write, read]) {
      secrets.add(created.token);
      assert.match(created.token, /^lgt_[0-9a-f]{16}_/);
    }
    const listed = await client.listTokens(repo);
    assert.deepEqual(
      listed.map((t) => t.id).sort(),
      [write.id, read.id].sort(),
    );
    assert.ok(!JSON.stringify(listed).includes("lgt_"), "list leaks a secret");
    writeToken = write.token;
    writer = new sdk.Litegit({
      baseUrl,
      token: write.token,
      fetch: timedFetch,
    });
    reader = new sdk.Litegit({ baseUrl, token: read.token, fetch: timedFetch });
    assert.equal((await reader.getRepo(repo)).id, repo);
    await rejects(
      reader.listTokens(repo),
      403,
      "token management with a read token",
    );
    await rejects(
      writer.createRepo(repoId("by-token")),
      401,
      "create repo with a token",
    );
    // Git interop pushes as the write token.
    env.LITEGIT_E2E_PASSWORD = write.token;
  });

  await apiCheck("API: read token cannot commit (403 or 401)", async () => {
    const before = await git(["ls-remote", remoteUrl]);
    const error = await rejects(
      reader.commit(repo, {
        idempotencyKey: key("read-only"),
        branch: "main",
        expectedHead: null,
        message: "Should be denied",
        author,
        changes: [putChange("denied.txt", "denied")],
      }),
      [403, 401],
      "commit with a read token",
    );
    assert.equal(typeof error.code, "string");
    assert.equal((await git(["ls-remote", remoteUrl])).stdout, before.stdout);
  });

  await apiCheck(
    "API: ref_prefixes limit API commits (403 ref_forbidden)",
    async () => {
      // A separate repository keeps the main repository's refs exact.
      const scoped = repoId("prefix");
      await client.createRepo(scoped);
      const limited = await client.createToken(scoped, {
        access: "write",
        refPrefixes: ["refs/heads/agent/"],
      });
      secrets.add(limited.token);
      const agent = new sdk.Litegit({
        baseUrl,
        token: limited.token,
        fetch: timedFetch,
      });
      const commitTo = (branch) =>
        agent.commit(scoped, {
          idempotencyKey: key(`prefix-${branch.replaceAll("/", "-")}`),
          branch,
          expectedHead: null,
          message: `Limited token commit to ${branch}`,
          author,
          changes: [putChange("agent.txt", branch)],
        });
      const error = await rejects(
        commitTo("main"),
        403,
        "commit outside ref_prefixes",
      );
      assert.equal(error.code, "ref_forbidden");
      const allowed = await commitTo("agent/work");
      assert.equal(allowed.branch, "agent/work");
      assert.deepEqual(allowed.parents, []);
      const refs = await agent.refs(scoped);
      assert.deepEqual(
        refs.refs.map((ref) => ref.name),
        ["refs/heads/agent/work"],
        "only the agent branch exists",
      );
    },
  );

  await apiCheck("API: commit to empty repo, git clone matches", async () => {
    const before = Date.now();
    first = await writer.commit(repo, {
      idempotencyKey: key("initial"),
      branch: "main",
      expectedHead: null,
      message,
      author,
      changes: Object.entries(files).map(([path, bytes]) =>
        putChange(path, bytes, path === "bin/run.sh" ? true : undefined),
      ),
    });
    assert.match(first.commit, /^[0-9a-f]{40}$/);
    assert.match(first.tree, /^[0-9a-f]{40}$/);
    assert.equal(first.branch, "main");
    assert.deepEqual(first.parents, []);
    assert.equal(typeof first.operation_id, "string");
    await git(["clone", "-q", remoteUrl, clone]);
    assert.equal(
      await gitText(["rev-parse", "HEAD"], { cwd: clone }),
      first.commit,
    );
    assert.equal(
      await gitText(["rev-parse", "HEAD^{tree}"], { cwd: clone }),
      first.tree,
    );
    for (const [path, bytes] of Object.entries(files))
      assert.deepEqual(await readFile(join(clone, path)), bytes, path);
    assert.ok(
      (await lstat(join(clone, "bin/run.sh"))).mode & 0o100,
      "bin/run.sh executable",
    );
    assert.match(
      await gitText(["ls-tree", "HEAD", "bin/run.sh"], { cwd: clone }),
      /^100755 blob /,
    );
    const [an, ae, cn, ce, at, ...body] = (
      await gitText(["log", "-1", "--format=%an%n%ae%n%cn%n%ce%n%aI%n%B"], {
        cwd: clone,
      })
    ).split("\n");
    assert.deepEqual(
      [an, ae, cn, ce],
      [author.name, author.email, author.name, author.email],
    );
    assert.equal(body.join("\n").trim(), message);
    assert.match(at, /(\+00:00|Z)$/, `author time ${at} is not UTC`);
    const skew = Math.abs(Date.parse(at) - before);
    assert.ok(
      skew < 10 * 60_000,
      `author time ${at} is ${skew} ms from local time`,
    );
    await fsck(clone);
  });

  let pushed;
  let older;
  await apiCheck("API: read refs and files", async () => {
    await symlink("nested/deep/path/data.txt", join(clone, "link"));
    await writeFile(join(clone, "pushed.txt"), "pushed by git\n");
    await git(["add", "-A"], { cwd: clone });
    await git(["commit", "-q", "-m", "Add symlink via git"], { cwd: clone });
    await git(["push", "-q", "origin", "main"], { cwd: clone });
    await git(["push", "-q", "origin", "main:feature"], { cwd: clone });
    pushed = await gitText(["rev-parse", "HEAD"], { cwd: clone });
    older = first.commit;
    const refs = await reader.refs(repo);
    assert.equal(refs.head, "refs/heads/main");
    assert.deepEqual(
      Object.fromEntries(refs.refs.map((ref) => [ref.name, ref.oid])),
      { "refs/heads/main": pushed, "refs/heads/feature": pushed },
    );
    const blob = (rev, path) =>
      gitText(["rev-parse", `${rev}:${path}`], { cwd: clone });
    for (const [ref, path, mode, bytes, commit] of [
      [
        "main",
        "nested/deep/path/data.txt",
        "100644",
        files["nested/deep/path/data.txt"],
        pushed,
      ],
      ["main", "bin/run.sh", "100755", files["bin/run.sh"], pushed],
      [
        "main",
        "assets/random.bin",
        "100644",
        files["assets/random.bin"],
        pushed,
      ],
      [
        "main",
        "link",
        "120000",
        Buffer.from("nested/deep/path/data.txt"),
        pushed,
      ],
      [
        "refs/heads/feature",
        "pushed.txt",
        "100644",
        Buffer.from("pushed by git\n"),
        pushed,
      ],
      [older, "README.md", "100644", files["README.md"], older],
    ]) {
      const label = `${ref}:${path}`;
      const file = await reader.readFile(repo, { ref, path });
      assert.deepEqual(Buffer.from(file.bytes), bytes, `${label} bytes`);
      assert.equal(file.mode, mode, `${label} mode`);
      assert.equal(file.commit, commit, `${label} commit`);
      assert.equal(file.blob, await blob(commit, path), `${label} blob`);
    }
    const response = await request(
      `/api/v1/repos/${repo}/files?ref=main&path=README.md`,
    );
    assert.equal(response.status, 200);
    assert.match(
      response.headers.get("content-type") ?? "",
      /^application\/octet-stream/,
    );
    await response.body?.cancel();
    for (const [ref, path] of [
      [older, "pushed.txt"],
      ["main", "missing.txt"],
      ["no-such-branch", "README.md"],
      ["0".repeat(40), "README.md"],
    ]) {
      const error = await rejects(
        reader.readFile(repo, { ref, path }),
        404,
        `${ref}:${path}`,
      );
      assert.equal(error.code, "not_found", `${ref}:${path} error code`);
    }
    await rejects(
      reader.readFile(repo, { ref: "main", path: "../README.md" }),
      400,
      "invalid read path",
    );
  });

  const commitOn = (expectedHead, changes, idempotencyKey = key("commit")) =>
    writer.commit(repo, {
      idempotencyKey,
      branch: "main",
      expectedHead,
      message: `API change ${idempotencyKey}`,
      author,
      changes,
    });

  await apiCheck("API: stale expected_head is 409, ref unchanged", async () => {
    for (const expectedHead of [older, null]) {
      const error = await rejects(
        commitOn(expectedHead, [putChange("stale.txt", "stale")]),
        409,
        `expected_head ${expectedHead}`,
      );
      assert.ok(error instanceof sdk.ConflictError, "ConflictError type");
      assert.equal(error.code, "conflict");
      assert.equal(error.currentHead, pushed);
      assert.equal(await headOf(repo), pushed, "ref changed after 409");
    }
  });

  let head = pushed;
  await apiCheck("API: concurrent commits, exactly one 201", async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 4 }, (_, i) =>
        commitOn(head, [putChange(`race/${i}.txt`, `race ${i}`)]),
      ),
    );
    const winners = results.filter((result) => result.status === "fulfilled");
    assert.equal(
      winners.length,
      1,
      `Expected one 201: ${results.map((result) => (result.status === "fulfilled" ? "201" : `${result.reason.status ?? result.reason.message}`)).join(", ")}`,
    );
    for (const result of results)
      if (result.status === "rejected") {
        assert.ok(
          result.reason instanceof sdk.ConflictError,
          `Loser: ${result.reason.message}`,
        );
        assert.equal(result.reason.currentHead, winners[0].value.commit);
      }
    head = winners[0].value.commit;
    assert.deepEqual(winners[0].value.parents, [pushed]);
    assert.equal(await headOf(repo), head);
  });

  await apiCheck("API: idempotent replay, 422 reuse, operations", async () => {
    const idempotencyKey = key("replay");
    const changes = [putChange("replay.txt", "once")];
    const original = await commitOn(head, changes, idempotencyKey);
    head = original.commit;
    const replay = await commitOn(original.parents[0], changes, idempotencyKey);
    assert.deepEqual(replay, original, "replay differs from original");
    assert.equal(
      await headOf(repo),
      original.commit,
      "replay created a commit",
    );
    // Replays still return the original after the branch has moved on.
    head = (await commitOn(head, [putChange("after.txt", "after")])).commit;
    assert.deepEqual(
      await commitOn(original.parents[0], changes, idempotencyKey),
      original,
      "replay after branch moved",
    );
    const reused = await rejects(
      commitOn(
        original.parents[0],
        [putChange("replay.txt", "different")],
        idempotencyKey,
      ),
      422,
      "same key, different body",
    );
    assert.ok(reused instanceof sdk.IdempotencyKeyReusedError);
    assert.equal(reused.code, "idempotency_key_reused");
    // Operations are scoped to the token that committed them.
    for (const other of [reader, client])
      await rejects(
        other.operation(repo, idempotencyKey),
        404,
        "operation of another token",
      );
    assert.deepEqual(await writer.operation(repo, idempotencyKey), {
      status: "committed",
      result: original,
    });
    const unknown = await rejects(
      writer.operation(repo, key("unknown")),
      404,
      "unknown key",
    );
    assert.equal(unknown.code, "not_found");
    assert.equal(await headOf(repo), head);
  });

  await apiCheck("API: delete, invalid input 400, oversized 413", async () => {
    const deleted = await commitOn(head, [
      { op: "delete", path: "pushed.txt" },
    ]);
    head = deleted.commit;
    await rejects(
      reader.readFile(repo, { ref: "main", path: "pushed.txt" }),
      404,
      "deleted file",
    );
    const invalidPaths = [
      "",
      "a//b",
      ".",
      "./a",
      "a/./b",
      "..",
      "../a",
      "a/..",
      "/a",
      "a/",
      ".git",
      ".git/config",
      "a/.GIT/b",
      "a/.Git",
      "a\u0000b",
      "a\\b",
      "x".repeat(4097),
    ];
    for (const path of invalidPaths)
      await rejects(
        commitOn(head, [putChange(path, "x")]),
        400,
        `put ${JSON.stringify(path).slice(0, 40)}`,
      );
    for (const [label, changes] of [
      ["delete missing", [{ op: "delete", path: "missing.txt" }]],
      ["duplicate put", [putChange("dup.txt", "a"), putChange("dup.txt", "b")]],
      [
        "put and delete same path",
        [putChange("README.md", "a"), { op: "delete", path: "README.md" }],
      ],
      ["parent is a file", [putChange("README.md/child.txt", "x")]],
    ])
      await rejects(commitOn(head, changes), 400, label);
    await rejects(
      commitOn(head, [putChange("too-big.bin", Buffer.alloc(8 * MiB + 1))]),
      413,
      "file over 8 MiB",
    );
    await rejects(
      commitOn(
        head,
        Array.from({ length: 4 }, (_, i) =>
          putChange(`big/${i}.bin`, Buffer.alloc(7 * MiB, i)),
        ),
      ),
      413,
      "JSON body over 32 MiB",
    );
    // Malformed requests the typed SDK cannot express.
    const body = JSON.stringify({
      branch: "main",
      expected_head: head,
      message: "raw",
      author,
      changes: [{ op: "put", path: "raw.txt", content_base64: "cmF3" }],
    });
    for (const [label, headers, payload] of [
      ["missing Idempotency-Key", {}, body],
      ["invalid Idempotency-Key", { "Idempotency-Key": "bad key!" }, body],
      [
        "Idempotency-Key over 128",
        { "Idempotency-Key": "k".repeat(129) },
        body,
      ],
      ["malformed JSON", { "Idempotency-Key": key("raw") }, "{"],
      [
        "missing changes",
        { "Idempotency-Key": key("raw") },
        JSON.stringify({
          branch: "main",
          expected_head: head,
          message: "m",
          author,
        }),
      ],
      [
        "invalid base64",
        { "Idempotency-Key": key("raw") },
        body.replace("cmF3", "***"),
      ],
    ]) {
      const response = await request(`/api/v1/repos/${repo}/commits`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: payload,
      });
      const text = await response.text();
      assert.equal(
        response.status,
        400,
        `${label}: HTTP ${response.status} ${clean(text).slice(0, 300)}`,
      );
      assert.equal(
        typeof JSON.parse(text).error,
        "string",
        `${label}: JSON error`,
      );
    }
    assert.equal(await headOf(repo), head, "rejected requests moved the ref");
    // A raw commit exposes the phase timings remote runs read.
    const timed = await request(
      `/api/v1/repos/${repo}/commits`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": key("timed"),
          Authorization: `Bearer ${writeToken}`,
        },
        body: JSON.stringify({
          branch: "main",
          expected_head: head,
          message: "Timed commit",
          author,
          changes: [
            { op: "put", path: "timed.txt", content_base64: "dGltZWQ=" },
          ],
        }),
      },
      null,
    );
    const timedText = await timed.text();
    assert.equal(timed.status, 201, clean(timedText).slice(0, 300));
    const timing = timed.headers.get("server-timing") ?? "";
    for (const phase of [
      "upload",
      "pass1",
      "pass2",
      "index-write",
      "do-commit",
    ])
      assert.match(
        timing,
        new RegExp(`${phase};dur=\\d`),
        `Server-Timing lacks ${phase}: ${timing}`,
      );
    head = JSON.parse(timedText).commit;
  });

  await apiCheck("API: git push, API commit, git fetch and push", async () => {
    await git(["fetch", "-q", "origin"], { cwd: clone });
    await git(["reset", "-q", "--hard", "origin/main"], { cwd: clone });
    await writeFile(join(clone, "from-git.txt"), "git side\n");
    await git(["add", "-A"], { cwd: clone });
    await git(["commit", "-q", "-m", "Commit from git"], { cwd: clone });
    await git(["push", "-q", "origin", "main"], { cwd: clone });
    const gitCommit = await gitText(["rev-parse", "HEAD"], { cwd: clone });
    assert.equal(await headOf(repo), gitCommit);
    const api = await commitOn(gitCommit, [
      putChange("from-api.txt", "api side\n"),
      putChange("nested/deep/path/data.txt", "edited by api\n"),
    ]);
    assert.deepEqual(api.parents, [gitCommit]);
    await git(["fetch", "-q", "origin"], { cwd: clone });
    assert.equal(
      await gitText(["rev-parse", "origin/main"], { cwd: clone }),
      api.commit,
    );
    await git(["merge", "-q", "--ff-only", "origin/main"], { cwd: clone });
    assert.equal(
      await readFile(join(clone, "from-api.txt"), "utf8"),
      "api side\n",
    );
    assert.equal(
      await readFile(join(clone, "nested/deep/path/data.txt"), "utf8"),
      "edited by api\n",
    );
    assert.equal(
      await readlink(join(clone, "link")),
      "nested/deep/path/data.txt",
    );
    await fsck(clone);
    await writeFile(join(clone, "after-api.txt"), "git on top of api\n");
    await git(["add", "-A"], { cwd: clone });
    await git(["commit", "-q", "-m", "Commit on top of API"], { cwd: clone });
    await git(["push", "-q", "origin", "main"], { cwd: clone });
    const final = await gitText(["rev-parse", "HEAD"], { cwd: clone });
    assert.equal(await headOf(repo), final);
    const fresh = join(work, "fresh");
    await mkdir(dirname(fresh), { recursive: true });
    await git(["clone", "-q", remoteUrl, fresh]);
    assert.equal(await gitText(["rev-parse", "HEAD"], { cwd: fresh }), final);
    await fsck(fresh);
  });
}
