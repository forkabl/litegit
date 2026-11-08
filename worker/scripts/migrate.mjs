import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

// Copies every branch and tag of a Git repository into an empty Litegit
// repository, then verifies refs, fsck, and the reachable object set against
// the source. The write token comes from LITEGIT_TOKEN and reaches Git only
// through an askpass script; it is never printed.
const { values } = parseArgs({
  options: {
    source: { type: "string" },
    target: { type: "string" },
  },
});
const usage =
  "Usage: LITEGIT_TOKEN=... mise run migrate -- --source <git url or path> --target https://<host>/<repo>.git";
const token = process.env.LITEGIT_TOKEN;
if (
  !values.source ||
  !/^(?:https:\/\/[^/@]+|http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?)\/[a-z0-9-]{1,64}\.git$/.test(
    values.target ?? "",
  ) ||
  !token
) {
  console.error(usage);
  process.exit(2);
}
// Pushes are one request; the edge rejects bodies over about 100 MB.
const MAX_PACK_BYTES = 95 * 1024 * 1024;
const MAX_OBJECTS = 100_000;
const MAX_OBJECT_BYTES = 8 * 1024 * 1024;
const MAX_REF_UPDATES = 1024;
const MiB = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MiB`;

const work = await mkdtemp(join(tmpdir(), "litegit-migrate-"));
const home = join(work, "home");
const askpass = join(work, "askpass.sh");
const clean = (text) => String(text).replaceAll(token, "[redacted]");

// Source commands use the caller's Git configuration and credentials; target
// commands use an isolated configuration with only the Litegit token.
function git(args, { cwd = work, target = false } = {}) {
  const env = target
    ? {
        PATH: process.env.PATH,
        HOME: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: askpass,
        LITEGIT_MIGRATE_TOKEN: token,
        ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
      }
    : process.env;
  return new Promise((done, reject) => {
    const child = spawn("git", args, { cwd, env });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      const output = Buffer.concat(stdout).toString().trim();
      if (code === 0) done(output);
      else
        reject(
          new Error(
            clean(
              `git ${args.join(" ")} exited ${code}\n${Buffer.concat(stderr).toString().slice(-4000)}`,
            ),
          ),
        );
    });
  });
}

async function refs(dir) {
  const output = await git(
    [
      "for-each-ref",
      "--format=%(refname) %(objectname)",
      "refs/heads",
      "refs/tags",
    ],
    { cwd: dir },
  );
  return Object.fromEntries(
    output
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(" ")),
  );
}

async function objects(dir) {
  const output = await git(["rev-list", "--objects", "--all"], { cwd: dir });
  return new Set(output.split("\n").map((line) => line.slice(0, 40)));
}

async function step(name, run) {
  const start = performance.now();
  const note = await run();
  console.log(
    `${name.padEnd(36)} ${((performance.now() - start) / 1000).toFixed(1).padStart(6)} s${note ? `  ${note}` : ""}`,
  );
}

let failed = false;
try {
  await writeFile(
    askpass,
    '#!/bin/sh\ncase "$1" in\n  Username*) echo litegit ;;\n  *) printf "%s\\n" "$LITEGIT_MIGRATE_TOKEN" ;;\nesac\n',
    { mode: 0o700 },
  );
  const source = join(work, "source.git");
  const clone = join(work, "clone.git");
  let expected;
  let sourceObjects;
  let pushed = true;

  await step("Clone the source (heads and tags)", async () => {
    await git([
      "clone",
      "--quiet",
      "--bare",
      "--no-local",
      values.source,
      source,
    ]);
    expected = await refs(source);
    return `${Object.keys(expected).length} refs`;
  });

  await step("Check Litegit limits", async () => {
    assert.equal(
      await git(["rev-parse", "--show-object-format"], { cwd: source }),
      "sha1",
      "Litegit supports SHA-1 repositories only",
    );
    assert.ok(expected["refs/heads/main"], "Litegit serves HEAD as main");
    const count = Object.keys(expected).length;
    assert.ok(count <= MAX_REF_UPDATES, `${count} refs exceed one push`);
    sourceObjects = await objects(source);
    assert.ok(
      sourceObjects.size <= MAX_OBJECTS,
      `${sourceObjects.size} objects exceed ${MAX_OBJECTS}`,
    );
    let largest = 0;
    const sizes = await git(
      ["cat-file", "--batch-all-objects", "--batch-check=%(objectsize)"],
      { cwd: source },
    );
    for (const line of sizes.split("\n")) largest = Math.max(largest, +line);
    assert.ok(
      largest <= MAX_OBJECT_BYTES,
      `An object of ${MiB(largest)} exceeds ${MiB(MAX_OBJECT_BYTES)}`,
    );
    await git(["repack", "-a", "-d", "-q"], { cwd: source });
    let packBytes = 0;
    const packs = join(source, "objects", "pack");
    for (const name of await readdir(packs))
      if (name.endsWith(".pack"))
        packBytes += (await stat(join(packs, name))).size;
    assert.ok(
      packBytes <= MAX_PACK_BYTES,
      `The ${MiB(packBytes)} pack exceeds one ${MiB(MAX_PACK_BYTES)} push`,
    );
    return `${sourceObjects.size} objects, ${MiB(packBytes)} pack, largest object ${MiB(largest)}`;
  });

  await step("Check the target is empty", async () => {
    const current = await git(["ls-remote", values.target], { target: true });
    if (!current) return "empty";
    // A rerun after a completed push only verifies.
    const remote = Object.fromEntries(
      current
        .split("\n")
        .map((line) => line.split("\t").reverse())
        .filter(([name]) => name !== "HEAD" && !name.endsWith("^{}")),
    );
    assert.deepEqual(
      remote,
      expected,
      "The target already has different refs; use a fresh repository",
    );
    pushed = false;
    return "already migrated, verifying only";
  });

  if (pushed)
    await step("Push every branch and tag", async () => {
      await git(
        [
          "push",
          "--quiet",
          values.target,
          "refs/heads/*:refs/heads/*",
          "refs/tags/*:refs/tags/*",
        ],
        { cwd: source, target: true },
      );
    });

  await step("Verify refs with ls-remote", async () => {
    const output = await git(["ls-remote", "--symref", values.target], {
      target: true,
    });
    const remote = {};
    const peeled = {};
    let head;
    for (const line of output.split("\n")) {
      const [left, name] = line.split("\t");
      if (left.startsWith("ref: ")) head = left.slice(5);
      else if (name.endsWith("^{}")) peeled[name.slice(0, -3)] = left;
      else if (name !== "HEAD") remote[name] = left;
    }
    assert.deepEqual(remote, expected, "Litegit refs differ from the source");
    assert.equal(head, "refs/heads/main", "HEAD symref");
    for (const [name, oid] of Object.entries(peeled))
      assert.equal(
        oid,
        await git(["rev-parse", `${name}^{}`], { cwd: source }),
        `Peeled ${name}`,
      );
    return `${Object.keys(remote).length} refs match`;
  });

  await step("Clone back, fsck, compare objects", async () => {
    await git(["clone", "--quiet", "--bare", values.target, clone], {
      target: true,
    });
    assert.deepEqual(await refs(clone), expected, "Clone refs differ");
    await git(
      ["fsck", "--full", "--strict", "--no-progress", "--no-dangling"],
      { cwd: clone, target: true },
    );
    const cloned = await objects(clone);
    const missing = [...sourceObjects].filter((oid) => !cloned.has(oid));
    const extra = [...cloned].filter((oid) => !sourceObjects.has(oid));
    assert.ok(
      missing.length === 0 && extra.length === 0,
      `Objects differ: ${missing.length} missing, ${extra.length} extra`,
    );
    return `${cloned.size} objects identical, fsck clean`;
  });
  console.log(`PASS: ${values.target} matches ${values.source}`);
} catch (error) {
  failed = true;
  console.error(`FAIL: ${clean(error.message)}`);
} finally {
  await rm(work, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
