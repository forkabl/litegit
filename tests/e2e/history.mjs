import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { access, mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { deflateSync } from "node:zlib";

const root = resolve("."),
  art = join(root, "core/target/e2e-history");
await mkdir(art, { recursive: true });
const env = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  LC_ALL: "C",
  GIT_AUTHOR_NAME: "Read API",
  GIT_AUTHOR_EMAIL: "e2e@litegit.invalid",
  GIT_COMMITTER_NAME: "Read API",
  GIT_COMMITTER_EMAIL: "e2e@litegit.invalid",
  GIT_AUTHOR_DATE: "1700000000 +0530",
  GIT_COMMITTER_DATE: "1700000000 +0530",
};
async function command(
  cmd,
  args,
  { cwd = root, input, output, inputFile, allowed = false, extra = {} } = {},
) {
  const start = performance.now();
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, {
      cwd,
      env: { ...env, ...extra },
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    let killed = false,
      killTimer;
    const timer = setTimeout(() => {
      killed = true;
      try {
        process.kill(-p.pid, "SIGTERM");
      } catch {}
      killTimer = setTimeout(() => {
        try {
          process.kill(-p.pid, "SIGKILL");
        } catch {}
      }, 2000);
    }, 180000);
    const out = [],
      err = [];
    const file = output ? createWriteStream(output) : null;
    if (file) p.stdout.pipe(file);
    else p.stdout.on("data", (b) => out.push(b));
    p.stderr.on("data", (b) => err.push(b));
    p.on("error", (error) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      reject(error);
    });
    p.on("close", async (code) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      if (file && !file.writableFinished)
        await new Promise((r) => file.on("finish", r));
      const result = {
        code: killed ? 124 : (code ?? 1),
        stdout: Buffer.concat(out),
        stderr: Buffer.concat(err).toString(),
        ms: performance.now() - start,
      };
      if (result.code && !allowed)
        reject(new Error(`${cmd} ${args.join(" ")}: ${result.stderr}`));
      else resolve(result);
    });
    p.stdin.on("error", () => {});
    if (inputFile) createReadStream(inputFile).pipe(p.stdin);
    else p.stdin.end(input);
  });
}
const git = (repo, args, opts = {}) =>
  command("git", ["-C", repo, ...args], opts);
const text = async (repo, args, opts) =>
  (await git(repo, args, opts)).stdout.toString().trim();
const rows = [];
let checks = 0;
let ordinal = 0;
async function run(
  runtime,
  dir,
  query,
  limits = {},
  cursorIn = "-",
  fault = "",
) {
  const output = join(art, `cursor-${ordinal++}.bin`);
  const args = [
    dir,
    JSON.stringify(query),
    JSON.stringify(limits),
    cursorIn,
    output,
    fault,
  ];
  let r;
  if (runtime === "wasm")
    r = await command(
      process.execPath,
      ["tests/e2e/history-host.mjs", ...args],
      { allowed: true },
    );
  else
    r = await command(
      "/usr/bin/time",
      [
        process.platform === "darwin" ? "-l" : "-v",
        "core/target/release/read-api",
        ...args,
      ],
      { allowed: true },
    );
  if (r.code) {
    let error;
    try {
      error = JSON.parse(r.stderr.split("\n").find((l) => l.startsWith("{")));
    } catch {
      error = { code: "Host", message: r.stderr };
    }
    return { ...r, error };
  }
  const value = JSON.parse(r.stdout.toString());
  const rss = r.stderr.match(
    process.platform === "darwin"
      ? /(\d+)\s+maximum resident set size/
      : /Maximum resident set size \(kbytes\):\s*(\d+)/,
  );
  return {
    ...r,
    value,
    cursor: output,
    rss: rss
      ? Number(rss[1]) * (process.platform === "darwin" ? 1 : 1024)
      : null,
  };
}
async function checked(
  name,
  runtime,
  dir,
  query,
  verify,
  limits = {},
  cursor = "-",
) {
  const r = await run(runtime, dir, query, limits, cursor);
  assert.equal(r.code, 0, JSON.stringify({ query, error: r.error }));
  await verify(r.value.result, r);
  checks++;
  rows.push({
    corpus: name,
    runtime,
    operation: query.op,
    objects: r.value.summary.objects,
    time_ms: Math.round(r.ms),
    requests: r.value.summary.lookup_requests + r.value.summary.range_requests,
    read_bytes: r.value.summary.range_bytes,
    tracked_mib: +(r.value.summary.peak_tracked_memory / 2 ** 20).toFixed(2),
    rss_mib: r.rss ? +(r.rss / 2 ** 20).toFixed(2) : null,
    wasm_mib: r.value.wasm_linear_memory
      ? +(r.value.wasm_linear_memory / 2 ** 20).toFixed(2)
      : null,
  });
  return r;
}
async function store(name, repo, head) {
  const dir = join(art, `${name}-store`);
  await mkdir(dir, { recursive: true });
  const pack = join(dir, "source.pack");
  await git(
    repo,
    [
      "pack-objects",
      "--stdout",
      "--revs",
      "--delta-base-offset",
      "--threads=1",
      "--window=32",
      "--depth=50",
    ],
    {
      input: `${[
        head,
        ...(await text(repo, ["for-each-ref", "--format=%(objectname)"])).split(
          "\n",
        ),
      ]
        .filter(Boolean)
        .join("\n")}\n`,
      output: pack,
    },
  );
  await command("git", [
    "index-pack",
    "--index-version=2",
    "-o",
    join(dir, "source.idx"),
    pack,
  ]);
  await command("core/target/release/read-api", ["--table", dir], {
    output: join(dir, "objects.json"),
  });
  return dir;
}
async function tree(repo, files) {
  const root = new Map();
  for (const [path, value] of Object.entries(files)) {
    let dir = root;
    const parts = path.split("/");
    for (const part of parts.slice(0, -1)) {
      if (!dir.has(part)) dir.set(part, new Map());
      dir = dir.get(part);
    }
    dir.set(parts.at(-1), value);
  }
  async function write(dir) {
    const records = [];
    for (const [name, value] of dir) {
      let mode, oid, type;
      if (value instanceof Map) {
        mode = "040000";
        type = "tree";
        oid = await write(value);
      } else {
        mode = value.mode ?? "100644";
        type = mode === "160000" ? "commit" : "blob";
        oid =
          value.oid ??
          (await text(repo, ["hash-object", "-w", "--stdin"], {
            input: value.bytes,
          }));
      }
      records.push(Buffer.from(`${mode} ${type} ${oid}\t${name}\0`));
    }
    return text(repo, ["mktree", "-z", "--missing"], {
      input: Buffer.concat(records),
    });
  }
  return write(root);
}
async function synthetic() {
  const repo = join(art, "synthetic");
  await rm(repo, { recursive: true, force: true });
  await mkdir(repo);
  await git(repo, ["init", "-q", "-b", "main"]);
  const old = {
    "a.txt": { bytes: "one\ntwo\nthree\n" },
    "dir/old.txt": {
      bytes: Array.from(
        { length: 80 },
        (_, i) => `long repeated unique ${i}\n`,
      ).join(""),
    },
    "delete.txt": { bytes: "deleted\n" },
    "mode.sh": { bytes: "#!/bin/sh\necho hi\n" },
    sym: { mode: "120000", bytes: "a.txt" },
    type: { mode: "120000", bytes: "same" },
    bin: { bytes: Buffer.from([1, 0, 3, 4]) },
    sub: { mode: "160000", oid: "f".repeat(40) },
    "no-newline": { bytes: "one\ntwo" },
  };
  const oldTree = await tree(repo, old);
  const newer = {
    ...old,
    "renamed/new.txt": {
      bytes: Array.from({ length: 80 }, (_, i) =>
        i % 10 === 0 ? `edited unique ${i}\n` : `long repeated unique ${i}\n`,
      ).join(""),
    },
    "a.txt": { bytes: "one\nnew two\nthree\n" },
    "mode.sh": { ...old["mode.sh"], mode: "100755" },
    sym: { mode: "120000", bytes: "elsewhere" },
    type: { bytes: "same" },
    bin: { bytes: Buffer.from([1, 0, 7, 8]) },
    sub: { mode: "160000", oid: "e".repeat(40) },
    "no-newline": { bytes: "one\nthree" },
    added: { bytes: "new\n" },
    empty: { bytes: "" },
  };
  delete newer["dir/old.txt"];
  delete newer["delete.txt"];
  const newTree = await tree(repo, newer);
  async function commit(t, parents, time, label) {
    return text(
      repo,
      [
        "-c",
        "commit.gpgSign=false",
        "commit-tree",
        t,
        ...parents.flatMap((p) => ["-p", p]),
      ],
      { input: `${label}\n`, extra: { GIT_COMMITTER_DATE: `${time} +0530` } },
    );
  }
  const a = await commit(oldTree, [], 1700000000, "root");
  const leftTree = await tree(repo, {
    ...old,
    "a.txt": { bytes: "left change\n" },
  });
  const left = await commit(leftTree, [a], 1700000001, "left");
  const right = await commit(newTree, [a], 1700000001, "right");
  const merge = await commit(
    newTree,
    [left, right],
    1700000002,
    "treesame merge",
  );
  const finalTree = await tree(repo, {
    ...newer,
    "a.txt": { bytes: "resolution\n" },
  });
  const head = await commit(
    finalTree,
    [merge, left],
    1699999999,
    "skewed merge",
  );
  const crossA = await commit(leftTree, [left, right], 1700000003, "crossA");
  const crossB = await commit(newTree, [right, left], 1700000003, "crossB");
  const unrelated = await commit(newTree, [], 1700000000, "unrelated");
  for (const [name, oid] of Object.entries({
    main: head,
    left,
    right,
    merge,
    crossA,
    crossB,
    unrelated,
  }))
    await git(repo, ["update-ref", `refs/heads/${name}`, oid]);
  return {
    name: "synthetic",
    repo,
    head,
    old: a,
    pairs: [
      [left, right],
      [crossA, crossB],
      [head, left],
      [head, unrelated],
    ],
    oldTree,
    newTree,
    paths: ["a.txt", "dir", "renamed", "missing", "sym", "type"],
  };
}
function person(raw) {
  const m = /^(.*) <([^>]*)> (-?\d+) ([+-]\d{4})$/.exec(raw);
  assert.ok(m);
  return { name: m[1].trim(), email: m[2], time: Number(m[3]), tz: m[4] };
}
async function commitOracle(repo, oid) {
  const raw = (await git(repo, ["cat-file", "commit", oid])).stdout;
  const split = raw.indexOf("\n\n");
  const headers = raw.subarray(0, split).toString().split("\n");
  const pick = (key) =>
    headers.find((l) => l.startsWith(`${key} `))?.slice(key.length + 1);
  return {
    oid,
    tree: pick("tree"),
    parents: headers
      .filter((l) => l.startsWith("parent "))
      .map((l) => l.slice(7)),
    author: person(pick("author")),
    committer: person(pick("committer")),
    message: raw.subarray(split + 2).toString(),
    ...(pick("encoding") ? { message_encoding: pick("encoding") } : {}),
  };
}
async function treeOracle(repo, rev, recursive) {
  const data = (
    await git(repo, [
      "ls-tree",
      ...(recursive ? ["-r", "-t"] : []),
      "-l",
      "-z",
      rev,
    ])
  ).stdout.toString();
  return data
    .split("\0")
    .filter(Boolean)
    .map((row) => {
      const split = row.indexOf("\t");
      const [mode, type, oid, size] = row.slice(0, split).trim().split(/\s+/);
      const path = row.slice(split + 1);
      return {
        name: path.split("/").at(-1),
        path,
        type: mode === "120000" ? "symlink" : type,
        mode,
        oid,
        ...(size === "-" ? {} : { size: Number(size) }),
      };
    });
}
function normalizedHunks(patch) {
  const out = [];
  let active = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      active = false;
      continue;
    }
    if (line.startsWith("@@ ")) {
      active = true;
      out.push(line);
    } else if (active) out.push(line);
  }
  return out.join("\n").replace(/\n*$/, "\n");
}
async function diffOracle(repo, a, b) {
  const fields = (
    await git(repo, ["diff", "--name-status", "-z", "-M", a, b])
  ).stdout
    .toString()
    .split("\0");
  const files = [];
  for (let i = 0; i < fields.length && fields[i]; ) {
    const s = fields[i++];
    const oldPath = s.startsWith("R") ? fields[i++] : undefined;
    const path = fields[i++];
    files.push({
      status: {
        A: "added",
        D: "deleted",
        M: "modified",
        T: "type_changed",
        R: "renamed",
      }[s[0]],
      path,
      ...(oldPath ? { old_path: oldPath } : {}),
    });
  }
  const stats = (
    await git(repo, ["diff", "--numstat", "-z", "-M", a, b])
  ).stdout
    .toString()
    .split("\0");
  const map = new Map();
  for (let i = 0; i < stats.length && stats[i]; ) {
    const [add, del, ...p] = stats[i++].split("\t");
    let path = p.join("\t");
    if (!path) {
      i++;
      path = stats[i++];
    }
    map.set(path, {
      binary: add === "-",
      additions: add === "-" ? 0 : Number(add),
      deletions: del === "-" ? 0 : Number(del),
    });
  }
  const raw = (
    await git(repo, ["diff", "--raw", "-z", "--no-abbrev", "-M", a, b])
  ).stdout
    .toString()
    .split("\0");
  const metadata = new Map();
  for (let i = 0; i < raw.length && raw[i]; ) {
    const [old_mode, new_mode, old_oid, new_oid, status] = raw[i++]
      .slice(1)
      .split(" ");
    let path = raw[i++];
    if (status.startsWith("R")) path = raw[i++];
    metadata.set(path, {
      old_mode: old_mode === "000000" ? null : old_mode,
      new_mode: new_mode === "000000" ? null : new_mode,
      old_oid: old_oid === "0".repeat(40) ? null : old_oid,
      new_oid: new_oid === "0".repeat(40) ? null : new_oid,
    });
  }
  for (const file of files) {
    Object.assign(file, map.get(file.path), metadata.get(file.path));
    const paths = [file.path, ...(file.old_path ? [file.old_path] : [])];
    file.hunks = normalizedHunks(
      (
        await git(repo, ["diff", "-M", "--no-color", a, b, "--", ...paths])
      ).stdout.toString(),
    );
  }
  return files;
}
async function corpus(c) {
  const { name, repo, head } = c;
  const dir = await store(name, repo, head);
  const commit = await commitOracle(repo, head);
  const old = c.old ?? commit.parents[0] ?? head;
  const oldCommit = await commitOracle(repo, old);
  const compareBase =
    (await git(repo, ["merge-base", old, head], { allowed: true })).stdout
      .toString()
      .trim() || null;
  const expectedDiff = await diffOracle(repo, oldCommit.tree, commit.tree);
  for (const runtime of ["native", "wasm"]) {
    await checked(name, runtime, dir, { op: "commit", oid: head }, (v) =>
      assert.deepEqual(v, commit),
    );
    const all = (await text(repo, ["rev-list", head]))
      .split("\n")
      .filter(Boolean);
    await checked(
      name,
      runtime,
      dir,
      { op: "history", oid: head, repo: name, rev: "HEAD", limit: 100 },
      (v) =>
        assert.deepEqual(
          v.commits.map((c) => c.oid),
          all.slice(0, 100),
        ),
    );
    for (const path of c.paths ?? ["README.md", "missing"]) {
      const expected = (await text(repo, ["rev-list", head, "--", path]))
        .split("\n")
        .filter(Boolean);
      await checked(
        name,
        runtime,
        dir,
        { op: "history", oid: head, repo: name, rev: "HEAD", path, limit: 100 },
        (v) =>
          assert.deepEqual(
            v.commits.map((c) => c.oid),
            expected.slice(0, v.commits.length),
          ),
      );
    }
    if (name === "synthetic") {
      let cursor = "-",
        actual = [];
      do {
        const r = await checked(
          name,
          runtime,
          dir,
          { op: "history", oid: head, repo: name, rev: "HEAD", limit: 1 },
          (v) => actual.push(...v.commits.map((c) => c.oid)),
          {},
          cursor,
        );
        cursor = r.value.cursor_size ? r.cursor : "-";
      } while (cursor !== "-");
      assert.deepEqual(actual, all);
    }
    if (name === "git-large")
      await checked(
        name,
        runtime,
        dir,
        {
          op: "history",
          oid: head,
          repo: name,
          rev: "HEAD",
          path: "README.md",
          limit: 100,
        },
        async (v) => {
          const expected = (
            await text(repo, ["rev-list", head, "--", "README.md"])
          )
            .split("\n")
            .filter(Boolean);
          assert.deepEqual(
            v.commits.map((c) => c.oid),
            expected.slice(0, v.commits.length),
          );
        },
        { reader: { base_cache_bytes: 0 } },
      );
    for (const [a, b] of c.pairs ?? [[old, head]]) {
      const expected =
        (await git(repo, ["merge-base", a, b], { allowed: true })).stdout
          .toString()
          .trim() || null;
      await checked(name, runtime, dir, { op: "merge_base", a, b }, (v) =>
        assert.equal(v.merge_base, expected),
      );
    }
    for (const recursive of [false, true]) {
      const expected = await treeOracle(repo, head, recursive);
      await checked(
        name,
        runtime,
        dir,
        { op: "tree", oid: head, recursive },
        (v) => {
          assert.deepEqual(v.entries, expected);
          assert.equal(v.truncated, false);
        },
      );
    }
    await checked(
      name,
      runtime,
      dir,
      {
        op: "tree_diff",
        old_tree: oldCommit.tree,
        new_tree: commit.tree,
        patch: true,
      },
      (v) => {
        assert.deepEqual(
          v.files.map(({ patch, ...file }) => file),
          expectedDiff.map(({ hunks, ...f }) => f),
        );
        for (const f of v.files) {
          const expected = expectedDiff.find((e) => e.path === f.path);
          if (!f.binary)
            assert.equal(
              normalizedHunks(f.patch ?? ""),
              expected.hunks,
              `${name} ${f.path}`,
            );
        }
      },
    );
    await checked(
      name,
      runtime,
      dir,
      { op: "compare", base: old, head, patch: false },
      async (v) => {
        assert.equal(v.merge_base, compareBase);
        const counts = (
          await text(repo, [
            "rev-list",
            "--left-right",
            "--count",
            `${old}...${head}`,
          ])
        )
          .split(/\s+/)
          .map(Number);
        assert.equal(v.ahead, counts[1]);
        assert.equal(v.behind, counts[0]);
      },
    );
    const missing = await run(runtime, dir, {
      op: "commit",
      oid: "0".repeat(40),
    });
    assert.equal(missing.error?.code, "MissingObject");
    checks++;
    const short = await run(
      runtime,
      dir,
      { op: "commit", oid: head },
      {},
      "-",
      "short",
    );
    assert.equal(short.error?.code, "HostRange");
    checks++;
  }
  console.log(`Verified ${name}`);
}
const synth = await synthetic();
let randomState = 17;
const rand = (n) => {
  randomState = (Math.imul(randomState, 1664525) + 1013904223) >>> 0;
  return randomState % n;
};
const fuzzFiles = {},
  fuzz = [];
for (let i = 0; i < 80; i++) {
  const before = Array.from(
    { length: 5 + rand(70) },
    () =>
      ["alpha\n", "beta\n", "gamma\n", "\n", "  indented\n", "}\n"][rand(6)],
  );
  const after = [...before];
  for (let j = 0; j < 1 + rand(12); j++) {
    const pos = rand(after.length + 1);
    after.splice(
      pos,
      rand(3),
      ...Array.from(
        { length: rand(3) },
        () =>
          ["alpha\n", "beta\n", "new value\n", "\n", "  indented\n", "}\n"][
            rand(6)
          ],
      ),
    );
  }
  let a = Buffer.from(before.join("")),
    b = Buffer.from(after.join(""));
  if (i % 3 === 0) {
    a = a.subarray(0, a.length - 1);
    b = b.subarray(0, b.length - 1);
  }
  fuzzFiles[`old-${i}`] = { bytes: a };
  fuzzFiles[`new-${i}`] = { bytes: b };
  fuzz.push({ a, b });
}
for (const [name, a, b] of [
  ["binary", Buffer.from([0, 1, 2]), Buffer.from([0, 4, 5])],
  [
    "nul7999",
    Buffer.alloc(0),
    Buffer.concat([Buffer.alloc(7999, 97), Buffer.from([0])]),
  ],
  [
    "nul8000",
    Buffer.alloc(0),
    Buffer.concat([Buffer.alloc(8000, 97), Buffer.from([0])]),
  ],
  ["invalid-utf8", Buffer.from([97, 255, 10]), Buffer.from([98, 254, 10])],
]) {
  fuzzFiles[`old-${name}`] = { bytes: a };
  fuzzFiles[`new-${name}`] = { bytes: b };
  fuzz.push({ a, b, name });
}
const fuzzTree = await tree(synth.repo, fuzzFiles);
const fuzzCommit = await text(synth.repo, ["commit-tree", fuzzTree], {
  input: "Blob oracle fixtures\n",
});
await git(synth.repo, ["update-ref", "refs/heads/blob-oracles", fuzzCommit]);
await corpus(synth);
const fuzzDir = join(art, "synthetic-store");
for (let i = 0; i < fuzz.length; i++) {
  const { a, b } = fuzz[i];
  const old = await text(synth.repo, ["hash-object", "--stdin"], { input: a }),
    next = await text(synth.repo, ["hash-object", "--stdin"], { input: b });
  const stats = (
    await text(synth.repo, ["diff", "--numstat", old, next])
  ).split("\t");
  const binary = stats[0] === "-";
  const expected = normalizedHunks(
    (
      await git(synth.repo, ["diff", "--no-color", old, next])
    ).stdout.toString(),
  );
  for (const runtime of ["native", "wasm"])
    await checked(
      "blob-oracles",
      runtime,
      fuzzDir,
      { op: "blob_diff", old_oid: old, new_oid: next, patch: true },
      (v) => {
        assert.equal(v.binary, binary);
        assert.equal(v.additions, binary ? 0 : Number(stats[0] ?? 0));
        assert.equal(v.deletions, binary ? 0 : Number(stats[1] ?? 0));
        if (!binary)
          assert.equal(
            normalizedHunks(v.patch ?? ""),
            expected,
            `blob oracle ${i}`,
          );
      },
    );
}
// Real Git-backed limit fixtures, distinct from the ordinary diff corpus.
const one = await text(synth.repo, ["hash-object", "-w", "--stdin"], {
  input: "one\n",
});
const wide = {};
for (let i = 0; i < 3101; i++)
  wide[`f${String(i).padStart(5, "0")}`] = { bytes: `unique blob ${i}\n` };
const wideTree = await tree(synth.repo, wide);
const nested = {};
for (let i = 0; i < 10003; i++)
  nested[`a-dir/f${String(i).padStart(5, "0")}`] = { oid: one };
nested["zz-last"] = { oid: one };
const nestedTree = await tree(synth.repo, nested);
const linesTree = await tree(synth.repo, {
  "a-lines": { bytes: "new\n".repeat(15000) },
  "b-lines": { bytes: "new\n".repeat(15000) },
});
const bytesTree = await tree(synth.repo, {
  "a-big": { bytes: `${"x".repeat(400000)}\n` },
  "b-big": { bytes: `${"y".repeat(400000)}\n` },
  "c-big": { bytes: `${"z".repeat(400000)}\n` },
});
const fileTree = await tree(synth.repo, {
  "a-big": { bytes: `${"x".repeat(600000)}\n` },
  "z-small": { bytes: "small\n" },
});
const guardCommits = {};
for (const [name, t] of Object.entries({
  wide: wideTree,
  nested: nestedTree,
  lines: linesTree,
  bytes: bytesTree,
  file: fileTree,
})) {
  const c = await text(synth.repo, ["commit-tree", t], {
    input: `${name} limits\n`,
  });
  await git(synth.repo, ["update-ref", `refs/heads/limit-${name}`, c]);
  guardCommits[name] = c;
}
const encoded = Buffer.concat([
  Buffer.from(
    `tree ${wideTree}\nauthor Renée <r@litegit.invalid> 1700000000 -0730\ncommitter Other <o@litegit.invalid> 1700000001 +0000\nencoding ISO-8859-1\n\n`,
  ),
  Buffer.from([109, 101, 115, 115, 97, 103, 101, 255, 10]),
]);
const encodingOid = await text(
  synth.repo,
  ["hash-object", "-t", "commit", "-w", "--stdin"],
  { input: encoded },
);
await git(synth.repo, ["update-ref", "refs/heads/encoded", encodingOid]);
const guardsDir = await store("guards", synth.repo, synth.head);
for (const runtime of ["native", "wasm"]) {
  await checked(
    "limits",
    runtime,
    guardsDir,
    { op: "commit", oid: encodingOid },
    async (v) =>
      assert.deepEqual(v, await commitOracle(synth.repo, encodingOid)),
  );
  for (const [t, verify] of [
    [
      wideTree,
      (v, r) => {
        assert.ok(
          r.value.summary.lookup_requests <= 32,
          `Wide diff must batch lookups, got ${r.value.summary.lookup_requests}`,
        );
        assert.equal(v.files.length, 3000);
        assert.equal(v.truncated, true);
        for (let i = 0; i < v.files.length; i++)
          assert.equal(typeof v.files[i].patch === "string", i < 300);
      },
    ],
    [
      linesTree,
      (v) => {
        assert.equal(v.truncated, true);
        assert.equal(v.files[0].additions, 15000);
        assert.equal(v.files[1].additions, 15000);
        assert.ok(v.files[0].patch);
        assert.ok(!v.files[1].patch);
      },
    ],
    [
      bytesTree,
      (v) => {
        assert.equal(v.truncated, true);
        assert.ok(v.files[0].patch);
        assert.ok(v.files[1].patch);
        assert.ok(!v.files[2].patch);
      },
    ],
    [
      fileTree,
      (v) => {
        assert.equal(v.truncated, true);
        assert.ok(!v.files[0].patch);
      },
    ],
  ])
    await checked(
      "limits",
      runtime,
      guardsDir,
      { op: "tree_diff", old_tree: "", new_tree: t, patch: true },
      verify,
    );
  const expected = (
    await treeOracle(synth.repo, guardCommits.nested, true)
  ).slice(0, 10000);
  await checked(
    "limits",
    runtime,
    guardsDir,
    { op: "tree", oid: guardCommits.nested, recursive: true },
    (v) => {
      assert.equal(v.truncated, true);
      assert.deepEqual(v.entries, expected);
      assert.ok(!v.entries.some((e) => e.path === "zz-last"));
    },
  );
  let cursor = "-",
    found = [];
  const expectedHistory = (
    await text(synth.repo, ["rev-list", synth.head, "--", "a.txt"])
  )
    .split("\n")
    .filter(Boolean);
  let firstCursor;
  do {
    const r = await checked(
      "limits",
      runtime,
      guardsDir,
      {
        op: "history",
        oid: synth.head,
        repo: "guards",
        rev: "main",
        path: "a.txt",
        limit: 100,
      },
      (v) => found.push(...v.commits.map((c) => c.oid)),
      { page_work: 1 },
      cursor,
    );
    if (r.value.cursor_size && !firstCursor) firstCursor = r.cursor;
    cursor = r.value.cursor_size ? r.cursor : "-";
  } while (cursor !== "-");
  assert.deepEqual(found, expectedHistory);
  for (const mismatch of [
    { repo: "other" },
    { rev: "other" },
    { path: "other" },
    { oid: synth.old },
  ]) {
    const bad = await run(
      runtime,
      guardsDir,
      {
        op: "history",
        oid: synth.head,
        repo: "guards",
        rev: "main",
        path: "a.txt",
        limit: 100,
        ...mismatch,
      },
      {},
      firstCursor,
    );
    assert.equal(bad.error?.code, "InvalidCursor");
    checks++;
  }
  const broken = join(art, `broken-${runtime}.bin`);
  await writeFile(broken, Buffer.from("not a cursor"));
  const bad = await run(
    runtime,
    guardsDir,
    { op: "history", oid: synth.head, repo: "guards", rev: "main", limit: 1 },
    {},
    broken,
  );
  assert.equal(bad.error?.code, "InvalidCursor");
  checks++;
  for (const [query, limits, code] of [
    [{ op: "commit", oid: synth.head }, { max_work: 0 }, "WorkLimit"],
    [
      { op: "commit", oid: synth.head },
      { max_metadata_bytes: 0 },
      "MetadataLimit",
    ],
    [
      { op: "history", oid: synth.head, repo: "guards", rev: "main", limit: 1 },
      { max_cursor_bytes: 1 },
      "MetadataLimit",
    ],
    [{ op: "tree", oid: synth.head, path: "../bad" }, {}, "InvalidPath"],
    [{ op: "tree", oid: synth.head, path: "missing" }, {}, "PathNotFound"],
    [
      { op: "history", oid: synth.head, repo: "guards", rev: "main", limit: 0 },
      {},
      "InvalidObject",
    ],
    [
      { op: "commit", oid: synth.head },
      { reader: { max_object_bytes: 8 } },
      "ObjectTooLarge",
    ],
  ]) {
    const result = await run(runtime, guardsDir, query, limits);
    assert.equal(result.error?.code, code, JSON.stringify(result.error));
    checks++;
  }
}

// A valid pack whose empty blob has many empty DEFLATE blocks. Reading size
// for 1,000 duplicate tree entries must inflate that object only once.
function packedEntry(type, bytes, z = deflateSync(bytes)) {
  const header = [];
  let n = bytes.length,
    first = (type << 4) | (n & 15);
  n = Math.floor(n / 16);
  while (n) {
    header.push(first | 128);
    first = n & 127;
    n = Math.floor(n / 128);
  }
  header.push(first);
  return Buffer.concat([Buffer.from(header), z]);
}
function objectOid(type, bytes) {
  return createHash("sha1")
    .update(`${type} ${bytes.length}\0`)
    .update(bytes)
    .digest();
}
const paddedDir = join(art, "padded-store");
await mkdir(paddedDir, { recursive: true });
const emptyOid = objectOid("blob", Buffer.alloc(0));
const paddedTree = Buffer.concat(
  Array.from({ length: 1000 }, (_, i) =>
    Buffer.concat([
      Buffer.from(`100644 f${String(i).padStart(4, "0")}\0`),
      emptyOid,
    ]),
  ),
);
const treeOid = objectOid("tree", paddedTree);
const paddedCommit = Buffer.from(
  `tree ${treeOid.toString("hex")}\nauthor Read <e@x> 1700000000 +0000\ncommitter Read <e@x> 1700000000 +0000\n\nPadded base\n`,
);
const paddedCommitOid = objectOid("commit", paddedCommit).toString("hex");
const padding = Buffer.alloc(5 * Math.floor((8 * 2 ** 20) / 5));
for (let i = 0; i < padding.length; i += 5) {
  padding[i + 3] = 255;
  padding[i + 4] = 255;
}
const zlibEmpty = Buffer.concat([
  Buffer.from([120, 1]),
  padding,
  Buffer.from([1, 0, 0, 255, 255, 0, 0, 0, 1]),
]);
const body = Buffer.concat([
  Buffer.from("5041434b0000000200000003", "hex"),
  packedEntry(3, Buffer.alloc(0), zlibEmpty),
  packedEntry(2, paddedTree),
  packedEntry(1, paddedCommit),
]);
const paddedPack = join(paddedDir, "source.pack");
await writeFile(
  paddedPack,
  Buffer.concat([body, createHash("sha1").update(body).digest()]),
);
await command("git", [
  "index-pack",
  "--index-version=2",
  "-o",
  join(paddedDir, "source.idx"),
  paddedPack,
]);
await command("core/target/release/read-api", ["--table", paddedDir], {
  output: join(paddedDir, "objects.json"),
});
for (const runtime of ["native", "wasm"])
  await checked(
    "padded-base",
    runtime,
    paddedDir,
    { op: "tree", oid: paddedCommitOid },
    (v, r) => {
      assert.equal(v.entries.length, 1000);
      assert.ok(v.entries.every((e) => e.size === 0));
      assert.equal(r.value.summary.blob_inflations, 1);
      assert.ok(r.ms < 5000, "Padded empty blob CPU amplification");
    },
  );

for (const runtime of ["native", "wasm"]) {
  let cursor = "-",
    actual = [];
  let pages = 0;
  do {
    const r = await checked(
      "work-pagination",
      runtime,
      guardsDir,
      {
        op: "history",
        oid: synth.head,
        repo: "guards",
        rev: "main",
        limit: 100,
      },
      (v) => actual.push(...v.commits.map((c) => c.oid)),
      { max_work: 10 },
      cursor,
    );
    cursor = r.value.cursor_size ? r.cursor : "-";
    assert.ok(++pages < 20, "Pagination did not advance");
  } while (cursor !== "-");
  assert.deepEqual(
    actual,
    (await text(synth.repo, ["rev-list", synth.head]))
      .split("\n")
      .filter(Boolean),
  );
}
const malformedDir = join(art, "malformed-store");
await mkdir(malformedDir, { recursive: true });
const invalidCommit = Buffer.from(
  "tree zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz\n\nbad\n",
);
const invalidTree = Buffer.from("100644 bad\0short");
const invalidTreeOid = objectOid("tree", invalidTree).toString("hex");
const linkedCommit = Buffer.from(
  `tree ${invalidTreeOid}\nauthor Read <e@x> 1700000000 +0000\ncommitter Read <e@x> 1700000000 +0000\n\nMalformed tree\n`,
);
const outputTooLarge = Buffer.concat([
  Buffer.from(
    `tree ${wideTree}\nauthor A <a@b> 1700000000 +0000\ncommitter A <a@b> 1700000000 +0000\n\n`,
  ),
  Buffer.alloc(1500000),
]);
const malformedBody = Buffer.concat([
  Buffer.from("5041434b0000000200000004", "hex"),
  packedEntry(1, invalidCommit),
  packedEntry(2, invalidTree),
  packedEntry(1, linkedCommit),
  packedEntry(1, outputTooLarge),
]);
const malformedPack = join(malformedDir, "source.pack");
await writeFile(
  malformedPack,
  Buffer.concat([
    malformedBody,
    createHash("sha1").update(malformedBody).digest(),
  ]),
);
await command("git", [
  "index-pack",
  "--index-version=2",
  "-o",
  join(malformedDir, "source.idx"),
  malformedPack,
]);
await command("core/target/release/read-api", ["--table", malformedDir], {
  output: join(malformedDir, "objects.json"),
});
for (const runtime of ["native", "wasm"])
  for (const query of [
    { op: "commit", oid: objectOid("commit", invalidCommit).toString("hex") },
    { op: "tree", oid: objectOid("commit", linkedCommit).toString("hex") },
  ]) {
    const result = await run(runtime, malformedDir, query);
    assert.equal(result.error?.code, "InvalidObject");
    checks++;
  }

for (const runtime of ["native", "wasm"]) {
  const result = await run(runtime, malformedDir, {
    op: "commit",
    oid: objectOid("commit", outputTooLarge).toString("hex"),
  });
  assert.equal(result.error?.code, "OutputLimit");
  checks++;
}
const corpora = [
  { name: "litegit", repo: root },
  { name: "limitless", repo: "/Users/arhmjn/projects/forkabl/limitless" },
];
let prior =
  process.env.LITEGIT_HISTORY_CORPUS_ROOT ?? join(root, "core/target/e2e-core");
try {
  await access(join(prior, "run/corpus.json"));
} catch {
  if (process.env.LITEGIT_HISTORY_CORPUS_ROOT)
    throw new Error(
      "LITEGIT_HISTORY_CORPUS_ROOT is not a prepared indexer corpus",
    );
  const available =
    "/Users/arhmjn/projects/forkabl/worktrees/litegit.ops-health/core/target/e2e-core";
  try {
    await access(join(available, "run/corpus.json"));
    prior = available;
  } catch {
    await command(
      process.execPath,
      ["tests/e2e/core.mjs", "--prepare-only", "--large"],
      {
        extra: { GIT_HTTP_LOW_SPEED_LIMIT: "1", GIT_HTTP_LOW_SPEED_TIME: "20" },
      },
    );
  }
}
try {
  await access(join(prior, "run/delta-repo/HEAD"));
} catch {}
for (const [name, path] of [
  ["delta-heavy", join(prior, "run/delta-repo")],
  ["incompressible", join(prior, "run/blob-repo")],
]) {
  try {
    await text(path, ["rev-parse", "HEAD"]);
    corpora.push({ name, repo: path });
  } catch {
    console.log(`Unavailable existing corpus ${name}`);
  }
}
for (const c of corpora) {
  try {
    c.head = await text(c.repo, ["rev-parse", "HEAD"]);
  } catch {
    continue;
  }
  await corpus(c);
}
for (const [name, tag] of [
  ["git-small", "v2.51.0"],
  ["git-large", "v2.35.0"],
]) {
  const cache = join(prior, `cache/git-${tag}-v2.52.0`);
  try {
    await access(join(cache, "HEAD"));
  } catch {
    console.log(`Unavailable existing corpus ${name}`);
    continue;
  }
  const repo = join(art, `${name}.git`);
  await rm(repo, { recursive: true, force: true });
  await mkdir(repo);
  await git(repo, ["init", "--bare", "-q"]);
  const exportFile = join(art, `${name}.export`);
  await git(
    cache,
    [
      "fast-export",
      "--signed-tags=strip",
      "--tag-of-filtered-object=rewrite",
      "--all",
    ],
    { output: exportFile },
  );
  await git(repo, ["fast-import", "--quiet"], { inputFile: exportFile });
  const head = await text(repo, ["rev-parse", "refs/tags/v2.52.0^{commit}"]);
  await git(repo, ["update-ref", "refs/heads/main", head]);
  await git(repo, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  await corpus({
    name,
    repo,
    head,
    paths: ["README.md", "Documentation", "missing"],
  });
}
await writeFile(
  join(art, "results.json"),
  JSON.stringify({ checks, rows }, null, 2),
);
const groups = new Map();
for (const row of rows) {
  const key = `${row.corpus}:${row.runtime}`;
  const g = groups.get(key) ?? {
    corpus: row.corpus,
    runtime: row.runtime,
    checks: 0,
    wall_ms: 0,
    requests: 0,
    read_mib: 0,
    tracked_mib: 0,
    rss_mib: 0,
    wasm_mib: 0,
  };
  g.checks++;
  g.wall_ms += row.time_ms;
  g.requests += row.requests;
  g.read_mib += row.read_bytes / 2 ** 20;
  g.tracked_mib = Math.max(g.tracked_mib, row.tracked_mib);
  g.rss_mib = Math.max(g.rss_mib, row.rss_mib ?? 0);
  g.wasm_mib = Math.max(g.wasm_mib, row.wasm_mib ?? 0);
  groups.set(key, g);
}
for (const g of groups.values()) g.read_mib = +g.read_mib.toFixed(2);
console.table([...groups.values()]);
console.log(`PASS: ${checks} checks against Git`);
