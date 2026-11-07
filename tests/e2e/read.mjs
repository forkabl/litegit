import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import {
  copyFile,
  mkdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { verifyObjectAccess } from "./read-objects.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
process.chdir(root);
const artifacts = join(root, "core/target/e2e-read/run");
const { values } = parseArgs({
  options: { "reuse-corpus": { type: "string" } },
});
const reuse = values["reuse-corpus"]
  ? resolve(values["reuse-corpus"])
  : undefined;
assert.ok(
  !reuse || (reuse !== artifacts && !reuse.startsWith(`${artifacts}/`)),
  "Frozen corpus must be outside the output directory",
);
await rm(artifacts, { recursive: true, force: true });
await mkdir(artifacts, { recursive: true });
const core = join(root, "core/target/e2e-core");
const native = join(root, "core/target/release/read-pack");
const indexer = join(root, "core/target/release/index-pack");
const rows = [];
const manifest = [];
let checks = 0;
async function command(
  program,
  args,
  {
    cwd = root,
    input,
    inputFile,
    output,
    allowFailure = false,
    env = process.env,
  } = {},
) {
  const start = performance.now();
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout = [],
      stderr = [];
    const stream = output ? createWriteStream(output) : undefined;
    if (stream) child.stdout.pipe(stream);
    else child.stdout.on("data", (chunk) => stdout.push(chunk));
    child.stderr.on("data", (chunk) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", async (code, signal) => {
      if (stream && !stream.writableFinished)
        await new Promise((done) => stream.on("finish", done));
      const result = {
        code,
        signal,
        stdout: Buffer.concat(stdout).toString(),
        stderr: Buffer.concat(stderr).toString(),
        wall_ms: performance.now() - start,
      };
      if (signal || (code !== 0 && !allowFailure))
        reject(
          new Error(
            `${program} ${args.join(" ")}: ${signal ?? code}\n${result.stderr}`,
          ),
        );
      else resolve(result);
    });
    child.stdin.on("error", () => {});
    if (inputFile) createReadStream(inputFile).pipe(child.stdin);
    else child.stdin.end(input);
  });
}
const git = (repo, args, options) =>
  command("git", ["-C", repo, ...args], options);
const text = async (repo, args) => (await git(repo, args)).stdout.trim();
const json = (output) =>
  JSON.parse(
    output
      .trim()
      .split("\n")
      .findLast((line) => line.startsWith("{")),
  );
const author = {
  ...process.env,
  GIT_AUTHOR_NAME: "Litegit E2E",
  GIT_AUTHOR_EMAIL: "e2e@litegit.invalid",
  GIT_COMMITTER_NAME: "Litegit E2E",
  GIT_COMMITTER_EMAIL: "e2e@litegit.invalid",
  GIT_AUTHOR_DATE: "1700000000 +0000",
  GIT_COMMITTER_DATE: "1700000000 +0000",
};
async function bare(path) {
  await mkdir(path, { recursive: true });
  await git(path, ["init", "--bare", "-q"]);
  return path;
}
async function snapshotPair(name, source, earlier, later) {
  const repo = await bare(join(artifacts, `${name}.git`));
  const oldTree = await text(source, ["rev-parse", `${earlier}^{tree}`]);
  const newTree = await text(source, ["rev-parse", `${later}^{tree}`]);
  const pack = join(artifacts, `${name}-trees.pack`);
  await git(source, ["pack-objects", "--stdout", "--revs", "--threads=1"], {
    input: `${oldTree}\n${newTree}\n`,
    output: pack,
  });
  await git(repo, ["index-pack", "--strict", "--stdin"], { inputFile: pack });
  const oldCommit = (
    await git(repo, ["-c", "commit.gpgSign=false", "commit-tree", oldTree], {
      input: "Earlier complete snapshot\n",
      env: author,
    })
  ).stdout.trim();
  const newCommit = (
    await git(
      repo,
      ["-c", "commit.gpgSign=false", "commit-tree", newTree, "-p", oldCommit],
      { input: "Later complete snapshot\n", env: author },
    )
  ).stdout.trim();
  await git(repo, ["update-ref", "refs/heads/main", newCommit]);
  await git(repo, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  const tag = (
    await git(repo, ["mktag"], {
      input: `object ${newCommit}\ntype commit\ntag release\ntagger Litegit E2E <e2e@litegit.invalid> 1700000000 +0000\n\nSnapshot release\n`,
    })
  ).stdout.trim();
  await git(repo, ["update-ref", "refs/tags/release", tag]);
  const nested = (
    await git(repo, ["mktag"], {
      input: `object ${tag}\ntype tag\ntag nested\ntagger Litegit E2E <e2e@litegit.invalid> 1700000000 +0000\n\nNested release\n`,
    })
  ).stdout.trim();
  await git(repo, ["update-ref", "refs/tags/nested", nested]);
  return { repo, haves: [oldCommit] };
}
async function refs(repo) {
  const lines = (
    await text(repo, ["for-each-ref", "--format=%(refname) %(objectname)"])
  )
    .split("\n")
    .filter(Boolean);
  return lines.map((line) => {
    const [name, oid] = line.split(" ");
    return { name, oid };
  });
}
async function stored(name, repo, wants, split = false) {
  const directory = join(artifacts, `${name}-store`);
  await mkdir(directory);
  const roots = split ? [wants.slice(0, 1), wants] : [wants];
  for (const [i, rootIds] of roots.entries()) {
    const pack = join(directory, `stored-${i}.pack`);
    await git(
      repo,
      [
        "pack-objects",
        "--stdout",
        "--revs",
        "--delta-base-offset",
        "--window=32",
        "--depth=50",
        "--threads=1",
        "--no-reuse-delta",
        "--no-reuse-object",
        "--no-use-bitmap-index",
      ],
      { input: `${rootIds.join("\n")}\n`, output: pack },
    );
    assert.ok(
      (await stat(pack)).size < 100_000_000,
      "stored corpus exceeds POC pack limit",
    );
    await command(indexer, [pack, pack.replace(/\.pack$/, ".idx")]);
  }
  await command(native, ["--table", directory], {
    output: join(directory, "objects.json"),
  });
  return directory;
}
async function generate(
  runtime,
  directory,
  output,
  wants,
  haves,
  limits = {},
  fault,
) {
  const args = [
    directory,
    output,
    JSON.stringify(wants),
    JSON.stringify(haves),
    JSON.stringify(limits),
    ...(fault ? [fault] : []),
  ];
  if (runtime === "wasm")
    return command(process.execPath, ["tests/e2e/read-host.mjs", ...args], {
      allowFailure: true,
    });
  const result = await command(
    "/usr/bin/time",
    [process.platform === "darwin" ? "-l" : "-v", native, ...args],
    { allowFailure: true },
  );
  const match =
    process.platform === "darwin"
      ? result.stderr.match(/(\d+)\s+maximum resident set size/)
      : result.stderr.match(/Maximum resident set size \(kbytes\):\s*(\d+)/);
  result.rss = match
    ? Number(match[1]) * (process.platform === "darwin" ? 1 : 1024)
    : null;
  return result;
}
async function verify(
  name,
  source,
  directory,
  sourceRefs,
  haves,
  report = true,
  extraHaves = [],
  bitmap = false,
) {
  const wants = [...new Set(sourceRefs.map((ref) => ref.oid))];
  async function closure(roots) {
    if (!roots.length) return [];
    return (
      await text(source, [
        "rev-list",
        "--objects",
        "--no-object-names",
        ...(bitmap ? ["--use-bitmap-index"] : []),
        ...roots,
      ])
    )
      .split("\n")
      .filter(Boolean);
  }
  // Revision-pruned walks can include trees already reachable from a have,
  // especially with unrelated want roots. Subtract complete object closures.
  const [wanted, known] = await Promise.all([closure(wants), closure(haves)]);
  const expected = new Set(wanted);
  for (const oid of known) expected.delete(oid);
  for (const runtime of ["native", "wasm"]) {
    const output = join(artifacts, `${name}.${runtime}.pack`);
    const result = await generate(runtime, directory, output, wants, [
      ...haves,
      ...extraHaves,
    ]);
    assert.equal(result.code, 0, `${name}/${runtime}: ${result.stderr}`);
    const summary = json(result.stdout);
    if (runtime === "wasm")
      assert.ok(
        summary.peak_wasm_memory <= 64 * 1024 * 1024,
        `${name}: Wasm memory ceiling`,
      );
    assert.ok(
      summary.peak_tracked_memory <= 56 * 1024 * 1024,
      `${name}: tracked memory ceiling`,
    );
    if (name.endsWith("-clone") && report)
      assert.equal(
        summary.blob_inflations,
        0,
        "Full clones must not inflate blobs",
      );
    if (name === "git-history-clone") {
      assert.ok(
        summary.lookup_requests + summary.range_requests <= 150,
        "Git clone exceeds 150 total storage/RPC requests",
      );
      assert.ok(
        summary.range_bytes <= summary.output_bytes * 1.5,
        "Git clone exceeds 1.5x read amplification",
      );
    }
    if (name === "git-history-incremental")
      assert.ok(
        summary.range_bytes <= summary.output_bytes * 2,
        "Git incremental exceeds 2x read amplification",
      );
    const recipient = await bare(join(artifacts, `${name}.${runtime}.git`));
    if (haves.length) {
      const baseline = join(artifacts, `${name}.${runtime}.baseline.pack`);
      await git(source, ["pack-objects", "--stdout", "--revs", "--threads=1"], {
        input: `${haves.join("\n")}\n`,
        output: baseline,
      });
      await git(recipient, ["index-pack", "--strict", "--stdin"], {
        inputFile: baseline,
      });
    }
    const index = output.replace(/\.pack$/, ".idx");
    await git(recipient, [
      "index-pack",
      "--strict",
      "--index-version=2",
      "-o",
      index,
      output,
    ]);
    const listing = await command("git", ["verify-pack", "-v", index]);
    const actual = new Set(
      listing.stdout
        .split("\n")
        .map((line) => line.split(" ")[0])
        .filter((oid) => /^[a-f0-9]{40}$/.test(oid)),
    );
    const missing = [...expected].filter((oid) => !actual.has(oid));
    const extra = [...actual].filter((oid) => !expected.has(oid));
    assert.equal(
      missing.length + extra.length,
      0,
      `${name}/${runtime}: object set differs from rev-list; missing=${missing.length} ${missing.slice(0, 5)}, extra=${extra.length} ${extra.slice(0, 5)}`,
    );
    assert.equal(summary.objects, expected.size);
    assert.equal(summary.output_bytes, (await stat(output)).size);
    await git(recipient, ["index-pack", "--strict", "--stdin"], {
      inputFile: output,
    });
    for (const ref of sourceRefs)
      await git(recipient, ["update-ref", ref.name, ref.oid]);
    const main = sourceRefs.find((r) => r.name.startsWith("refs/heads/"));
    if (main) await git(recipient, ["symbolic-ref", "HEAD", main.name]);
    await git(recipient, ["fsck", "--full", "--strict"]);
    checks++;
    if (report)
      rows.push({
        corpus: name,
        runtime,
        ...summary,
        wall_ms: Math.round(result.wall_ms),
        peak_rss: result.rss ?? null,
      });
  }
  assert.deepEqual(
    await readFile(join(artifacts, `${name}.native.pack`)),
    await readFile(join(artifacts, `${name}.wasm.pack`)),
    "native/Wasm output differs",
  );
  console.log(
    `PASS ${name}: native + Wasm, strict index/fsck and exact object set`,
  );
}
let history, unrelatedHave, corpora;
if (reuse) {
  console.log("Reusing frozen reader corpora...");
  const previous = JSON.parse(
    await readFile(join(reuse, "results.json"), "utf8"),
  );
  corpora = previous.manifest.map((corpus) => ({
    ...corpus,
    repo: corpus.repo.startsWith(artifacts)
      ? corpus.repo.replace(artifacts, reuse)
      : corpus.repo,
    directory: join(reuse, `${corpus.name}-store`),
  }));
  history = corpora.find((corpus) => corpus.name === "git-history").repo;
  unrelatedHave = await text(history, [
    "rev-parse",
    "refs/tags/v2.51.0^{commit}",
  ]);
} else {
  console.log("Preparing reader corpora from existing indexer fixtures...");
  history = await bare(join(artifacts, "git-history.git"));
  const historyExport = join(artifacts, "git-history.export");
  await git(
    join(core, "cache/git-v2.51.0-v2.52.0"),
    [
      "fast-export",
      "--signed-tags=strip",
      "--tag-of-filtered-object=rewrite",
      "--all",
    ],
    { output: historyExport },
  );
  await git(history, ["fast-import", "--quiet"], { inputFile: historyExport });
  unrelatedHave = await text(history, [
    "rev-parse",
    "refs/tags/v2.51.0^{commit}",
  ]);
  const older = (
    await text(history, [
      "rev-list",
      "--first-parent",
      "refs/tags/v2.52.0^{commit}",
    ])
  )
    .split("\n")
    .at(-1);
  await git(history, [
    "update-ref",
    "refs/heads/main",
    await text(history, ["rev-parse", "refs/tags/v2.52.0^{commit}"]),
  ]);
  await git(history, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  await git(history, ["repack", "-adb", "--write-bitmap-index"]);
  const gitHistory = { repo: history, haves: [older] };
  const blobSnapshots = await snapshotPair(
    "incompressible",
    join(core, "run/blob-repo"),
    "HEAD",
    "HEAD",
  );
  corpora = [
    { name: "forkabl", repo: root },
    { name: "limitless", repo: "/Users/arhmjn/projects/forkabl/limitless" },
    { name: "delta-heavy", repo: join(core, "run/delta-repo") },
    { name: "incompressible", ...blobSnapshots },
    { name: "git-history", ...gitHistory },
  ];
}
const prepared = [];
for (const corpus of corpora) {
  const sourceRefs = corpus.sourceRefs ?? (await refs(corpus.repo));
  const wants = [...new Set(sourceRefs.map((r) => r.oid))];
  const haves =
    corpus.haves ??
    (await text(corpus.repo, ["rev-list", "--max-count=6", "HEAD"]))
      .split("\n")
      .slice(-1);
  const directory =
    corpus.directory ?? (await stored(corpus.name, corpus.repo, wants));
  // Match normal preparation (stored() builds this inventory before timing).
  if (reuse) await command(native, ["--table", directory]);
  prepared.push({ ...corpus, sourceRefs, directory, wants, haves });
  manifest.push({ ...corpus, sourceRefs, haves });
  await verify(`${corpus.name}-clone`, corpus.repo, directory, sourceRefs, []);
  await verify(
    `${corpus.name}-incremental`,
    corpus.repo,
    directory,
    sourceRefs,
    haves,
  );
}
const realHistory = prepared.find((corpus) => corpus.name === "git-history");
await verify(
  "unrelated-have-bitmap",
  history,
  realHistory.directory,
  realHistory.sourceRefs,
  [unrelatedHave],
  false,
  [],
  true,
);
const small = prepared[0];
await verify(
  "unknown-have",
  small.repo,
  small.directory,
  small.sourceRefs,
  [],
  false,
  ["f".repeat(40)],
);
await verify(
  "empty-output",
  small.repo,
  small.directory,
  small.sourceRefs,
  small.wants,
  false,
);
const multiple = await stored("multiple-packs", small.repo, small.wants, true);
await verify(
  "multiple-packs",
  small.repo,
  multiple,
  small.sourceRefs,
  [],
  false,
);
for (const fixture of ["ofs-chain", "forward-ref"]) {
  const directory = join(artifacts, `${fixture}-store`);
  await mkdir(directory);
  await copyFile(
    join(core, `run/${fixture}.pack`),
    join(directory, "fixture.pack"),
  );
  await command(indexer, [
    join(directory, "fixture.pack"),
    join(directory, "fixture.idx"),
  ]);
  await command(native, ["--table", directory], {
    output: join(directory, "objects.json"),
  });
  const table = JSON.parse(
    await readFile(join(directory, "objects.json"), "utf8"),
  );
  const source = await bare(join(artifacts, `${fixture}-source.git`));
  await git(source, ["index-pack", "--strict", "--stdin"], {
    inputFile: join(directory, "fixture.pack"),
  });
  const sourceRefs = Object.keys(table).map((oid, i) => ({
    name: `refs/tags/object-${i}`,
    oid,
  }));
  await verify(`${fixture}-all`, source, directory, sourceRefs, [], false);
  const deepest = (
    await command("git", ["verify-pack", "-v", join(directory, "fixture.idx")])
  ).stdout
    .split("\n")
    .filter((s) => /^[a-f0-9]{40} /.test(s))
    .sort(
      (a, b) => Number(b.split(/\s+/)[5] ?? 0) - Number(a.split(/\s+/)[5] ?? 0),
    )[0]
    .split(" ")[0];
  await verify(
    `${fixture}-fallback`,
    source,
    directory,
    [{ name: "refs/tags/result", oid: deepest }],
    [],
    false,
  );
  for (const runtime of ["native", "wasm"]) {
    const result = await generate(
      runtime,
      directory,
      join(artifacts, `${fixture}-depth.${runtime}.pack`),
      [deepest],
      [],
      { max_delta_depth: 1 },
    );
    assert.equal(result.code, 1);
    assert.equal(json(result.stderr).code, "DepthLimit");
    checks++;
  }
  console.log(`PASS ${fixture}-depth: typed DepthLimit in native + Wasm`);
}
for (const [name, fault, limits, expected] of [
  ["missing-object", "missing", {}, "MissingObject"],
  ["short-range", "short", {}, "HostRange"],
  [
    "visited-limit",
    undefined,
    { max_objects: small.wants.length },
    "ObjectCountLimit",
  ],
  ["work-limit", undefined, { max_resolution_steps: 1 }, "WorkLimit"],
]) {
  for (const runtime of ["native", "wasm"]) {
    const result = await generate(
      runtime,
      small.directory,
      join(artifacts, `${name}.${runtime}.pack`),
      small.wants,
      [],
      limits,
      fault,
    );
    assert.equal(
      result.code,
      1,
      `${name}/${runtime}: expected typed failure, not signal/trap`,
    );
    assert.equal(
      json(result.stderr).code,
      expected,
      `${name}/${runtime}: ${result.stderr}`,
    );
    checks++;
  }
  console.log(`PASS ${name}: typed ${expected} in native + Wasm`);
}
const objectAccess = await verifyObjectAccess({
  root,
  artifacts,
  command,
  git,
  text,
  stored,
  prepared,
  author,
});
checks += objectAccess.checks;
const sourceManifest = JSON.parse(
  await readFile(join(core, "run/results.json"), "utf8"),
).manifest;
await writeFile(
  join(artifacts, "results.json"),
  JSON.stringify(
    { checks, sourceManifest, manifest, rows, objectAccess },
    null,
    2,
  ),
);
console.table(
  rows.map((r) => ({
    corpus: r.corpus,
    runtime: r.runtime,
    objects: r.objects,
    "pack MiB": (r.output_bytes / 2 ** 20).toFixed(2),
    "wall s": (r.wall_ms / 1000).toFixed(3),
    lookups: r.lookup_requests,
    "ranges/batches": `${r.range_requests}/${r.range_batches}`,
    "range MiB": (r.range_bytes / 2 ** 20).toFixed(2),
    "RSS MiB": r.peak_rss ? (r.peak_rss / 2 ** 20).toFixed(2) : "-",
    "Wasm MiB": r.peak_wasm_memory
      ? (r.peak_wasm_memory / 2 ** 20).toFixed(2)
      : "-",
    "tracked MiB": (r.peak_tracked_memory / 2 ** 20).toFixed(2),
    "copy/delta/full": `${r.copied_full}/${r.copied_delta}/${r.recompressed}`,
    "blob inflations": r.blob_inflations,
    "blob fallbacks": r.recompressed_blobs,
  })),
);
console.log(
  `PASS ${checks} reader E2E checks. Results: core/target/e2e-read/run/results.json`,
);
