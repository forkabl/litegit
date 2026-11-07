// End-to-end checks for the Rust commit builder (core/src/commit), natively
// and through Wasm in Node. Commits are built on real repositories with trees
// fed from `git cat-file`, then verified with git itself.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
process.chdir(root);
const native = join(root, "core/target/release/build-commit");
const work = await mkdtemp(join(tmpdir(), "litegit-commit-e2e-"));
const home = join(work, "home");
await mkdir(home, { recursive: true });
await writeFile(
  join(home, "gitconfig"),
  "[user]\n\tname = Fixture\n\temail = fixture@litegit.invalid\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgSign = false\n[gc]\n\tauto = 0\n",
);
const gitEnv = {
  PATH: process.env.PATH,
  HOME: home,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
  GIT_TERMINAL_PROMPT: "0",
  LANG: "C",
  LC_ALL: "C",
  GIT_AUTHOR_DATE: "1600000000 +0000",
  GIT_COMMITTER_DATE: "1600000000 +0000",
};
const rows = [];
let failures = 0;

function run(
  program,
  args,
  { cwd = root, input, env = gitEnv, binary = false } = {},
) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out = [];
    const err = [];
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      const stdout = Buffer.concat(out);
      resolve({
        code,
        signal,
        stdout: binary ? stdout : stdout.toString(),
        stderr: Buffer.concat(err).toString(),
      });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

async function git(repo, args, options = {}) {
  const result = await run("git", ["-C", repo, ...args], options);
  if (result.code !== 0)
    throw new Error(
      `git ${args.join(" ")} (in ${repo}) exited ${result.code}\n${result.stderr}`,
    );
  return options.binary ? result.stdout : result.stdout.trim();
}

async function check(name, body) {
  const start = performance.now();
  try {
    await body();
    rows.push({
      check: name,
      result: "PASS",
      ms: Math.round(performance.now() - start),
    });
  } catch (error) {
    failures++;
    rows.push({
      check: name,
      result: "FAIL",
      ms: Math.round(performance.now() - start),
    });
    console.error(`FAIL ${name}\n${error.stack ?? error}\n`);
  }
}

const b64 = (content) => Buffer.from(content).toString("base64");
const put = (path, content, executable) => ({
  op: "put",
  path,
  content: Buffer.from(content),
  ...(executable === undefined ? {} : { executable }),
});
const del = (path) => ({ op: "delete", path });
const person = (name, tz) => ({
  name,
  email: `${name.toLowerCase()}@litegit.invalid`,
  time: 1700000000,
  tz,
});

// Runs one host and returns the exit code, the summary or typed error, and the pack.
async function build(
  mode,
  name,
  repo,
  metadata,
  changes,
  { limits, env } = {},
) {
  // Check names may contain path characters; artifact names must not.
  const file = `${name.replace(/[^A-Za-z0-9._-]/g, "_")}.${mode}`;
  const request = join(work, `${file}.json`);
  const pack = join(work, `${file}.pack`);
  await writeFile(
    request,
    JSON.stringify({
      metadata,
      changes: changes.map(({ content, ...change }) =>
        content === undefined
          ? change
          : { ...change, content_base64: b64(content) },
      ),
    }),
  );
  const args = [
    request,
    repo,
    pack,
    ...(limits ? [JSON.stringify(limits)] : []),
  ];
  const result =
    mode === "native"
      ? await run(native, args, { env: { ...gitEnv, ...env } })
      : await run(process.execPath, ["tests/e2e/commit-host.mjs", ...args], {
          env: { ...gitEnv, ...env },
        });
  assert.equal(
    result.signal,
    null,
    `${name}/${mode}: killed by ${result.signal}`,
  );
  const last = (text) =>
    text
      .trim()
      .split("\n")
      .findLast((line) => line.startsWith("{"));
  if (result.code === 0)
    return {
      code: 0,
      summary: JSON.parse(last(result.stdout)),
      pack: await readFile(pack),
    };
  assert.equal(
    result.code,
    1,
    `${name}/${mode}: exit ${result.code}\n${result.stderr}`,
  );
  const error = last(result.stderr);
  assert.ok(
    error,
    `${name}/${mode}: untyped failure (trap or panic?)\n${result.stderr}`,
  );
  return { code: 1, error: JSON.parse(error) };
}

async function lsTree(repo, rev, flags = ["-r"]) {
  const out = await git(repo, ["ls-tree", "-z", "--full-tree", ...flags, rev], {
    binary: true,
  });
  const entries = new Map();
  for (const record of out.toString("latin1").split("\0").filter(Boolean)) {
    const [meta, path] = record.split("\t");
    const [mode, type, oid] = meta.split(" ");
    entries.set(
      Buffer.from(path, "latin1").toString(),
      `${mode} ${type} ${oid}`,
    );
  }
  return entries;
}

async function blobId(repo, content) {
  return git(repo, ["hash-object", "--stdin"], { input: content });
}

// Builds the commit with both hosts, imports the pack into a copy of the
// repository, and checks it with fsck and ls-tree against the changes.
async function commitScenario(
  name,
  repo,
  parentRev,
  changes,
  { rootOrder, message } = {},
) {
  const parent = parentRev ? await git(repo, ["rev-parse", parentRev]) : null;
  const metadata = {
    parent,
    parent_tree: parent
      ? await git(repo, ["rev-parse", `${parent}^{tree}`])
      : null,
    author: person("Author", "+0530"),
    committer: person("Committer", "-0700"),
    message:
      message ?? `Commit ${name}\n\nBuilt by the litegit commit builder.`,
  };
  const results = [];
  for (const mode of ["native", "wasm"]) {
    const result = await build(mode, name, repo, metadata, changes);
    assert.equal(
      result.code,
      0,
      `${name}/${mode}: ${JSON.stringify(result.error)}`,
    );
    results.push(result);
  }
  assert.deepEqual(
    results[1].summary,
    results[0].summary,
    "native and Wasm summaries differ",
  );
  assert.ok(
    results[0].pack.equals(results[1].pack),
    "native and Wasm packs differ",
  );
  const { summary, pack } = results[0];
  const copy = join(work, `${name}.copy.git`);
  if (parent)
    await git(root, ["clone", "-q", "--bare", "--no-local", repo, copy]);
  else await git(root, ["init", "-q", "--bare", copy]);
  await git(copy, ["index-pack", "--strict", "--stdin"], { input: pack });
  await git(copy, [
    "update-ref",
    "refs/heads/api",
    summary.commit,
    "0".repeat(40),
  ]);
  await git(copy, [
    "fsck",
    "--full",
    "--strict",
    "--no-progress",
    "--no-dangling",
  ]);
  const expected = parent ? await lsTree(copy, parent) : new Map();
  for (const change of changes) {
    if (change.op === "delete") expected.delete(change.path);
    else
      expected.set(
        change.path,
        `${change.executable ? "100755" : "100644"} blob ${await blobId(copy, change.content)}`,
      );
  }
  const actual = await lsTree(copy, summary.commit);
  assert.deepEqual(
    [...actual].sort(),
    [...expected].sort(),
    "ls-tree -r differs from the requested changes",
  );
  // Every tree must be needed: no empty directories survive deletes.
  const dirs = new Set(
    [...expected.keys()].flatMap((path) =>
      path
        .split("/")
        .slice(0, -1)
        .map((_, i, parts) => parts.slice(0, i + 1).join("/")),
    ),
  );
  const trees = [...(await lsTree(copy, summary.commit, ["-r", "-t"]))]
    .filter(([, meta]) => meta.split(" ")[1] === "tree")
    .map(([path]) => path);
  assert.deepEqual(trees.sort(), [...dirs].sort(), "unexpected trees");
  const show = await git(copy, [
    "show",
    "-s",
    "--date=raw",
    "--format=%T%n%P%n%an <%ae> %ad%n%cn <%ce> %cd%n%B",
    summary.commit,
  ]);
  const [tree, parents, author, committer, ...body] = show.split("\n");
  assert.equal(tree, summary.tree);
  assert.equal(parents, parent ?? "");
  assert.equal(author, "Author <author@litegit.invalid> 1700000000 +0530");
  assert.equal(
    committer,
    "Committer <committer@litegit.invalid> 1700000000 -0700",
  );
  assert.equal(`${body.join("\n").trim()}`, metadata.message.trim());
  if (rootOrder) {
    const names = (
      await git(copy, ["ls-tree", "--name-only", summary.commit])
    ).split("\n");
    assert.deepEqual(
      names.filter((n) => rootOrder.includes(n)),
      rootOrder,
      "root tree order",
    );
  }
  return summary;
}

async function expectError(name, repo, parentRev, changes, code, options = {}) {
  const parent = parentRev ? await git(repo, ["rev-parse", parentRev]) : null;
  const metadata = options.metadata ?? {
    parent,
    parent_tree: parent
      ? await git(repo, ["rev-parse", `${parent}^{tree}`])
      : null,
    author: person("Author", "+0000"),
    message: "rejected",
  };
  for (const mode of ["native", "wasm"]) {
    const result = await build(
      mode,
      `invalid-${name}`,
      repo,
      metadata,
      changes,
      options,
    );
    assert.equal(
      result.code,
      1,
      `${name}/${mode}: expected ${code}, got success`,
    );
    assert.equal(
      result.error.code,
      code,
      `${name}/${mode}: ${JSON.stringify(result.error)}`,
    );
  }
}

async function syntheticRepo() {
  const repo = join(work, "synthetic");
  await git(root, ["init", "-q", "-b", "main", repo]);
  const write = async (path, content, mode) => {
    await mkdir(join(repo, path, ".."), { recursive: true });
    await writeFile(join(repo, path), content, mode ? { mode } : undefined);
  };
  await write("README.md", "# Synthetic\n");
  await write("a-b", "dash\n");
  await write("a.b", "dot\n");
  await write("a0", "zero\n");
  await write("a/x.txt", "inside a\n");
  await write("nested/deep/path/file.txt", "deep\n");
  await write("nested/other.txt", "other\n");
  await write("dironly/one.txt", "only file\n");
  await write("bin/run.sh", "#!/bin/sh\necho run\n", 0o755);
  await symlink("nested/other.txt", join(repo, "link"));
  await symlink("README.md", join(repo, "link2"));
  await git(repo, ["add", "-A"]);
  // A submodule entry (mode 160000) that edits must preserve.
  await git(repo, [
    "update-index",
    "--add",
    "--cacheinfo",
    `160000,${"1".repeat(40)},sub`,
  ]);
  await git(repo, ["commit", "-q", "-m", "Synthetic fixture"]);
  return repo;
}

const synthetic = await syntheticRepo();
const tiny = join(work, "tiny");
await git(root, ["init", "-q", "-b", "main", tiny]);
await writeFile(join(tiny, "only.txt"), "only\n");
await git(tiny, ["add", "-A"]);
await git(tiny, ["commit", "-q", "-m", "Tiny"]);

await check(
  "edit, add, delete; modes, symlink and submodule preserved",
  async () => {
    await commitScenario(
      "edits",
      synthetic,
      "HEAD",
      [
        put("README.md", "# Synthetic, edited\n"),
        put("a/x.txt", "edited inside a\n"),
        put("a/new.txt", "new in a\n"),
        put("a.c", "sorts between a.b and a/\n"),
        put(
          "nested/deep/path/new.bin",
          Buffer.from([0, 1, 2, 255, 254, 0, 10]),
        ),
        put("bin/tool.sh", "#!/bin/sh\necho tool\n", true),
        put("bin/run.sh", "#!/bin/sh\necho no longer executable\n", false),
        put("new/dir/created.txt", "created with parents\n"),
        del("dironly/one.txt"),
        del("link"),
      ],
      { rootOrder: ["a-b", "a.b", "a.c", "a", "a0"] },
    );
  },
);

await check(
  "replace a file with a directory and a symlink with a file",
  async () => {
    await commitScenario(
      "replace",
      synthetic,
      "HEAD",
      [
        del("a.b"),
        put("a.b/inner.txt", "a.b is now a directory\n"),
        put("link2", "no longer a link\n"),
      ],
      { rootOrder: ["a-b", "a.b", "a", "a0"] },
    );
  },
);

await check("root commit with nested paths", async () => {
  const summary = await commitScenario("root", synthetic, null, [
    put("one/two/three.txt", "3\n"),
    put("one/two.txt", "2\n", true),
    put("top.txt", "top\n"),
  ]);
  assert.equal(summary.tree_requests, 0);
});

await check("deleting the last file leaves an empty root tree", async () => {
  const summary = await commitScenario("empty", tiny, "HEAD", [
    del("only.txt"),
  ]);
  assert.equal(summary.tree, "4b825dc642cb6eb9a060e54bf8d69288fbee4904");
});

await check("rewriting identical content keeps the tree", async () => {
  const summary = await commitScenario("noop", synthetic, "HEAD", [
    put("README.md", "# Synthetic\n"),
  ]);
  assert.equal(
    summary.tree,
    await git(synthetic, ["rev-parse", "HEAD^{tree}"]),
  );
  assert.equal(summary.trees, 0);
});

await check("commit on this repository's HEAD", async () => {
  const summary = await commitScenario("litegit", root, "HEAD", [
    put("docs/commit-builder-e2e.md", "Written by the commit builder E2E.\n"),
    put("core/src/commit/NOTE.txt", "Nested in an existing directory.\n"),
    del("biome.json"),
  ]);
  assert.ok(
    summary.tree_requests >= 4,
    `tree requests: ${summary.tree_requests}`,
  );
});

const invalid = [
  ...[
    "",
    "/a",
    "a/",
    "a//b",
    ".",
    "a/./b",
    "..",
    "a/../b",
    ".git",
    "x/.GIT/y",
    "a\u0000b",
    "a\\b",
    "x".repeat(4097),
  ].map((path) => [
    `path ${JSON.stringify(path).slice(0, 24)}`,
    [put(path, "x")],
    "InvalidPath",
  ]),
  [
    "duplicate put",
    [put("dup.txt", "1"), put("dup.txt", "2")],
    "DuplicatePath",
  ],
  [
    "put and delete of one path",
    [put("README.md", "1"), del("README.md")],
    "DuplicatePath",
  ],
  ["delete missing file", [del("nope.txt")], "MissingPath"],
  ["delete missing nested file", [del("nested/nope.txt")], "MissingPath"],
  ["delete beneath a file", [del("README.md/x")], "MissingPath"],
  ["delete a directory", [del("nested")], "DeleteDirectory"],
  ["put beneath a file", [put("README.md/child.txt", "x")], "ParentIsFile"],
  ["put beneath a symlink", [put("link2/child.txt", "x")], "ParentIsFile"],
  ["put beneath a submodule", [put("sub/child.txt", "x")], "ParentIsFile"],
  ["put over a directory", [put("nested", "x")], "PutOverDirectory"],
  [
    "put above another put",
    [put("q/r.txt", "x"), put("q", "y")],
    "PathConflict",
  ],
  [
    "file over 8 MiB",
    [put("big.bin", Buffer.alloc(8 * 1024 * 1024 + 1))],
    "FileTooLarge",
  ],
];
for (const [name, changes, code] of invalid)
  await check(`rejects ${name}: ${code}`, () =>
    expectError(name, synthetic, "HEAD", changes, code),
  );

await check("rejects limits and metadata with typed errors", async () => {
  const two = [
    put("one.txt", "x".repeat(600)),
    put("two.txt", "y".repeat(600)),
  ];
  await expectError("total", synthetic, "HEAD", two, "TotalTooLarge", {
    limits: { max_file_bytes: 1000, max_total_bytes: 1000 },
  });
  await expectError(
    "count",
    synthetic,
    "HEAD",
    [...two, put("three.txt", "z")],
    "TooManyChanges",
    {
      limits: { max_changes: 2 },
    },
  );
  await expectError(
    "depth",
    synthetic,
    "HEAD",
    [put("d1/d2/d3/d4.txt", "x")],
    "PathTooDeep",
    {
      limits: { max_path_depth: 3 },
    },
  );
  await expectError(
    "tree-size",
    synthetic,
    "HEAD",
    [put("t.txt", "x")],
    "TreeTooLarge",
    {
      limits: { max_tree_bytes: 64, max_total_tree_bytes: 64 },
    },
  );
  await expectError(
    "limits",
    synthetic,
    "HEAD",
    [put("t.txt", "x")],
    "InvalidLimits",
    {
      limits: { max_file_bytes: 2, max_total_bytes: 1 },
    },
  );
  const head = await git(synthetic, ["rev-parse", "HEAD"]);
  const tree = await git(synthetic, ["rev-parse", "HEAD^{tree}"]);
  for (const [label, metadata, code] of [
    [
      "bad tz",
      {
        parent: head,
        parent_tree: tree,
        author: person("A", "+2500"),
        message: "m",
      },
      "InvalidMetadata",
    ],
    [
      "angle in name",
      {
        parent: head,
        parent_tree: tree,
        author: { ...person("A", "+0000"), name: "A <b>" },
        message: "m",
      },
      "InvalidMetadata",
    ],
    [
      "parent without tree",
      {
        parent: head,
        parent_tree: null,
        author: person("A", "+0000"),
        message: "m",
      },
      "InvalidMetadata",
    ],
    [
      "uppercase oid",
      {
        parent: head.toUpperCase(),
        parent_tree: tree,
        author: person("A", "+0000"),
        message: "m",
      },
      "InvalidOid",
    ],
    [
      "NUL in message",
      {
        parent: head,
        parent_tree: tree,
        author: person("A", "+0000"),
        message: "a\u0000b",
      },
      "InvalidMetadata",
    ],
  ])
    await expectError(
      `meta-${label.replaceAll(" ", "-")}`,
      synthetic,
      "HEAD",
      [put("m.txt", "x")],
      code,
      { metadata },
    );
  await expectError(
    "corrupt-host",
    synthetic,
    "HEAD",
    [put("c.txt", "x")],
    "TreeHashMismatch",
    {
      env: { COMMIT_HOST_CORRUPT: "1" },
    },
  );
});

await rm(work, { recursive: true, force: true });
const width = Math.max(...rows.map((row) => row.check.length));
console.log(`${"Check".padEnd(width)} Result       ms`);
for (const row of rows)
  console.log(
    `${row.check.padEnd(width)} ${row.result.padEnd(6)} ${String(row.ms).padStart(8)}`,
  );
const passed = rows.length - failures;
console.log(
  `${failures ? "FAIL" : "PASS"}: ${passed} passed, ${failures} failed, 0 skipped`,
);
process.exitCode = failures ? 1 : 0;
