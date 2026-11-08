import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";

const USERNAME = "litegit-e2e";
const MAX_CORPUS_PACK_BYTES = 95 * 1024 * 1024;
const GIT_TIMEOUT_MS = 10 * 60_000;
const RACE_CONTENDERS = 4;

const sha256 = (input) => createHash("sha256").update(input).digest("hex");

// Shared real-Git setup and assertions for the Git suite and POC journey.
export async function createGitHarness({
  baseUrl,
  token,
  runId,
  scratch,
  request,
  redact,
  signal,
  workName = "git",
  username = USERNAME,
}) {
  assert.match(username, /^[A-Za-z0-9_-]+$/);
  const work = join(scratch, workName);
  const home = join(work, "home");
  await mkdir(join(home, "hooks"), { recursive: true });
  const basic = `Basic ${Buffer.from(`${username}:${token}`).toString("base64")}`;
  const clean = (text) => redact(String(text).replaceAll(basic, "[redacted]"));

  // Git reads only this file; system, user, and XDG config are excluded.
  await writeFile(
    join(home, "gitconfig"),
    [
      "[user]",
      "\tname = Litegit E2E",
      "\temail = e2e@litegit.invalid",
      "[init]",
      "\tdefaultBranch = main",
      "[core]",
      "\tautocrlf = false",
      "\tfsmonitor = false",
      `\thooksPath = ${join(home, "hooks")}`,
      "[advice]",
      "\tdetachedHead = false",
      "[transfer]",
      "\tfsckObjects = true",
      "[gc]",
      "\tauto = 0",
      "[maintenance]",
      "\tauto = false",
      "[commit]",
      "\tgpgSign = false",
      "[tag]",
      "\tgpgSign = false",
      "",
    ].join("\n"),
  );
  // The password reaches Git only through this script's environment.
  const askpass = join(home, "askpass.sh");
  await writeFile(
    askpass,
    [
      "#!/bin/sh",
      'case "$1" in',
      `  Username*) echo ${username} ;;`,
      '  *) printf "%s\\n" "$LITEGIT_E2E_PASSWORD" ;;',
      "esac",
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  const baseEnv = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
    GIT_TERMINAL_PROMPT: "0",
    LANG: "C",
    LC_ALL: "C",
  };
  for (const name of [
    "TMPDIR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
  ]) {
    if (process.env[name]) baseEnv[name] = process.env[name];
  }
  const withPassword = (password) => ({
    ...baseEnv,
    GIT_ASKPASS: askpass,
    LITEGIT_E2E_PASSWORD: password,
  });
  const env = withPassword(token);

  function git(args, options = {}) {
    const { cwd = work, input, allowFailure = false } = options;
    return new Promise((resolveRun, reject) => {
      const child = spawn("git", args, {
        cwd,
        env: options.env ?? env,
        stdio: ["pipe", "pipe", "pipe"],
        detached: options.detached ?? false,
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
          signal: exitSignal,
          stdout: Buffer.concat(stdout),
          stderr: clean(Buffer.concat(stderr).toString()),
        };
        if (
          code === 0 ||
          (allowFailure && (code !== null || options.allowSignal))
        )
          resolveRun(result);
        else
          reject(
            new Error(
              `${describe(args, cwd)} exited ${code ?? exitSignal}\n${result.stderr.slice(-4000)}`,
            ),
          );
      });
      child.stdin.on("error", () => {});
      child.stdin.end(input);
      options.onSpawn?.(child);
    });
  }

  function describe(args, cwd) {
    return clean(`git ${args.join(" ")} (in ${cwd})`);
  }

  async function gitText(args, options) {
    return (await git(args, options)).stdout.toString().trim();
  }

  async function expectGitFailure(args, pattern, options = {}) {
    const result = await git(args, { ...options, allowFailure: true });
    const detail = `${describe(args, options.cwd ?? work)} exited ${result.code}\n${result.stderr.slice(-4000)}`;
    assert.notEqual(result.code, 0, `Expected failure: ${detail}`);
    assert.match(result.stderr, pattern, `Unexpected stderr: ${detail}`);
    return result;
  }

  async function expectJson(response, status, body, label) {
    const text = await response.text();
    assert.equal(
      response.status,
      status,
      `${label}: HTTP ${response.status} ${clean(text.slice(0, 500))}`,
    );
    // Compares the expected fields; error bodies may add a message.
    if (body !== undefined) {
      const parsed = JSON.parse(text);
      for (const [name, value] of Object.entries(body))
        assert.deepEqual(parsed[name], value, `${label}: ${name}`);
    }
  }

  const repoId = (name) => {
    const id = `e2e-${runId}-${name}`;
    assert.match(id, /^[a-z0-9-]{1,64}$/, `Invalid test repo ID ${id}`);
    return id;
  };
  const remoteUrl = (id) => new URL(`/${id}.git`, baseUrl).href;

  function createRepo(id) {
    return request("/api/v1/repos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
  }

  async function createRepoOk(id) {
    const response = await createRepo(id);
    await expectJson(
      response,
      201,
      { id, remote_url: remoteUrl(id) },
      `Create ${id}`,
    );
    return remoteUrl(id);
  }

  async function refsIn(dir, ...patterns) {
    const output = await gitText(
      ["for-each-ref", "--format=%(objectname) %(refname)", ...patterns],
      { cwd: dir },
    );
    return Object.fromEntries(
      output
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split(" ").reverse()),
    );
  }

  // Refs of a non-bare clone, mapped back to the names on the server.
  async function clonedRefs(dir) {
    const refs = {};
    for (const [ref, oid] of Object.entries(
      await refsIn(dir, "refs/remotes/origin", "refs/tags"),
    )) {
      if (ref === "refs/remotes/origin/HEAD") continue;
      refs[ref.replace(/^refs\/remotes\/origin\//, "refs/heads/")] = oid;
    }
    return refs;
  }

  async function lsRemote(url) {
    const remote = { refs: {}, peeled: {} };
    const output = await gitText(["ls-remote", "--symref", url]);
    for (const line of output.split("\n").filter(Boolean)) {
      const [left, name] = line.split("\t");
      if (left.startsWith("ref: ")) {
        if (name === "HEAD") remote.headTarget = left.slice("ref: ".length);
      } else if (name === "HEAD") remote.head = left;
      else if (name.endsWith("^{}")) remote.peeled[name.slice(0, -3)] = left;
      else remote.refs[name] = left;
    }
    return remote;
  }

  async function assertRemote(url, expected, objectsDir) {
    const remote = await lsRemote(url);
    assert.deepEqual(remote.refs, expected, "ls-remote refs differ");
    if (expected["refs/heads/main"]) {
      assert.equal(remote.headTarget, "refs/heads/main", "HEAD symref");
      assert.equal(remote.head, expected["refs/heads/main"], "HEAD oid");
    }
    for (const [ref, oid] of Object.entries(remote.peeled)) {
      assert.ok(expected[ref], `Peeled ${ref} has no ref`);
      assert.equal(
        oid,
        await gitText(["rev-parse", `${expected[ref]}^{}`], {
          cwd: objectsDir,
        }),
        `Peeled ${ref}`,
      );
    }
  }

  async function reachableObjects(dir, tips) {
    const output = await gitText(["rev-list", "--objects", "--stdin"], {
      cwd: dir,
      input: `${tips.join("\n")}\n`,
    });
    return new Set(output.split("\n").map((line) => line.slice(0, 40)));
  }

  // A clone must hold every expected ref and exactly the reachable objects.
  async function verifyClone(dir, expected, objectsDir, { bare = false } = {}) {
    const refs = bare
      ? await refsIn(dir, "refs/heads", "refs/tags")
      : await clonedRefs(dir);
    assert.deepEqual(refs, expected, `Clone refs differ in ${dir}`);
    if (!bare && expected["refs/heads/main"]) {
      assert.equal(
        await gitText(["symbolic-ref", "refs/remotes/origin/HEAD"], {
          cwd: dir,
        }),
        "refs/remotes/origin/main",
      );
    }
    await git(
      ["fsck", "--full", "--strict", "--no-progress", "--no-dangling"],
      {
        cwd: dir,
      },
    );
    const tips = Object.values(expected);
    const want = await reachableObjects(objectsDir, tips);
    const have = await reachableObjects(dir, tips);
    const missing = [...want].filter((oid) => !have.has(oid));
    const extra = [...have].filter((oid) => !want.has(oid));
    assert.ok(
      missing.length === 0 && extra.length === 0,
      `Clone objects differ: ${missing.length} missing (${missing.slice(0, 5)}), ${extra.length} extra (${extra.slice(0, 5)})`,
    );
    return want.size;
  }

  async function snapshot(dir, root = dir, entries = {}) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const relative = path.slice(root.length + 1);
      if (relative === ".git") continue;
      const stats = await lstat(path);
      if (stats.isSymbolicLink())
        entries[relative] = `symlink -> ${await readlink(path)}`;
      else if (stats.isDirectory()) await snapshot(path, root, entries);
      else
        entries[relative] =
          `file ${stats.mode & 0o111 ? "755" : "644"} ${sha256(await readFile(path))}`;
    }
    return entries;
  }

  async function assertSameWorkTree(sourceDir, cloneDir) {
    const [source, cloned] = await Promise.all([
      snapshot(sourceDir),
      snapshot(cloneDir),
    ]);
    assert.ok(Object.keys(source).length > 0, "Empty source work tree");
    assert.deepEqual(cloned, source, "Work trees differ");
  }

  async function writeFileIn(dir, path, data, mode) {
    const full = join(dir, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, data);
    if (mode !== undefined) await chmod(full, mode);
  }

  async function commitAll(dir, message) {
    await git(["add", "-A"], { cwd: dir });
    await git(["commit", "-q", "-m", message], { cwd: dir });
    return gitText(["rev-parse", "HEAD"], { cwd: dir });
  }

  async function commitFile(dir, path, message) {
    await writeFileIn(
      dir,
      path,
      `${message}\n${randomBytes(8).toString("hex")}\n`,
    );
    return commitAll(dir, message);
  }

  // A self-contained pack of the objects in `tip` that are not in `base`.
  async function packBetween(dir, tip, base) {
    return (
      await git(["pack-objects", "--stdout", "--revs", "-q"], {
        cwd: dir,
        input: `${tip}\n^${base}\n`,
      })
    ).stdout;
  }

  function pktLine(text) {
    const body = Buffer.from(text);
    return Buffer.concat([
      Buffer.from((body.length + 4).toString(16).padStart(4, "0")),
      body,
    ]);
  }

  function parsePktLines(buffer) {
    const lines = [];
    let offset = 0;
    while (offset + 4 <= buffer.length) {
      const length = Number.parseInt(
        buffer.subarray(offset, offset + 4).toString(),
        16,
      );
      assert.ok(
        Number.isInteger(length) && (length === 0 || length >= 4),
        `Invalid pkt-line at byte ${offset}`,
      );
      if (length === 0) {
        offset += 4;
        continue;
      }
      lines.push(
        buffer
          .subarray(offset + 4, offset + length)
          .toString()
          .replace(/\n$/, ""),
      );
      offset += length;
    }
    return lines;
  }

  // Sends one receive-pack request directly, so the server's own old-value
  // check is exercised instead of the client's fast-forward check.
  async function receivePack(url, update, pack) {
    const body = Buffer.concat([
      pktLine(
        `${update.old} ${update.new} ${update.ref}\0report-status agent=litegit-e2e\n`,
      ),
      Buffer.from("0000"),
      pack,
    ]);
    const response = await request(
      `${url}/git-receive-pack`,
      {
        method: "POST",
        headers: {
          Authorization: basic,
          "Content-Type": "application/x-git-receive-pack-request",
          Accept: "application/x-git-receive-pack-result",
        },
        body,
      },
      null,
    );
    const raw = Buffer.from(await response.arrayBuffer());
    assert.equal(
      response.status,
      200,
      `receive-pack HTTP ${response.status}: ${clean(raw.toString().slice(0, 500))}`,
    );
    const lines = parsePktLines(raw);
    const status =
      lines.find(
        (line) => /^(ok|ng) /.test(line) && line.split(" ")[1] === update.ref,
      ) ?? "";
    return { lines, status, ok: status === `ok ${update.ref}` };
  }

  return {
    work,
    home,
    basic,
    clean,
    baseEnv,
    withPassword,
    env,
    git,
    gitText,
    expectGitFailure,
    expectJson,
    repoId,
    remoteUrl,
    createRepo,
    createRepoOk,
    refsIn,
    clonedRefs,
    lsRemote,
    assertRemote,
    reachableObjects,
    verifyClone,
    snapshot,
    assertSameWorkTree,
    writeFileIn,
    commitAll,
    commitFile,
    packBetween,
    pktLine,
    parsePktLines,
    receivePack,
  };
}

// Stage 1 checks share repositories and stop on the first failure.
export async function gitChecks({
  baseUrl,
  token,
  runId,
  scratch,
  check,
  request,
  redact,
  signal,
}) {
  const {
    work,
    basic,
    clean,
    baseEnv,
    withPassword,
    git,
    gitText,
    expectGitFailure,
    expectJson,
    repoId,
    remoteUrl,
    createRepo,
    createRepoOk,
    refsIn,
    lsRemote,
    assertRemote,
    verifyClone,
    assertSameWorkTree,
    writeFileIn,
    commitAll,
    commitFile,
    packBetween,
    pktLine,
    receivePack,
  } = await createGitHarness({
    baseUrl,
    token,
    runId,
    scratch,
    request,
    redact,
    signal,
  });

  const gitPaths = [
    ["info/refs?service=git-upload-pack", "GET"],
    ["info/refs?service=git-receive-pack", "GET"],
    ["git-upload-pack", "POST"],
    ["git-receive-pack", "POST"],
  ];

  async function expectChallenge(id) {
    for (const [path, method] of gitPaths) {
      for (const authorization of [
        undefined,
        `Basic ${Buffer.from(`${USERNAME}:wrong-${token.slice(0, 4)}`).toString("base64")}`,
        `Bearer ${token}`,
      ]) {
        const response = await request(
          `/${id}.git/${path}`,
          {
            method,
            headers: authorization ? { Authorization: authorization } : {},
          },
          null,
        );
        await response.body?.cancel();
        const label = `${method} /${id}.git/${path} with ${authorization?.split(" ")[0] ?? "no"} credentials`;
        assert.equal(response.status, 401, `${label}: HTTP ${response.status}`);
        const challenge = response.headers.get("www-authenticate") ?? "";
        assert.match(
          challenge,
          /^Basic realm="litegit"$/i,
          `${label}: WWW-Authenticate is "${challenge}"`,
        );
      }
    }
  }

  const missingId = repoId("missing");
  const mainId = repoId("synthetic");
  let url;
  const source = join(work, "source");
  const cloneA = join(work, "clone-a");
  let expected;

  await check("Git: 401 Basic challenge and unknown repo 404", async () => {
    await expectChallenge(missingId);
    for (const [path, method] of gitPaths) {
      const response = await request(
        `/${missingId}.git/${path}`,
        { method, headers: { Authorization: basic } },
        null,
      );
      await response.body?.cancel();
      assert.equal(
        response.status,
        404,
        `${method} /${missingId}.git/${path}: HTTP ${response.status}`,
      );
    }
    await expectGitFailure(["ls-remote", remoteUrl(missingId)], /not found/i);
  });

  await check("Git: create repo 201, duplicate 409, lookup", async () => {
    url = await createRepoOk(mainId);
    await expectJson(
      await createRepo(mainId),
      409,
      { error: "repository_exists" },
      "Duplicate create",
    );
    await expectJson(
      await request(`/api/v1/repos/${mainId}`),
      200,
      { id: mainId, remote_url: url },
      "Lookup",
    );
    await expectJson(
      await request(`/api/v1/repos/${missingId}`),
      404,
      undefined,
      "Lookup missing",
    );
    for (const id of ["Upper-Case", "a".repeat(65), "has_underscore", ""]) {
      await expectJson(await createRepo(id), 400, undefined, `Create "${id}"`);
    }
    await expectJson(
      await request("/api/v1/repos", { method: "POST", body: "{}" }, null),
      401,
      undefined,
      "Create without token",
    );
    await expectChallenge(mainId);
  });

  await check("Git: CLI credentials (none, wrong, askpass)", async () => {
    await expectGitFailure(["ls-remote", url], /terminal prompts disabled/, {
      env: baseEnv,
    });
    await expectGitFailure(["ls-remote", url], /Authentication failed/, {
      env: withPassword(`wrong-${randomBytes(16).toString("hex")}`),
    });
    const remote = await lsRemote(url);
    assert.deepEqual(remote.refs, {}, "Empty repo advertises refs");
  });

  await check("Git: clone empty repository", async () => {
    const dir = join(work, "clone-empty");
    const result = await git(["clone", url, dir]);
    assert.match(result.stderr, /cloned an empty repository/);
    const head = await git(["rev-parse", "--verify", "-q", "HEAD"], {
      cwd: dir,
      allowFailure: true,
    });
    assert.notEqual(head.code, 0, "Empty clone has a HEAD commit");
  });

  await check("Git: push synthetic repo, clone matches", async () => {
    await buildSyntheticSource();
    await git(["remote", "add", "origin", url], { cwd: source });
    const push = await git(
      [
        "push",
        "--progress",
        "--porcelain",
        "origin",
        "refs/heads/*:refs/heads/*",
        "refs/tags/*:refs/tags/*",
      ],
      { cwd: source },
    );
    const total = /Total \d+ \(delta (\d+)\)/.exec(push.stderr);
    assert.ok(total && Number(total[1]) > 0, "Push pack contains no deltas");
    expected = await refsIn(source, "refs/heads", "refs/tags");
    assert.equal(Object.keys(expected).length, 5, "Synthetic ref count");
    await assertRemote(url, expected, source);
    await git(["clone", "-q", url, cloneA]);
    await verifyClone(cloneA, expected, source);
    assert.equal(
      await gitText(["symbolic-ref", "HEAD"], { cwd: cloneA }),
      "refs/heads/main",
    );
    await assertSameWorkTree(source, cloneA);
  });

  await check("Git: incremental push and fetch", async () => {
    const previous = Object.values(expected);
    for (let i = 1; i <= 3; i++)
      await commitFile(source, `incremental/${i}.txt`, `Incremental ${i}`);
    await writeFileIn(source, "a/b/new/file.txt", "added later\n");
    await commitAll(source, "Add nested file");
    await git(["tag", "-a", "v1.1", "-m", "Release 1.1"], { cwd: source });
    await git(["checkout", "-q", "feature"], { cwd: source });
    await commitFile(source, "feature/later.txt", "Feature later");
    await git(["checkout", "-q", "main"], { cwd: source });
    await git(
      [
        "push",
        "--porcelain",
        "origin",
        "refs/heads/*:refs/heads/*",
        "refs/tags/*:refs/tags/*",
      ],
      { cwd: source },
    );
    expected = await refsIn(source, "refs/heads", "refs/tags");
    await assertRemote(url, expected, source);
    const fetch = await git(
      ["fetch", "--progress", "--prune", "--tags", "origin"],
      { cwd: cloneA },
    );
    await git(["merge", "-q", "--ff-only", "origin/main"], { cwd: cloneA });
    await verifyClone(cloneA, expected, source);
    // The clone already holds every object reachable from the previous refs.
    const added = (
      await gitText(["rev-list", "--objects", "--stdin"], {
        cwd: source,
        input: [...Object.values(expected), "--not", ...previous, ""].join(
          "\n",
        ),
      })
    )
      .split("\n")
      .filter(Boolean).length;
    const received = /(?:Receiving|Unpacking) objects: 100% \((\d+)\/\1\)/.exec(
      fetch.stderr,
    );
    assert.ok(received, `No object count in fetch output:\n${fetch.stderr}`);
    assert.ok(
      Number(received[1]) <= added,
      `Fetch received ${received[1]} objects; only ${added} are new`,
    );
    await assertSameWorkTree(source, cloneA);
  });

  await check("Git: sideband framing and no-progress", async () => {
    const want = expected["refs/heads/main"];
    assert.ok(want);
    for (const quiet of [false, true]) {
      const response = await request(
        new URL("git-upload-pack", `${url}/`).pathname,
        {
          method: "POST",
          headers: {
            Authorization: basic,
            "Content-Type": "application/x-git-upload-pack-request",
          },
          body: Buffer.concat([
            pktLine(
              `want ${want} side-band-64k ofs-delta${quiet ? " no-progress" : ""}\n`,
            ),
            Buffer.from("0000"),
            pktLine("done\n"),
          ]),
        },
        null,
      );
      assert.equal(response.status, 200);
      const bytes = Buffer.from(await response.arrayBuffer());
      const chunks = [];
      const progress = [];
      let at = 0;
      while (at < bytes.length) {
        const size = Number.parseInt(bytes.subarray(at, at + 4).toString(), 16);
        assert.ok(
          Number.isInteger(size) &&
            (size === 0 || (size >= 5 && size <= 65520)),
          "valid sideband pkt-line length",
        );
        if (size === 0) {
          at += 4;
          continue;
        }
        assert.ok(at + size <= bytes.length, "complete sideband pkt-line");
        const payload = bytes.subarray(at + 4, at + size);
        at += size;
        if (payload.toString() === "NAK\n") continue;
        if (payload[0] === 1) chunks.push(payload.subarray(1));
        else if (payload[0] === 2) progress.push(payload.subarray(1));
        else
          assert.fail(
            `unexpected sideband ${payload[0]}: ${clean(payload.subarray(1).toString())}`,
          );
      }
      assert.equal(at, bytes.length);
      if (quiet)
        assert.equal(progress.length, 0, "no-progress suppresses band 2");
      else
        assert.match(Buffer.concat(progress).toString(), /Enumerating objects/);
      const pack = join(work, `sideband-${quiet}.pack`);
      await writeFile(pack, Buffer.concat(chunks));
      await git(["index-pack", "--strict", pack]);
      await git(["verify-pack", "-v", pack.replace(/\.pack$/, ".idx")]);
    }
  });

  await check("Git: stale push rejected, ref unchanged", async () => {
    const cloneB = join(work, "clone-b");
    await git(["clone", "-q", url, cloneB]);
    const base = await gitText(["rev-parse", "HEAD"], { cwd: cloneB });
    const advanced = await commitFile(cloneA, "stale/a.txt", "Advance from A");
    await git(["push", "-q", "origin", "main"], { cwd: cloneA });
    expected["refs/heads/main"] = advanced;
    const stale = await commitFile(cloneB, "stale/b.txt", "Stale from B");
    await expectGitFailure(["push", "origin", "main"], /\[rejected\]/, {
      cwd: cloneB,
    });
    await assertRemote(url, expected, cloneA);
    const result = await receivePack(
      url,
      { old: base, new: stale, ref: "refs/heads/main" },
      await packBetween(cloneB, stale, base),
    );
    assert.match(
      result.status,
      /^ng refs\/heads\/main /,
      `Server accepted a stale old value: ${result.lines.join(" | ")}`,
    );
    await assertRemote(url, expected, cloneA);
  });

  await check("Git: force-push and branch/tag deletion", async () => {
    await git(["checkout", "-q", "-b", "feature", "origin/feature"], {
      cwd: cloneA,
    });
    await git(["reset", "-q", "--hard", "HEAD~1"], { cwd: cloneA });
    const rewritten = await commitFile(
      cloneA,
      "feature/rewritten.txt",
      "Rewrite feature",
    );
    await expectGitFailure(["push", "origin", "feature"], /\[rejected\]/, {
      cwd: cloneA,
    });
    await git(["push", "-q", "--force", "origin", "feature"], { cwd: cloneA });
    expected["refs/heads/feature"] = rewritten;
    await assertRemote(url, expected, cloneA);
    await git(["checkout", "-q", "main"], { cwd: cloneA });
    await git(["push", "-q", "origin", "--delete", "feature"], {
      cwd: cloneA,
    });
    await git(["push", "-q", "origin", ":refs/tags/checkpoint"], {
      cwd: cloneA,
    });
    delete expected["refs/heads/feature"];
    delete expected["refs/tags/checkpoint"];
    await assertRemote(url, expected, cloneA);
    const fresh = join(work, "clone-after-delete");
    await git(["clone", "-q", url, fresh]);
    await verifyClone(fresh, expected, cloneA);
  });

  await check("Git: concurrent pushes, exactly one wins", async () => {
    const contenders = [join(work, "race-1"), join(work, "race-2")];
    const heads = [];
    for (const [index, dir] of contenders.entries()) {
      await git(["clone", "-q", url, dir]);
      heads.push(await commitFile(dir, `race/${index}.txt`, `Race ${index}`));
    }
    const results = await Promise.all(
      contenders.map((dir) =>
        git(["push", "origin", "main"], { cwd: dir, allowFailure: true }),
      ),
    );
    const winners = results.flatMap((result, index) =>
      result.code === 0 ? [index] : [],
    );
    assert.equal(
      winners.length,
      1,
      `Expected one successful push, got ${winners.length}:\n${results.map((result) => result.stderr).join("\n---\n")}`,
    );
    expected["refs/heads/main"] = heads[winners[0]];
    await assertRemote(url, expected, contenders[winners[0]]);
  });

  await check("Git: concurrent raw receive-packs, one wins", async () => {
    const dir = join(work, "race-1");
    await git(["fetch", "-q", "origin"], { cwd: dir });
    const base = await gitText(["rev-parse", "origin/main"], { cwd: dir });
    const updates = [];
    for (let i = 0; i < RACE_CONTENDERS; i++) {
      await git(["checkout", "-q", "--detach", base], { cwd: dir });
      const tip = await commitFile(dir, `raw-race/${i}.txt`, `Raw race ${i}`);
      updates.push({
        update: { old: base, new: tip, ref: "refs/heads/main" },
        pack: await packBetween(dir, tip, base),
      });
    }
    const results = await Promise.all(
      updates.map(({ update, pack }) => receivePack(url, update, pack)),
    );
    const winners = results.flatMap((result, index) =>
      result.ok ? [index] : [],
    );
    assert.equal(
      winners.length,
      1,
      `Expected one ok, got: ${results.map((result) => result.status || result.lines.join(" | ")).join("; ")}`,
    );
    expected["refs/heads/main"] = updates[winners[0]].update.new;
    await assertRemote(url, expected, dir);
    const fresh = join(work, "clone-after-race");
    await git(["clone", "-q", url, fresh]);
    await verifyClone(fresh, expected, dir);
  });

  for (const corpus of await corpusRepos()) {
    const name = `Git: corpus ${corpus.name}`;
    if (!existsSync(corpus.path)) {
      await check(name, ({ skip }) => skip(`not found at ${corpus.path}`));
      continue;
    }
    const sourceDir = join(work, `corpus-${corpus.name}.git`);
    await git(["clone", "-q", "--bare", "--no-local", corpus.path, sourceDir]);
    const stats = Object.fromEntries(
      (await gitText(["count-objects", "-v"], { cwd: sourceDir }))
        .split("\n")
        .map((line) => line.split(": ")),
    );
    const bytes = (Number(stats["size-pack"]) + Number(stats.size)) * 1024;
    if (bytes > MAX_CORPUS_PACK_BYTES) {
      await check(name, ({ skip }) => skip("pack over 95 MiB"));
      continue;
    }
    await check(`${name} push, mirror clone matches`, async () => {
      await git(["fsck", "--full", "--strict", "--no-progress"], {
        cwd: sourceDir,
      });
      const corpusExpected = await refsIn(sourceDir, "refs/heads", "refs/tags");
      assert.ok(Object.keys(corpusExpected).length > 0, "Corpus has no refs");
      const corpusUrl = await createRepoOk(
        repoId(`corpus-${corpus.name}`.slice(0, 23)),
      );
      await git(
        [
          "push",
          "--porcelain",
          corpusUrl,
          "refs/heads/*:refs/heads/*",
          "refs/tags/*:refs/tags/*",
        ],
        { cwd: sourceDir },
      );
      const remote = await lsRemote(corpusUrl);
      assert.deepEqual(remote.refs, corpusExpected, "ls-remote refs differ");
      const mirror = join(work, `corpus-${corpus.name}-mirror.git`);
      await git(["clone", "-q", "--mirror", corpusUrl, mirror]);
      await verifyClone(mirror, corpusExpected, sourceDir, { bare: true });
    });
    await rm(sourceDir, { recursive: true, force: true });
  }

  // This repository and the sibling Limitless checkout, or E2E_GIT_CORPUS
  // (paths separated by ":") when set.
  async function corpusRepos() {
    if (process.env.E2E_GIT_CORPUS)
      return process.env.E2E_GIT_CORPUS.split(":")
        .filter(Boolean)
        .map((path) => ({
          name: basename(path)
            .toLowerCase()
            .replace(/[^a-z0-9-]/g, "-"),
          path,
        }));
    const root = await gitText(["rev-parse", "--show-toplevel"], {
      cwd: process.cwd(),
    });
    const common = await gitText(
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      { cwd: root },
    );
    return [
      { name: "litegit", path: root },
      { name: "limitless", path: join(dirname(dirname(common)), "limitless") },
    ];
  }

  // Five refs: main, feature, an annotated tag, a lightweight tag, and v0.
  async function buildSyntheticSource() {
    await git(["init", "-q", "-b", "main", source]);
    const lines = Array.from(
      { length: 3000 },
      (_, i) => `line ${i}: ${sha256(String(i))}`,
    );
    const writeHistory = () =>
      writeFileIn(source, "docs/history.txt", `${lines.join("\n")}\n`);
    const binary = randomBytes(256 * 1024);
    await writeHistory();
    await writeFileIn(source, "a/b/c/d/e/nested.txt", "deeply nested\n");
    await writeFileIn(source, "assets/random.bin", binary);
    await writeFileIn(
      source,
      "assets/all-bytes.bin",
      Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
    );
    await writeFileIn(source, "bin/run.sh", "#!/bin/sh\necho litegit\n", 0o755);
    await writeFileIn(source, "bin/tool.sh", "#!/bin/sh\necho tool\n", 0o644);
    await writeFileIn(source, "name with spaces.txt", "spaces\n");
    await writeFileIn(source, "empty.txt", "");
    await writeFileIn(source, "temporary.txt", "removed later\n");
    await symlink("a/b/c/d/e/nested.txt", join(source, "nested-link"));
    await commitAll(source, "Initial commit");
    await git(["tag", "-a", "v0", "-m", "Initial"], { cwd: source });
    for (let i = 1; i <= 24; i++) {
      for (let j = 0; j < 5; j++)
        lines[(i * 397 + j * 31) % lines.length] =
          `edit ${i}.${j}: ${sha256(`${i}.${j}`)}`;
      await writeHistory();
      if (i === 4) await chmod(join(source, "bin/tool.sh"), 0o755);
      if (i === 8)
        await rename(
          join(source, "name with spaces.txt"),
          join(source, "renamed with spaces.txt"),
        );
      if (i === 10) await rm(join(source, "temporary.txt"));
      await commitAll(source, `Edit history ${i}`);
      if (i === 6) await git(["tag", "checkpoint"], { cwd: source });
      if (i === 12)
        await git(["tag", "-a", "v1.0", "-m", "Release 1.0"], { cwd: source });
    }
    await git(["checkout", "-q", "-b", "feature", "HEAD~4"], { cwd: source });
    const changed = Buffer.from(binary);
    changed.fill(7, 1000, 2000);
    await writeFileIn(source, "assets/random.bin", changed);
    await commitAll(source, "Feature: change binary");
    await commitFile(source, "feature/one.txt", "Feature one");
    await commitFile(source, "feature/two.txt", "Feature two");
    await git(["checkout", "-q", "main"], { cwd: source });
    await git(["checkout", "-q", "-b", "topic"], { cwd: source });
    await commitFile(source, "topic.txt", "Topic work");
    await git(["checkout", "-q", "main"], { cwd: source });
    await commitFile(source, "main-only.txt", "Main work");
    await git(["merge", "-q", "--no-ff", "topic", "-m", "Merge topic"], {
      cwd: source,
    });
    await git(["branch", "-q", "-D", "topic"], { cwd: source });
  }
}
