import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createGitHarness } from "./git.mjs";

// End-to-end checks for the read API (docs/contract-read-api.md). Fixture
// repositories are built and pushed with real Git, and every response is
// compared with what Git itself reports for the same question.
// Reads use the TypeScript SDK where it has a method, else raw HTTP.

const ZERO = "0".repeat(40);
const IMMUTABLE = "private, max-age=31536000, immutable";
const PAGE_LIMIT = 500;
const TREE_CAP = 10_000;
const LIMITS = { files: 300, listed: 3000 };
const decoder = new TextDecoder("utf-8", { fatal: false });

// Candidate SDK method names per contract operation. `commit` is the
// existing write method, so commit reads look for a distinct name.
const SDK_METHODS = {
  commit: ["getCommit", "readCommit", "commitInfo"],
  log: ["log", "listCommits"],
  tree: ["tree", "getTree", "readTree"],
  compare: ["compare"],
  mergeBase: ["mergeBase"],
};

export async function readApiChecks({
  baseUrl,
  token,
  runId,
  scratch,
  check,
  redact,
  signal,
}) {
  let sdk;
  try {
    sdk = await import("../../sdks/typescript/dist/index.js");
  } catch {
    sdk = undefined;
  }
  const h = await createGitHarness({
    baseUrl,
    token,
    runId,
    scratch,
    request: undefined,
    redact,
    signal,
    workName: "read-api",
  });
  const tag = runId.replace(/[^a-z0-9]/g, "").slice(0, 8);
  const ids = { hist: `e2e-${tag}-read-hist`, wide: `e2e-${tag}-read-wide` };
  const dirs = { hist: join(h.work, "hist"), wide: join(h.work, "wide") };
  const tokens = {};
  const coverage = new Map();

  // GET with a per-attempt timeout; network failures retry, HTTP never does.
  async function http(path, credential, params = {}) {
    const url = new URL(path, baseUrl);
    for (const [key, value] of Object.entries(params))
      if (value !== undefined) url.searchParams.set(key, String(value));
    for (let attempt = 1; ; attempt++) {
      try {
        const response = await fetch(url, {
          headers: credential ? { Authorization: `Bearer ${credential}` } : {},
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
        });
        const text = await response.text();
        let body;
        try {
          body = text ? JSON.parse(text) : undefined;
        } catch {
          body = undefined;
        }
        return {
          status: response.status,
          headers: response.headers,
          body,
          text,
        };
      } catch (error) {
        if (signal.aborted || attempt === 3) throw error;
        await delay(1000 * attempt);
      }
    }
  }
  const route = {
    commit: (repo, oid) => [`/api/v1/repos/${repo}/commits/${oid}`, {}],
    log: (repo, params) => [`/api/v1/repos/${repo}/commits`, params],
    tree: (repo, params) => [`/api/v1/repos/${repo}/tree`, params],
    compare: (repo, params) => [`/api/v1/repos/${repo}/compare`, params],
    mergeBase: (repo, params) => [`/api/v1/repos/${repo}/merge-base`, params],
  };
  function client(credential) {
    const instance = sdk
      ? new sdk.Litegit({ baseUrl, token: credential })
      : undefined;
    return async (op, repo, arg) => {
      const name = SDK_METHODS[op].find(
        (n) => typeof instance?.[n] === "function",
      );
      coverage.set(op, name ? `SDK ${name}` : "HTTP");
      if (name) return instance[name](repo, arg);
      const [path, params] = route[op](repo, arg);
      const response = await http(path, credential, params);
      assert.equal(
        response.status,
        200,
        `${op} ${repo} ${JSON.stringify(arg)}: HTTP ${response.status} ${redact(response.text.slice(0, 300))}`,
      );
      return response.body;
    };
  }
  let read;

  // Fixtures are built once, on first use, so any single check can run alone.
  let ready;
  const fixtures = () => {
    ready ??= buildFixtures();
    return ready;
  };

  async function buildFixtures() {
    await buildHistory(h, dirs.hist);
    await buildWide(h, dirs.wide);
    for (const [key, id] of Object.entries(ids)) {
      const created = await adminPost("/api/v1/repos", { id });
      assert.equal(created.status, 201, `Create ${id}: ${created.text}`);
      for (let attempt = 1; ; attempt++) {
        const pushed = await h.git(
          ["push", "-q", h.remoteUrl(id), "--all", "--follow-tags"],
          { cwd: dirs[key], allowFailure: true },
        );
        if (pushed.code === 0) break;
        assert.ok(attempt < 3, `Push ${id}: ${pushed.stderr}`);
        await delay(2000 * attempt);
      }
      await h.git(["push", "-q", h.remoteUrl(id), "--tags"], {
        cwd: dirs[key],
      });
      const issued = await adminPost(`/api/v1/repos/${id}/tokens`, {
        access: "read",
      });
      assert.equal(issued.status, 201, `Read token for ${id}`);
      tokens[key] = issued.body.token;
    }
    read = client(tokens.hist);
    // Every pushed ref must be visible before reads are compared with Git.
    for (const key of Object.keys(ids)) {
      const local = await h.refsIn(dirs[key], "refs/heads", "refs/tags");
      const remote = (await h.lsRemote(h.remoteUrl(ids[key]))).refs;
      assert.deepEqual(remote, local, `${ids[key]} refs after push`);
    }
  }

  async function adminPost(path, body) {
    const response = await fetch(new URL(path, baseUrl), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
    });
    const text = await response.text();
    return {
      status: response.status,
      text,
      body: text ? JSON.parse(text) : undefined,
    };
  }

  const git = (dir, args) => h.gitText(args, { cwd: dir });
  const gitRaw = async (dir, args) => (await h.git(args, { cwd: dir })).stdout;
  const resolve = (dir, rev) =>
    git(dir, ["rev-parse", "--verify", "--end-of-options", `${rev}^{commit}`]);

  // ---------- Expected values from Git ----------

  const commitCache = new Map();
  async function expectedCommit(dir, oid) {
    if (commitCache.has(oid)) return commitCache.get(oid);
    const raw = await gitRaw(dir, ["cat-file", "commit", oid]);
    const split = raw.indexOf("\n\n");
    const header = raw
      .subarray(0, split === -1 ? raw.length : split)
      .toString("latin1");
    const message = split === -1 ? Buffer.alloc(0) : raw.subarray(split + 2);
    const fields = { parents: [] };
    for (const line of header.split("\n")) {
      if (line.startsWith(" ")) continue;
      const space = line.indexOf(" ");
      const key = line.slice(0, space);
      const value = line.slice(space + 1);
      if (key === "tree") fields.tree = value;
      else if (key === "parent") fields.parents.push(value);
      else if (key === "author" || key === "committer") {
        const match = /^(.*) <(.*)> (\d+) ([+-]\d{4})$/.exec(
          Buffer.from(value, "latin1").toString("utf8"),
        );
        assert.ok(match, `Unparsed ${key} in ${oid}`);
        fields[key] = {
          name: match[1],
          email: match[2],
          time: Number(match[3]),
          tz: match[4],
        };
      } else if (key === "encoding") fields.message_encoding = value;
    }
    const commit = {
      oid,
      tree: fields.tree,
      parents: fields.parents,
      author: fields.author,
      committer: fields.committer,
      message: decoder.decode(message),
      message_encoding: fields.message_encoding,
    };
    commitCache.set(oid, commit);
    return commit;
  }

  function assertCommit(actual, expected, label) {
    assert.equal(actual?.oid, expected.oid, `${label}: oid`);
    assert.equal(actual.tree, expected.tree, `${label}: tree`);
    assert.deepEqual(actual.parents, expected.parents, `${label}: parents`);
    for (const role of ["author", "committer"]) {
      const a = actual[role];
      const e = expected[role];
      assert.equal(a?.name, e.name, `${label}: ${role} name`);
      assert.equal(a.email, e.email, `${label}: ${role} email`);
      // Unix seconds and a +HHMM/-HHMM offset, exactly as Git records them.
      assert.equal(a.time, e.time, `${label}: ${role} time`);
      assert.equal(a.tz, e.tz, `${label}: ${role} tz`);
    }
    assert.equal(actual.message, expected.message, `${label}: message`);
    assert.equal(
      actual.message_encoding ?? undefined,
      expected.message_encoding,
      `${label}: message_encoding`,
    );
  }

  async function expectedTree(dir, rev, path, recursive) {
    const target = path ? `${rev}:${path}` : rev;
    const prefix = path ? `${path}/` : "";
    // Recursive listings include directory entries, as `git ls-tree -r -t`.
    const out = await gitRaw(dir, [
      "ls-tree",
      "-l",
      "-z",
      ...(recursive ? ["-r", "-t"] : []),
      target,
    ]);
    return out
      .toString("utf8")
      .split("\0")
      .filter(Boolean)
      .map((line) => {
        const tab = line.indexOf("\t");
        const [mode, type, oid, size] = line.slice(0, tab).split(/ +/);
        const rel = line.slice(tab + 1);
        return {
          name: rel.split("/").at(-1),
          path: prefix + rel,
          type:
            mode === "120000" ? "symlink" : type === "commit" ? "commit" : type,
          mode,
          oid,
          size: size === "-" ? undefined : Number(size),
        };
      });
  }

  function assertEntries(actual, expected, label) {
    assert.equal(actual.length, expected.length, `${label}: entry count`);
    expected.forEach((e, i) => {
      const a = actual[i];
      const at = `${label}: entry ${i} (${e.path})`;
      assert.equal(a.name, e.name, `${at} name`);
      assert.equal(a.path, e.path, `${at} path`);
      assert.equal(a.type, e.type, `${at} type`);
      assert.ok(sameMode(a.mode, e.mode), `${at} mode ${a.mode} != ${e.mode}`);
      assert.equal(a.oid, e.oid, `${at} oid`);
      if (e.type === "blob" || e.type === "symlink")
        assert.equal(a.size, e.size, `${at} size`);
      else
        assert.ok(
          a.size === undefined || a.size === null,
          `${at} size on ${e.type}`,
        );
    });
  }

  async function expectedCompare(dir, base, head, path) {
    const baseOid = await resolve(dir, base);
    const headOid = await resolve(dir, head);
    const mb = await h.git(["merge-base", baseOid, headOid], {
      cwd: dir,
      allowFailure: true,
    });
    if (mb.code !== 0)
      return { base: baseOid, head: headOid, merge_base: null };
    const mergeBase = mb.stdout.toString().trim();
    const [behind, ahead] = (
      await git(dir, [
        "rev-list",
        "--left-right",
        "--count",
        `${baseOid}...${headOid}`,
      ])
    )
      .split(/\s+/)
      .map(Number);
    const spec = path ? ["--", path] : [];
    const raw = (
      await gitRaw(dir, [
        "diff",
        "--raw",
        "-z",
        "--no-abbrev",
        "-M",
        mergeBase,
        headOid,
        ...spec,
      ])
    )
      .toString("utf8")
      .split("\0");
    const files = [];
    for (let i = 0; i < raw.length - 1; ) {
      const [oldMode, newMode, oldOid, newOid, code] = raw[i]
        .slice(1)
        .split(" ");
      const letter = code[0];
      const status = {
        A: "added",
        M: "modified",
        D: "deleted",
        R: "renamed",
        T: "type_changed",
      }[letter];
      assert.ok(status, `Unexpected diff status ${code}`);
      const file = {
        status,
        old_mode: oldMode,
        new_mode: newMode,
        old_oid: oldOid,
        new_oid: newOid,
      };
      if (letter === "R") {
        file.old_path = raw[i + 1];
        file.path = raw[i + 2];
        i += 3;
      } else {
        file.path = raw[i + 1];
        i += 2;
      }
      files.push(file);
    }
    const numstat = (
      await gitRaw(dir, [
        "diff",
        "--numstat",
        "-z",
        "-M",
        mergeBase,
        headOid,
        ...spec,
      ])
    )
      .toString("utf8")
      .split("\0");
    for (let i = 0, f = 0; i < numstat.length - 1; f++) {
      const [added, deleted, rest] = numstat[i].split("\t");
      i += rest === "" ? 3 : 1;
      const file = files[f];
      file.binary = added === "-";
      file.additions = file.binary ? 0 : Number(added);
      file.deletions = file.binary ? 0 : Number(deleted);
    }
    const patch = (
      await gitRaw(dir, [
        "diff",
        "-M",
        "--no-color",
        mergeBase,
        headOid,
        ...spec,
      ])
    ).toString("utf8");
    // Git prints a type change as two patches, a deletion then an addition;
    // the expected hunks for that file are both, in that order.
    const blocks = patch.split(/^(?=diff --git )/m).filter(Boolean);
    let b = 0;
    for (const file of files) {
      const count = file.status === "type_changed" ? 2 : 1;
      file.hunks = hunks(blocks.slice(b, b + count).join(""));
      b += count;
    }
    assert.equal(b, blocks.length, "git diff block count");
    return {
      base: baseOid,
      head: headOid,
      merge_base: mergeBase,
      ahead,
      behind,
      files,
    };
  }

  // `patched(i, file)`: true requires Git's hunks, false requires no patch,
  // undefined leaves the patch unasserted unless one is present.
  function assertCompare(
    actual,
    expected,
    label,
    { patch = true, patched = () => true } = {},
  ) {
    assert.equal(actual.base, expected.base, `${label}: base`);
    assert.equal(actual.head, expected.head, `${label}: head`);
    assert.equal(
      actual.merge_base,
      expected.merge_base,
      `${label}: merge_base`,
    );
    if (expected.merge_base === null) return;
    assert.equal(actual.ahead, expected.ahead, `${label}: ahead`);
    assert.equal(actual.behind, expected.behind, `${label}: behind`);
    assert.ok(
      actual.limits && typeof actual.limits === "object",
      `${label}: limits`,
    );
    const files = actual.files;
    assert.ok(Array.isArray(files), `${label}: files`);
    assert.equal(
      files.length,
      Math.min(expected.files.length, LIMITS.listed),
      `${label}: file count`,
    );
    files.forEach((a, i) => {
      const e = expected.files[i];
      const at = `${label}: file ${i} (${e.path})`;
      assert.equal(a.status, e.status, `${at} status`);
      assert.equal(a.path, e.path, `${at} path`);
      assert.equal(a.old_path ?? undefined, e.old_path, `${at} old_path`);
      assert.equal(orZero(a.old_oid), e.old_oid, `${at} old_oid`);
      assert.equal(orZero(a.new_oid), e.new_oid, `${at} new_oid`);
      assert.ok(
        sameMode(a.old_mode, e.old_mode),
        `${at} old_mode ${a.old_mode}`,
      );
      assert.ok(
        sameMode(a.new_mode, e.new_mode),
        `${at} new_mode ${a.new_mode}`,
      );
      assert.equal(a.binary, e.binary, `${at} binary`);
      assert.equal(a.additions, e.additions, `${at} additions`);
      assert.equal(a.deletions, e.deletions, `${at} deletions`);
      if (!patch) {
        assert.ok(!a.patch, `${at}: patch without patch=true`);
        return;
      }
      const want = e.binary ? false : patched(i, e);
      if (want === false) assert.ok(!a.patch, `${at}: patch must be omitted`);
      else if (want === true || a.patch)
        assert.equal(
          hunks(a.patch ?? ""),
          e.hunks,
          `${at}: patch hunks differ`,
        );
    });
  }

  // ---------- Checks ----------

  await check("ReadAPI: commits match git cat-file", async () => {
    await fixtures();
    const all = (await git(dirs.hist, ["rev-list", "--all"])).split("\n");
    for (const oid of all) {
      assertCommit(
        await read("commit", ids.hist, oid),
        await expectedCommit(dirs.hist, oid),
        oid,
      );
    }
    const encoded = await expectedCommit(
      dirs.hist,
      await git(dirs.hist, ["log", "-1", "--format=%H", "--grep=^Caf", "main"]),
    );
    assert.equal(
      encoded.message_encoding,
      "ISO-8859-1",
      "Fixture lacks an encoding header",
    );
    assert.ok(encoded.message.includes("�"), "Fixture message is not Latin-1");
  });

  await check(
    "ReadAPI: log order and pagination match git rev-list",
    async () => {
      await fixtures();
      for (const rev of [
        "main",
        "refs/heads/main",
        "feature",
        "cc-x",
        "v1.0",
        "orphan",
      ]) {
        await assertLog(rev, undefined, 7);
      }
      await assertLog(await resolve(dirs.hist, "main~3"), undefined, 100);
      const page = await read("log", ids.hist, { rev: "main" });
      const total = Number(
        await git(dirs.hist, ["rev-list", "--count", "main"]),
      );
      assert.ok(total > 30, "Fixture needs more than 30 commits");
      assert.equal(page.commits.length, 30, "Default limit is 30");
      assert.ok(page.next_cursor, "A cursor follows a full default page");
      assert.ok(sdk?.Litegit, "Build the SDK before running read API checks");
      const iteratorClient = new sdk.Litegit({ baseUrl, token: tokens.hist });
      const expected = (await git(dirs.hist, ["rev-list", "main"])).split("\n");
      const pages = [];
      let pageCount = 0;
      for await (const next of iteratorClient.logPages(ids.hist, {
        rev: "main",
        limit: 7,
      })) {
        assert.ok(
          ++pageCount <= PAGE_LIMIT,
          "SDK page iterator did not terminate",
        );
        pages.push(...next.commits.map((commit) => commit.oid));
      }
      assert.deepEqual(pages, expected, "SDK logPages follows cursors");
      const commits = [];
      for await (const commit of iteratorClient.logIterator(ids.hist, {
        rev: "main",
        limit: 7,
      })) {
        assert.ok(
          commits.length < expected.length,
          "SDK commit iterator did not terminate",
        );
        commits.push(commit.oid);
      }
      assert.deepEqual(commits, expected, "SDK logIterator flattens pages");
    },
  );

  await check("ReadAPI: path history matches git log -- <path>", async () => {
    await fixtures();
    for (const path of [
      "src/main.js",
      "src/app.js",
      "docs",
      "README.md",
      "feature.txt",
      "data.bin",
      "link",
      "a-",
      "vendor/lib",
      "cc-x.txt",
    ])
      for (const rev of ["main", "cc-y"]) await assertLog(rev, path, 4);
    await assertLog("main", "notes", 5);
  });

  async function assertLog(rev, path, limit) {
    const resolved = await resolve(dirs.hist, rev);
    const expected = (
      await git(dirs.hist, [
        "rev-list",
        resolved,
        ...(path ? ["--", path] : []),
      ])
    )
      .split("\n")
      .filter(Boolean);
    const label = `log ${rev}${path ? ` -- ${path}` : ""}`;
    const seen = [];
    let cursor;
    for (let pages = 0; ; pages++) {
      assert.ok(pages < PAGE_LIMIT, `${label}: pagination does not end`);
      const page = await read("log", ids.hist, { rev, path, limit, cursor });
      assert.equal(page.resolved, resolved, `${label}: resolved`);
      assert.ok(page.commits.length <= limit, `${label}: page over limit`);
      for (const commit of page.commits) {
        assertCommit(
          commit,
          await expectedCommit(dirs.hist, commit.oid),
          `${label} ${commit.oid}`,
        );
        seen.push(commit.oid);
      }
      if (!page.next_cursor) break;
      cursor = page.next_cursor;
    }
    assert.deepEqual(
      seen,
      expected,
      `${label}: commits or order differ from git rev-list`,
    );
  }

  await check("ReadAPI: trees match git ls-tree", async () => {
    await fixtures();
    for (const rev of [
      "main",
      "v1.0",
      await resolve(dirs.hist, "main~2"),
      "feature",
    ])
      for (const path of ["", "src", "docs", "a", "vendor"]) {
        const exists = await h.git(["cat-file", "-e", `${rev}:${path}`], {
          cwd: dirs.hist,
          allowFailure: true,
        });
        if (exists.code !== 0) continue;
        for (const recursive of [false, true]) {
          const tree = await read("tree", ids.hist, {
            rev,
            ...(path ? { path } : {}),
            recursive,
          });
          const label = `tree ${rev}:${path}${recursive ? " -r" : ""}`;
          assert.equal(
            tree.resolved,
            await resolve(dirs.hist, rev),
            `${label}: resolved`,
          );
          if (path) assert.equal(tree.path, path, `${label}: path`);
          assert.equal(tree.truncated, false, `${label}: truncated`);
          assertEntries(
            tree.entries,
            await expectedTree(dirs.hist, rev, path, recursive),
            label,
          );
        }
      }
    // The fixture covers every entry kind the contract names.
    const root = await expectedTree(dirs.hist, "main", "", true);
    for (const type of ["blob", "symlink", "commit", "tree"])
      assert.ok(
        root.some((e) => e.type === type),
        `Fixture lacks a ${type}`,
      );
  });

  await check(
    "ReadAPI: recursive tree truncates at 10,000 entries",
    async () => {
      await fixtures();
      const wide = client(tokens.wide);
      const tree = await wide("tree", ids.wide, {
        rev: "main",
        recursive: true,
      });
      assert.equal(tree.truncated, true, "truncated");
      const all = await expectedTree(dirs.wide, "main", "", true);
      assert.ok(all.length > TREE_CAP, "Fixture is not wide enough");
      assertEntries(tree.entries, all.slice(0, TREE_CAP), "wide -r");
      const flat = await wide("tree", ids.wide, {
        rev: "main",
        path: "wide/d07",
      });
      assert.equal(flat.truncated, false);
      assertEntries(
        flat.entries,
        await expectedTree(dirs.wide, "main", "wide/d07", false),
        "wide/d07",
      );
    },
  );

  // Pairs with a unique merge base; criss-cross ties are the merge-base check's.
  const PAIRS = [
    ["c1", "main"],
    ["c2", "c3"],
    ["c3", "c4"],
    ["v1.0", "feature"],
    ["feature", "main"],
    ["main", "feature"],
    ["c4", "cc-y"],
    ["cc-y", "main"],
    ["before-type-change", "after-type-change"],
    ["c1", "c2"],
  ];

  await check(
    "ReadAPI: compare files and numstat match git diff -M",
    async () => {
      await fixtures();
      const statuses = new Set();
      for (const [base, head] of PAIRS) {
        const actual = await read("compare", ids.hist, { base, head });
        const expected = await expectedCompare(dirs.hist, base, head);
        assertCompare(actual, expected, `compare ${base}...${head}`, {
          patch: false,
        });
        assert.equal(
          actual.truncated,
          false,
          `compare ${base}...${head}: truncated`,
        );
        for (const f of expected.files) statuses.add(f.status);
      }
      for (const status of [
        "added",
        "modified",
        "deleted",
        "renamed",
        "type_changed",
      ])
        assert.ok(statuses.has(status), `Fixture lacks a ${status} file`);
      for (const path of ["docs", "notes"]) {
        const actual = await read("compare", ids.hist, {
          base: "c1",
          head: "main",
          path,
        });
        assertCompare(
          actual,
          await expectedCompare(dirs.hist, "c1", "main", path),
          `compare c1...main -- ${path}`,
          { patch: false },
        );
      }
      // Unrelated histories have no merge base; a 200 must say so.
      const unrelated = await http(
        `/api/v1/repos/${ids.hist}/compare`,
        tokens.hist,
        {
          base: "main",
          head: "orphan",
        },
      );
      if (unrelated.status === 200)
        assert.equal(unrelated.body.merge_base, null, "unrelated merge_base");
      else assertError(unrelated, [400, 404, 422], "unrelated compare");
    },
  );

  await check("ReadAPI: compare patches match git diff -M hunks", async () => {
    await fixtures();
    for (const [base, head] of PAIRS) {
      const actual = await read("compare", ids.hist, {
        base: base,
        head: head,
        patch: true,
      });
      assertCompare(
        actual,
        await expectedCompare(dirs.hist, base, head),
        `patch ${base}...${head}`,
      );
    }
    const binary = await expectedCompare(dirs.hist, "c1", "main");
    assert.ok(
      binary.files.some((f) => f.binary),
      "Fixture lacks a binary change",
    );
    assert.ok(
      binary.files.some((f) => f.status === "renamed" && f.hunks),
      "Fixture lacks a rename with edits",
    );
    assert.ok(
      binary.files.some((f) =>
        f.hunks.includes("\\ No newline at end of file"),
      ),
      "Fixture lacks a missing final newline",
    );
  });

  await check("ReadAPI: compare limits and truncation", async () => {
    await fixtures();
    const wide = client(tokens.wide);
    const cases = [
      // 350 small files: patches for the first 300 only.
      ["limit-files", (i) => i < LIMITS.files],
      // 3,100 files: 3,000 listed, the first 300 with patches.
      ["limit-many", (i) => i < LIMITS.files],
      // Two 15,000-line files: the second would pass 20,000 changed lines.
      ["limit-lines", (i) => i === 0],
      // One 600 KB patch over the 500 KiB per-file limit. The contract does
      // not say whether later files keep theirs, so those stay unasserted.
      [
        "limit-size",
        (_i, e) => (e.path.endsWith("big.txt") ? false : undefined),
      ],
      // Three 400 KB patches: the third would pass 1 MiB in total.
      ["limit-total", (i) => i < 2],
    ];
    for (const [head, patched] of cases) {
      const actual = await wide("compare", ids.wide, {
        base: "main",
        head,
        patch: true,
      });
      const expected = await expectedCompare(dirs.wide, "main", head);
      assert.equal(actual.truncated, true, `${head}: truncated`);
      assertCompare(actual, expected, head, { patched });
    }
    const small = await wide("compare", ids.wide, {
      base: "main",
      head: "limit-small",
      patch: true,
    });
    assert.equal(small.truncated, false, "limit-small: truncated");
  });

  await check("ReadAPI: merge-base matches git merge-base", async () => {
    await fixtures();
    for (const [a, b] of [
      ["main", "feature"],
      ["feature", "main"],
      ["cc-x", "cc-y"],
      ["cc-y", "cc-x"],
      ["c3", "c3"],
      ["c1", "main"],
      ["v1.0", "cc-x"],
      ["main", "orphan"],
    ]) {
      const result = await read("mergeBase", ids.hist, { a: a, b: b });
      const mb = await h.git(["merge-base", a, b], {
        cwd: dirs.hist,
        allowFailure: true,
      });
      const expected = mb.code === 0 ? mb.stdout.toString().trim() : null;
      assert.equal(
        result.a,
        await resolve(dirs.hist, a),
        `merge-base ${a} ${b}: a`,
      );
      assert.equal(
        result.b,
        await resolve(dirs.hist, b),
        `merge-base ${a} ${b}: b`,
      );
      if (expected !== null) {
        const all = (await git(dirs.hist, ["merge-base", "--all", a, b])).split(
          "\n",
        );
        assert.ok(
          all.includes(result.merge_base),
          `merge-base ${a} ${b}: not a best common ancestor`,
        );
      }
      assert.equal(
        result.merge_base,
        expected,
        `merge-base ${a} ${b}: differs from git merge-base`,
      );
    }
    const all = (
      await git(dirs.hist, ["merge-base", "--all", "cc-x", "cc-y"])
    ).split("\n");
    assert.equal(all.length, 2, "Fixture lacks a criss-cross merge");
  });

  await check("ReadAPI: tokens, cache headers, and errors", async () => {
    await fixtures();
    const repo = `/api/v1/repos/${ids.hist}`;
    const main = await resolve(dirs.hist, "main");
    const c1 = await resolve(dirs.hist, "c1");
    const get = (path, params, credential = tokens.hist) =>
      http(`${repo}${path}`, credential, params);

    // Authorization: a read token works; another repository's token does not.
    for (const [credential, label] of [
      [null, "no token"],
      [tokens.wide, "token of another repository"],
      [
        `lgt_${randomBytes(8).toString("hex")}_${randomBytes(32).toString("base64url").slice(0, 43)}`,
        "unknown token",
      ],
    ]) {
      const response = await get(`/commits/${main}`, undefined, credential);
      assert.equal(response.status, 401, `${label}: HTTP ${response.status}`);
      assert.equal(response.body?.error, "unauthorized", label);
      assert.equal(response.headers.get("X-Litegit-Read-Wasm-Bytes"), null);
      assert.equal(response.headers.get("X-Litegit-Read-Lookup-Rpcs"), null);
    }
    assert.equal(
      (await get(`/commits/${main}`, undefined, token)).status,
      200,
      "admin token",
    );

    // Commit IDs only: immutable. Any branch resolution: no-store.
    const cacheCases = [
      [`/commits/${main}`, {}, IMMUTABLE],
      ["/commits", { rev: main, limit: 2 }, IMMUTABLE],
      ["/commits", { rev: "main", limit: 2 }, "no-store"],
      ["/tree", { rev: main }, IMMUTABLE],
      ["/tree", { rev: "main" }, "no-store"],
      ["/compare", { base: c1, head: main }, IMMUTABLE],
      ["/compare", { base: c1, head: "main" }, "no-store"],
      ["/compare", { base: "c1-branch", head: main }, "no-store"],
      ["/merge-base", { a: c1, b: main }, IMMUTABLE],
      ["/merge-base", { a: "feature", b: main }, "no-store"],
    ];
    for (const [path, params, expected] of cacheCases) {
      const response = await get(path, params);
      assert.equal(
        response.headers.get("X-Litegit-Read-Tracked-Bytes"),
        null,
        "repository tokens do not expose diagnostics",
      );
      assert.equal(response.headers.get("X-Litegit-Read-Wasm-Bytes"), null);
      assert.equal(response.headers.get("X-Litegit-Read-Lookup-Rpcs"), null);
      assert.equal(
        response.status,
        200,
        `${path} ${JSON.stringify(params)}: HTTP ${response.status} ${redact(response.text.slice(0, 200))}`,
      );
      assert.equal(
        response.headers.get("cache-control"),
        expected,
        `${path} ${JSON.stringify(params)}: Cache-Control`,
      );
    }
    const branch = await get("/tree", { rev: "main" });
    assert.equal(
      branch.body.resolved,
      main,
      "branch resolution reports the commit",
    );

    const missing = "f".repeat(40);
    for (const [path, params] of [
      [`/commits/${missing}`, {}],
      ["/commits", { rev: "no-such-branch" }],
      ["/commits", { rev: missing }],
      ["/tree", { rev: "main", path: "no/such/dir" }],
      ["/tree", { rev: "no-such-branch" }],
      ["/compare", { base: "main", head: "no-such-branch" }],
      ["/merge-base", { a: "main", b: missing }],
    ])
      assertError(
        await get(path, params),
        [404],
        `${path} ${JSON.stringify(params)}`,
        "not_found",
      );
    for (const [path, params] of [
      ["/commits/not-an-oid", {}],
      [`/commits/${main.toUpperCase()}x`, {}],
      ["/commits", {}],
      ["/commits", { rev: "main", limit: 0 }],
      ["/commits", { rev: "main", limit: 101 }],
      ["/commits", { rev: "main", limit: "ten" }],
      ["/tree", {}],
      ["/tree", { rev: "main", recursive: "maybe" }],
      ["/compare", { base: "main" }],
      ["/compare", { base: "main", head: "feature", patch: "yes" }],
      ["/merge-base", { a: "main" }],
    ])
      assertError(
        await get(path, params),
        [400],
        `${path} ${JSON.stringify(params)}`,
      );
  });

  await check(
    "ReadAPI: cursors are bound to repo, rev, path, and commit",
    async () => {
      await fixtures();
      const repo = `/api/v1/repos/${ids.hist}/commits`;
      const first = await read("log", ids.hist, { rev: "main", limit: 3 });
      const cursor = first.next_cursor;
      assert.ok(cursor, "main has more than one page");
      const main = await resolve(dirs.hist, "main");
      const reject = async (params, credential, path = repo) =>
        assertError(
          await http(path, credential, { limit: 3, ...params }),
          [400],
          `cursor with ${JSON.stringify(params)}`,
          "invalid_cursor",
        );
      await reject({ rev: "feature", cursor }, tokens.hist);
      await reject({ rev: main, cursor }, tokens.hist);
      await reject({ rev: "main", path: "docs", cursor }, tokens.hist);
      await reject(
        { rev: "main", cursor },
        tokens.wide,
        `/api/v1/repos/${ids.wide}/commits`,
      );
      await reject({ rev: "main", cursor: "not-a-cursor" }, tokens.hist);
      await reject({ rev: "main", cursor: `${cursor}x` }, tokens.hist);
      // The same parameters continue where the first page stopped.
      const next = await read("log", ids.hist, {
        rev: "main",
        limit: 3,
        cursor,
      });
      const expected = (
        await git(dirs.hist, ["rev-list", "--max-count=6", main])
      ).split("\n");
      assert.deepEqual(
        [...first.commits, ...next.commits].map((c) => c.oid),
        expected,
        "second page",
      );

      // A branch that moves between pages invalidates its cursor.
      const before = await read("log", ids.hist, { rev: "moving", limit: 2 });
      assert.ok(before.next_cursor, "moving has more than one page");
      const tip = await resolve(dirs.hist, "moving");
      const moved = await git(dirs.hist, [
        "commit-tree",
        "-p",
        tip,
        "-m",
        "Move the branch",
        `${tip}^{tree}`,
      ]);
      await h.git(["update-ref", "refs/heads/moving", moved, tip], {
        cwd: dirs.hist,
      });
      await h.git(["push", "-q", h.remoteUrl(ids.hist), "moving"], {
        cwd: dirs.hist,
      });
      await reject(
        { rev: "moving", limit: 2, cursor: before.next_cursor },
        tokens.hist,
      );
      const after = await read("log", ids.hist, { rev: "moving", limit: 2 });
      assert.equal(
        after.resolved,
        moved,
        "moved branch resolves to the new tip",
      );
    },
  );

  console.log(
    `Read API calls: ${[...coverage].map(([op, via]) => `${op} via ${via}`).join(", ")}`,
  );
}

function assertError(response, statuses, label, code) {
  assert.ok(
    statuses.includes(response.status),
    `${label}: HTTP ${response.status}, expected ${statuses.join(" or ")}`,
  );
  assert.match(
    response.body?.error ?? "",
    /^[a-z][a-z0-9_]*$/,
    `${label}: error code`,
  );
  if (code) assert.equal(response.body.error, code, `${label}: error code`);
}

// Hunk lines only: headers may be normalized, and a type change has two
// patches whose second header sits between the hunks.
function hunks(patch) {
  const kept = [];
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) inHunk = false;
    else if (line.startsWith("@@")) inHunk = true;
    if (inHunk) kept.push(line);
  }
  return kept.join("\n").replace(/\n$/, "");
}

const orZero = (oid) => (oid === null || oid === undefined ? ZERO : oid);

function sameMode(actual, expected) {
  const want = Number.parseInt(expected, 8);
  if (actual === null || actual === undefined) return want === 0;
  if (typeof actual === "number") return actual === want;
  return /^[0-7]{1,6}$/.test(actual) && Number.parseInt(actual, 8) === want;
}

// ---------- Fixture builders ----------

const lines = (count, prefix, width = 0) =>
  Array.from({ length: count }, (_, i) => `${prefix} ${i}`.padEnd(width, "x"))
    .join("\n")
    .concat("\n");

async function put(dir, path, data, mode) {
  const full = join(dir, path);
  await mkdir(dirname(full), { recursive: true });
  await rm(full, { force: true });
  await writeFile(full, data);
  if (mode !== undefined) await chmod(full, mode);
}

// History: renames with and without edits, a revert, merges, a criss-cross,
// an unrelated root, a type change, a mode change, a submodule entry, a binary
// file, Latin-1 and verbatim messages, clock skew, and more than 30 commits.
async function buildHistory(h, dir) {
  const t0 = 1_700_000_000;
  let tick = 0;
  const env = (author, committer, tz = ["+0530", "-0700"]) => ({
    ...h.env,
    GIT_AUTHOR_DATE: `@${author} ${tz[0]}`,
    GIT_COMMITTER_DATE: `@${committer} ${tz[1]}`,
  });
  const run = (args, options = {}) => h.git(args, { cwd: dir, ...options });
  async function commit(message, { skew = 0, authorSkew = 0, args = [] } = {}) {
    tick += 3600;
    await run(["add", "-A"]);
    await run(
      [
        "commit",
        "-q",
        "--allow-empty",
        ...args,
        ...(message === null ? [] : ["-m", message]),
      ],
      {
        env: env(t0 + tick + authorSkew, t0 + tick + skew),
      },
    );
    return (await run(["rev-parse", "HEAD"])).stdout.toString().trim();
  }
  const mark = (name) => run(["tag", name]);

  await h.git(["init", "-q", "-b", "main", dir], { cwd: h.work });
  await put(dir, "README.md", lines(5, "readme"));
  await put(dir, "src/app.js", lines(40, "const line ="));
  await put(dir, "docs/guide.md", lines(30, "guide"));
  await put(dir, "bin/run.sh", "#!/bin/sh\necho run\n", 0o755);
  await symlink("src/app.js", join(dir, "link"));
  await put(dir, "a.b", "dot\n");
  await put(dir, "a/x.txt", "nested\n");
  await put(dir, "a-", "dash\n");
  await put(dir, "naïve.txt", "unicode name\n");
  await put(dir, "data.bin", Buffer.from([0x50, 0x4b, 0, 1, 2, 3, 0, 255, 10]));
  await put(dir, "empty.txt", "");
  await put(dir, "crlf.txt", "one\r\ntwo\r\n");
  await put(dir, "no-newline.txt", "first\nlast without newline");
  await commit("Initial files");
  await mark("c1");

  const app = lines(40, "const line =").split("\n");
  app[4] = "const changed = 5;";
  app[29] = "const changed = 30;";
  await put(dir, "src/app.js", app.join("\n"));
  await put(dir, "no-newline.txt", "first\nsecond\nlast still without newline");
  await commit("Edit app and a file without a final newline");
  await mark("c2");

  await run(["mv", "src/app.js", "src/main.js"]);
  app[0] = "// renamed and edited";
  app[20] = "const edited = 21;";
  await put(dir, "src/main.js", app.join("\n"));
  await commit("Rename app.js to main.js with edits");
  await mark("c3");

  await run(["mv", "docs/guide.md", "docs/manual.md"]);
  await symlink("manual.md", join(dir, "docs/latest"));
  await commit("Rename the guide exactly");
  await mark("c4");
  await run(["tag", "-a", "-m", "Version 1.0", "v1.0"], {
    env: env(t0 + tick, t0 + tick),
  });

  // Criss-cross: x1 and y1 each merged into the other's branch.
  await run(["switch", "-q", "-c", "cc-x"]);
  await put(dir, "cc-x.txt", "x side\n");
  await commit("x1");
  await run(["switch", "-q", "-c", "cc-y", "c4"]);
  await put(dir, "cc-y.txt", "y side\n");
  await commit("y1");
  const y1 = (await run(["rev-parse", "HEAD"])).stdout.toString().trim();
  await run(["switch", "-q", "cc-x"]);
  tick += 3600;
  await run(["merge", "-q", "--no-ff", "-m", "Merge y1 into x", y1], {
    env: env(t0 + tick, t0 + tick),
  });
  await run(["switch", "-q", "cc-y"]);
  tick += 3600;
  await run(["merge", "-q", "--no-ff", "-m", "Merge x1 into y", "cc-x~1"], {
    env: env(t0 + tick, t0 + tick),
  });
  await put(dir, "cc-x.txt", "x side, edited on y\n");
  await commit("Edit x file on y");

  await run(["switch", "-q", "-c", "feature", "c4"]);
  const main = app.slice();
  main[1] = "// feature edit";
  await put(dir, "src/main.js", main.join("\n"));
  await commit("Feature edits main.js");
  await put(dir, "feature.txt", lines(3, "feature"));
  await commit("Feature adds a file", { skew: -7200 });

  await run(["switch", "-q", "main"]);
  await put(dir, "README.md", lines(6, "readme"));
  const m1 = await commit("Edit README");
  await put(
    dir,
    "data.bin",
    Buffer.from([0x50, 0x4b, 0, 9, 9, 9, 0, 1, 10, 0]),
  );
  await commit("Change binary data");
  tick += 3600;
  await run(["merge", "-q", "--no-ff", "-m", "Merge feature", "feature"], {
    env: env(t0 + tick, t0 + tick),
  });
  tick += 3600;
  await run(["revert", "--no-edit", m1], { env: env(t0 + tick, t0 + tick) });
  await mark("before-type-change");

  await rm(join(dir, "link"));
  await put(dir, "link", "now a regular file\n");
  await chmod(join(dir, "bin/run.sh"), 0o644);
  await rm(join(dir, "a-"));
  await commit("Replace the symlink, drop the executable bit, delete a-");
  await mark("after-type-change");

  // An empty directory keeps the unpopulated gitlink through `git add -A`.
  await mkdir(join(dir, "vendor/lib"), { recursive: true });
  await run([
    "update-index",
    "--add",
    "--cacheinfo",
    `160000,${"1234567890".repeat(4)},vendor/lib`,
  ]);
  await run(["commit", "-q", "-m", "Add a submodule entry"], {
    env: env(t0 + tick + 1800, t0 + tick + 1800),
  });
  tick += 3600;

  const latin1 = join(h.work, "latin1-message.txt");
  await writeFile(
    latin1,
    Buffer.from("Caf\xe9 au lait\n\nCr\xe8me br\xfbl\xe9e\n", "latin1"),
  );
  await run(
    [
      "-c",
      "i18n.commitEncoding=ISO-8859-1",
      "commit",
      "-q",
      "--allow-empty",
      "-F",
      latin1,
    ],
    {
      env: env(t0 + tick, t0 + tick),
    },
  );
  await commit("Subject\n\n  indented body  \n\n\n", {
    args: ["--cleanup=verbatim"],
  });
  await commit("", { args: ["--allow-empty-message"] });

  // Many commits with author and committer clock skew.
  for (let i = 0; i < 28; i++) {
    await put(dir, `notes/n${i % 5}.txt`, lines(i + 1, `note ${i}`));
    if (i === 11) await put(dir, "a-", "dash is back\n");
    await commit(`Note ${i}`, {
      skew: i % 7 === 3 ? -50_000 : 0,
      authorSkew: (i % 4) * -9000,
    });
  }
  await run(["branch", "c1-branch", "c1"]);
  await run(["branch", "moving", "main~5"]);

  await run(["switch", "-q", "--orphan", "orphan"]);
  await run(["rm", "-rq", "--cached", "."], { allowFailure: true });
  await run(["clean", "-fdxq"]);
  await put(dir, "other.txt", "unrelated\n");
  await commit("Unrelated root");
  await run(["switch", "-q", "-f", "main"]);
}

// Wide: more than 10,000 files, plus branches that exceed each compare limit.
// Written with fast-import, which is much faster than a work tree.
async function buildWide(h, dir) {
  await h.git(["init", "-q", "--bare", "-b", "main", dir], { cwd: h.work });
  const chunks = [];
  let mark = 0;
  const blob = (data) => {
    mark++;
    const bytes = Buffer.from(data);
    chunks.push(
      Buffer.from(`blob\nmark :${mark}\ndata ${bytes.length}\n`),
      bytes,
      Buffer.from("\n"),
    );
    return mark;
  };
  let time = 1_700_000_000;
  const commit = (ref, message, files, from) => {
    time += 60;
    const marks = files.map(([path, data]) => [path, blob(data)]);
    mark++;
    chunks.push(
      Buffer.from(
        `commit ${ref}\nmark :${mark}\ncommitter Litegit E2E <e2e@litegit.invalid> ${time} +0000\ndata ${Buffer.byteLength(message)}\n${message}\n${from ? `from ${from}\n` : ""}${marks
          .map(([path, m]) => `M 100644 :${m} ${path}\n`)
          .join("")}\n`,
      ),
    );
    return `:${mark}`;
  };
  const base = [];
  for (let i = 0; i < 10_050; i++)
    base.push([
      `wide/d${String(Math.floor(i / 100)).padStart(2, "0")}/f${String(i).padStart(5, "0")}.txt`,
      `wide file ${i}\n`,
    ]);
  for (let i = 0; i < 350; i++)
    base.push([
      `limit/files/f${String(i).padStart(4, "0")}.txt`,
      `one\ntwo ${i}\nthree\n`,
    ]);
  for (const name of ["a", "b"])
    base.push([`limit/lines/${name}.txt`, "base\n"]);
  for (const name of ["big", "small"])
    base.push([`limit/size/${name}.txt`, "base\n"]);
  for (const name of ["t1", "t2", "t3"])
    base.push([`limit/total/${name}.txt`, "base\n"]);
  base.push(["limit/small.txt", "small\n"]);
  const root = commit("refs/heads/main", "Wide base", base);
  commit(
    "refs/heads/limit-files",
    "Change 350 files",
    Array.from({ length: 350 }, (_, i) => [
      `limit/files/f${String(i).padStart(4, "0")}.txt`,
      `one\nchanged ${i}\nthree\n`,
    ]),
    root,
  );
  commit(
    "refs/heads/limit-many",
    "Add 3,100 files",
    Array.from({ length: 3100 }, (_, i) => [
      `limit/many/f${String(i).padStart(5, "0")}.txt`,
      `many ${i}\n`,
    ]),
    root,
  );
  commit(
    "refs/heads/limit-lines",
    "Two 15,000-line files",
    ["a", "b"].map((n) => [`limit/lines/${n}.txt`, lines(15_000, n)]),
    root,
  );
  commit(
    "refs/heads/limit-size",
    "One patch over 500 KiB",
    [
      ["limit/size/big.txt", lines(6000, "big", 100)],
      ["limit/size/small.txt", "small change\n"],
    ],
    root,
  );
  commit(
    "refs/heads/limit-total",
    "Three 400 KB patches",
    ["t1", "t2", "t3"].map((n) => [
      `limit/total/${n}.txt`,
      lines(4000, n, 100),
    ]),
    root,
  );
  commit(
    "refs/heads/limit-small",
    "A small change",
    [["limit/small.txt", "small, changed\n"]],
    root,
  );
  await h.git(["fast-import", "--quiet"], {
    cwd: dir,
    input: Buffer.concat(chunks),
  });
}
