// End-to-end checks for the Rust pack merger (core/src/compact), natively and
// through Wasm in Node. Source packs come from successive history ranges of
// real repositories, indexed by our indexer as the Worker stores them.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const root = fileURLToPath(new URL("../../", import.meta.url));
process.chdir(root);
const nativeMerge = join(root, "core/target/release/merge-packs");
const nativeIndex = join(root, "core/target/release/index-pack");
const work = await mkdtemp(join(tmpdir(), "litegit-compact-e2e-"));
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
  LANG: "C",
  LC_ALL: "C",
};
const checks = [];
const metrics = [];
let failures = 0;
const MiB = 2 ** 20;

function run(program, args, { cwd = root, input, env = gitEnv, output } = {}) {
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
    child.on("close", async (code, signal) => {
      const stdout = Buffer.concat(out);
      if (output) await writeFile(output, stdout);
      resolve({
        code,
        signal,
        stdout: stdout.toString(),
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
  return result.stdout.trim();
}

async function check(name, body) {
  const start = performance.now();
  try {
    await body();
    checks.push({
      check: name,
      result: "PASS",
      ms: Math.round(performance.now() - start),
    });
  } catch (error) {
    failures++;
    checks.push({
      check: name,
      result: "FAIL",
      ms: Math.round(performance.now() - start),
    });
    console.error(`FAIL ${name}\n${error.stack ?? error}\n`);
  }
}

const lastJson = (text) =>
  JSON.parse(
    text
      .trim()
      .split("\n")
      .findLast((l) => l.startsWith("{")),
  );

// Runs one merger host; returns its summary or typed error, wall time, and RSS.
async function merge(mode, name, sources, limits = {}, env = {}) {
  const pack = join(work, `${name}.${mode}.pack`);
  const idx = join(work, `${name}.${mode}.idx`);
  const args = [
    pack,
    idx,
    JSON.stringify(limits),
    ...sources.flatMap((s) => [s.pack, s.idx]),
  ];
  const started = performance.now();
  const mac = process.platform === "darwin";
  const result =
    mode === "native"
      ? await run("/usr/bin/time", [mac ? "-l" : "-v", nativeMerge, ...args], {
          env: { ...gitEnv, ...env },
        })
      : await run(process.execPath, ["tests/e2e/merge-host.mjs", ...args], {
          env: { ...gitEnv, ...env },
        });
  const wallMs = Math.round(performance.now() - started);
  assert.equal(
    result.signal,
    null,
    `${name}/${mode}: killed by ${result.signal}`,
  );
  if (result.code !== 0) {
    assert.equal(
      result.code,
      1,
      `${name}/${mode}: exit ${result.code}\n${result.stderr}`,
    );
    const line = result.stderr
      .trim()
      .split("\n")
      .find((l) => l.startsWith('{"code"'));
    assert.ok(line, `${name}/${mode}: untyped failure\n${result.stderr}`);
    return { error: JSON.parse(line) };
  }
  const rss = mac
    ? result.stderr.match(/(\d+)\s+maximum resident set size/)?.[1]
    : (result.stderr.match(
        /Maximum resident set size \(kbytes\):\s*(\d+)/,
      )?.[1] ?? 0) * 1024;
  return {
    summary: lastJson(result.stdout),
    pack,
    idx,
    wallMs,
    rss: rss ? Number(rss) : null,
  };
}

async function oidsOf(idx) {
  const out = await run("git", ["show-index"], { input: await readFile(idx) });
  return out.stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(" ")[1]);
}

// Packs a revision range and stores it the way the Worker does: our indexer
// writes the idx, which must equal Git's.
async function sourcePack(repo, name, revs, { ofs }) {
  const pack = join(work, `${name}.pack`);
  await run(
    "git",
    [
      "-C",
      repo,
      "pack-objects",
      "--stdout",
      "--revs",
      "--window=32",
      "--depth=50",
      "--threads=1",
      ...(ofs ? ["--delta-base-offset"] : []),
    ],
    { input: `${revs.join("\n")}\n`, output: pack },
  );
  const idx = join(work, `${name}.idx`);
  const indexed = await run(nativeIndex, [pack, idx]);
  assert.equal(indexed.code, 0, `index ${name}: ${indexed.stderr}`);
  const reference = join(work, `${name}.git.idx`);
  await git(root, ["index-pack", "-o", reference, pack]);
  assert.ok(
    (await readFile(idx)).equals(await readFile(reference)),
    `${name}: indexer idx differs`,
  );
  return { name, pack, idx, size: (await stat(pack)).size };
}

async function seriesOf(repo, label) {
  const commits = (
    await git(repo, ["rev-list", "--first-parent", "--reverse", "HEAD"])
  ).split("\n");
  assert.ok(commits.length >= 8, `${label}: needs at least 8 commits`);
  const at = (fraction) => commits[Math.floor((commits.length - 1) * fraction)];
  const [q1, q2, q3] = [at(0.25), at(0.5), at(0.75)];
  // Successive pushes, with overlaps that duplicate objects across packs,
  // OFS and REF delta encodings, and a final full-history pack.
  return [
    await sourcePack(repo, `${label}-1`, [q1], { ofs: true }),
    await sourcePack(repo, `${label}-2`, [q2, `^${q1}`], { ofs: false }),
    await sourcePack(repo, `${label}-3`, [q3, `^${q1}`], { ofs: true }),
    await sourcePack(repo, `${label}-4`, ["HEAD", `^${q2}`], { ofs: true }),
    await sourcePack(repo, `${label}-5`, ["HEAD"], { ofs: true }),
  ];
}

async function verifyMerge(label, repo, sources, { fixtureShape = true } = {}) {
  const results = {};
  for (const mode of ["native", "wasm"]) {
    const result = await merge(mode, label, sources);
    assert.ok(
      result.summary,
      `${label}/${mode}: ${JSON.stringify(result.error)}`,
    );
    results[mode] = result;
  }
  const { native, wasm } = results;
  const { peak_wasm_memory: peakWasm, ...wasmSummary } = wasm.summary;
  assert.deepEqual(
    wasmSummary,
    native.summary,
    "native and Wasm summaries differ",
  );
  assert.ok(
    (await readFile(native.pack)).equals(await readFile(wasm.pack)),
    "packs differ",
  );
  assert.ok(
    (await readFile(native.idx)).equals(await readFile(wasm.idx)),
    "idx files differ",
  );
  assert.ok(peakWasm <= 64 * MiB, `Wasm memory ${peakWasm} exceeds 64 MiB`);
  // A 64 KiB window splits headers and entries across reads; output is identical.
  const small = await merge("native", `${label}-small`, sources, {
    read_window_bytes: 64 << 10,
    max_pending_output_bytes: 1 << 20,
  });
  assert.ok(small.summary, JSON.stringify(small.error));
  assert.ok(
    (await readFile(small.pack)).equals(await readFile(native.pack)),
    "window size changed output",
  );
  const s = native.summary;
  const reference = join(work, `${label}.reference.idx`);
  await git(root, ["index-pack", "-o", reference, native.pack]);
  assert.ok(
    (await readFile(native.idx)).equals(await readFile(reference)),
    "idx differs from git index-pack",
  );
  await git(root, ["verify-pack", "-v", native.idx]);
  const ours = join(work, `${label}.ours.idx`);
  const reindexed = await run(nativeIndex, [native.pack, ours]);
  assert.equal(
    reindexed.code,
    0,
    `our indexer on merged pack: ${reindexed.stderr}`,
  );
  assert.ok(
    (await readFile(ours)).equals(await readFile(reference)),
    "our indexer disagrees",
  );
  const union = new Set();
  for (const source of sources)
    for (const oid of await oidsOf(source.idx)) union.add(oid);
  const merged = await oidsOf(native.idx);
  assert.equal(
    merged.length,
    new Set(merged).size,
    "duplicate object in merged pack",
  );
  assert.deepEqual(
    [...merged].sort(),
    [...union].sort(),
    "merged objects differ from the union",
  );
  assert.equal(s.objects, union.size);
  assert.equal(s.input_objects - s.duplicates_dropped, s.objects);
  assert.ok(s.duplicates_dropped > 0, "fixture should contain duplicates");
  if (fixtureShape) {
    assert.ok(
      s.ofs_deltas > 0 && s.ref_deltas > 0,
      "fixture should contain OFS and REF deltas",
    );
  }
  assert.ok(
    s.bytes_read <= 2 * s.input_bytes,
    "preflight plus copy read more than twice the input",
  );
  const repoCopy = join(work, `${label}.fsck.git`);
  await git(root, ["init", "-q", "--bare", repoCopy]);
  const base = join(repoCopy, `objects/pack/pack-${s.pack_checksum}`);
  await copyFile(native.pack, `${base}.pack`);
  await copyFile(native.idx, `${base}.idx`);
  await git(repoCopy, [
    "update-ref",
    "refs/heads/main",
    await git(repo, ["rev-parse", "HEAD"]),
  ]);
  await git(repoCopy, ["fsck", "--full", "--strict", "--no-progress"]);
  metrics.push({
    corpus: label,
    packs: s.packs,
    "objects in/out": `${s.input_objects}/${s.objects}`,
    "input MiB": (s.input_bytes / MiB).toFixed(2),
    "output MiB": (s.output_bytes / MiB).toFixed(2),
    "read/input": (s.bytes_read / s.input_bytes).toFixed(3),
    requests: s.range_requests,
    "OFS/rebased/REF": `${s.ofs_deltas}/${s.ofs_rebased}/${s.ref_deltas}`,
    "native ms": native.wallMs,
    "wasm ms": wasm.wallMs,
    "native RSS MiB": native.rss ? (native.rss / MiB).toFixed(1) : "-",
    "Wasm MiB": (peakWasm / MiB).toFixed(1),
    "metadata MiB": (s.metadata_bytes / MiB).toFixed(2),
  });
  return results;
}

async function syntheticRepo() {
  const repo = join(work, "synthetic");
  await git(root, ["init", "-q", "-b", "main", repo]);
  let state = 0x9e3779b9;
  const random = (length) =>
    Buffer.from(
      Array.from({ length }, () => {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return state & 255;
      }),
    );
  const binary = random(512 * 1024);
  for (let revision = 0; revision < 40; revision++) {
    for (let file = 0; file < 6; file++) {
      // Files shrink over time, so Git deltifies newer blobs against older,
      // larger ones; overlapping packs then hold deltas whose base copy is
      // dropped as a duplicate.
      const lines = Array.from(
        { length: 800 - revision * 10 },
        (_, i) =>
          `file ${file} line ${i}: ${i % 40 === revision ? `edit ${revision}` : "stable"}\n`,
      );
      await mkdir(join(repo, `dir${file % 3}`), { recursive: true });
      await writeFile(
        join(repo, `dir${file % 3}`, `${file}.txt`),
        lines.join(""),
      );
    }
    binary.fill(revision, revision * 1000, revision * 1000 + 100);
    await writeFile(
      join(repo, "blob.bin"),
      binary.subarray(0, binary.length - revision * 4096),
    );
    const date = `${1700000000 + revision} +0000`;
    await git(repo, ["add", "-A"]);
    await git(repo, ["commit", "-q", "-m", `revision ${revision}`], {
      env: { ...gitEnv, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    });
  }
  return repo;
}

// Large incompressible blobs: entries exceed the 4 MiB read window.
async function largeRepo() {
  const repo = join(work, "large");
  await git(root, ["init", "-q", "-b", "main", repo]);
  let state = 0x2545f491;
  const blob = Buffer.from(
    Array.from({ length: 6 * MiB }, () => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return state & 255;
    }),
  );
  for (let revision = 0; revision < 10; revision++) {
    // Rewrite a different 1 MiB region each time, defeating delta compression
    // for part of every version.
    for (let i = 0; i < MiB; i++)
      blob[revision * 512 * 1024 + i] = (blob[i] + revision * 31) & 255;
    await writeFile(join(repo, "large.bin"), blob);
    await writeFile(
      join(repo, `note-${revision}.txt`),
      `revision ${revision}\n`,
    );
    const date = `${1700000000 + revision} +0000`;
    await git(repo, ["add", "-A"]);
    await git(repo, ["commit", "-q", "-m", `large ${revision}`], {
      env: { ...gitEnv, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    });
  }
  return repo;
}

const synthetic = await syntheticRepo();
const syntheticSources = await seriesOf(synthetic, "synthetic");
const repoSources = await seriesOf(root, "litegit");
const large = await largeRepo();
const largeSources = await seriesOf(large, "large");

await check("merge synthetic delta-heavy history (5 packs)", () =>
  verifyMerge("synthetic", synthetic, syntheticSources),
);
await check("merge this repository's history (5 packs)", () =>
  verifyMerge("litegit", root, repoSources),
);
await check("merge large-object history (entries span reads)", () =>
  verifyMerge("large", large, largeSources, { fixtureShape: false }),
);
await check("merge a single pack reproduces it", async () => {
  const [only] = syntheticSources;
  const result = await merge("native", "single", [only]);
  assert.ok(result.summary, JSON.stringify(result.error));
  assert.ok(
    (await readFile(result.pack)).equals(await readFile(only.pack)),
    "single-pack merge differs",
  );
  assert.ok((await readFile(result.idx)).equals(await readFile(only.idx)));
});

async function expectError(name, sources, code, limits = {}, env = {}) {
  for (const mode of ["native", "wasm"]) {
    const result = await merge(mode, `invalid-${name}`, sources, limits, env);
    assert.ok(result.error, `${name}/${mode}: expected ${code}, got success`);
    assert.equal(
      result.error.code,
      code,
      `${name}/${mode}: ${JSON.stringify(result.error)}`,
    );
  }
}

await check(
  "rejects corrupt source bytes, bad idx, and host faults",
  async () => {
    const [p1, p2, , , p5] = syntheticSources;
    const corrupt = { ...p2, pack: join(work, "corrupt.pack") };
    const bytes = Buffer.from(await readFile(p2.pack));
    bytes[Math.floor(bytes.length / 2)] ^= 0xff;
    await writeFile(corrupt.pack, bytes);
    await expectError("crc", [p1, corrupt], "CrcMismatch");
    const tampered = { ...p1, idx: join(work, "tampered.idx") };
    const idx = Buffer.from(await readFile(p1.idx));
    idx[1100] ^= 1;
    await writeFile(tampered.idx, idx);
    await expectError("idx-checksum", [tampered], "IndexChecksum");
    await expectError("wrong-idx", [{ ...p2, idx: p5.idx }], "InvalidIndex");
    await expectError(
      "short-read",
      [p1],
      "HostRange",
      {},
      { MERGE_HOST_SHORT: "1" },
    );
    await expectError("object-limit", [p1, p2], "ObjectCountLimit", {
      max_objects: 10,
    });
    await expectError(
      "unique-limit-at-seal",
      [p1, p2],
      "ObjectCountLimit",
      {
        max_unique_objects: 10,
      },
      { MERGE_HOST_SHORT: "1" },
    );
    await expectError("limits", [p1], "InvalidLimits", {
      read_window_bytes: 1,
    });
  },
);

await check("bounds delta depth across repeated merges", async () => {
  const sources = [];
  const payload = (i) => Buffer.from(`payload-${String(i).padStart(3, "0")}`);
  const hash = (bytes) => createHash("sha1").update(bytes).digest();
  const oid = (bytes) =>
    hash(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]));
  for (let i = 1; i <= 129; i++) {
    const base = payload(i - 1),
      result = payload(i);
    // Each source is self-contained and has depth one. Duplicate selection
    // replaces the next full base with its earlier delta representation.
    const delta = Buffer.concat([
      Buffer.from([base.length, result.length, result.length]),
      result,
    ]);
    const header = Buffer.from("PACK00000000");
    header.writeUInt32BE(2, 4);
    header.writeUInt32BE(2, 8);
    const bytes = Buffer.concat([
      header,
      Buffer.from([0x30 | base.length]),
      deflateSync(base),
      Buffer.from([0x70 | delta.length]),
      oid(base),
      deflateSync(delta),
    ]);
    const pack = join(work, `chain-${i}.pack`);
    const idx = join(work, `chain-${i}.idx`);
    await writeFile(pack, Buffer.concat([bytes, hash(bytes)]));
    await git(root, ["index-pack", "-o", idx, pack]);
    sources.push({ pack, idx });
  }

  for (const mode of ["native", "wasm"]) {
    const prior = await merge(mode, `depth-128-${mode}`, sources.slice(0, 128));
    assert.ok(prior.summary, JSON.stringify(prior.error));
    assert.equal(prior.summary.max_delta_depth, 1);
    await git(root, ["verify-pack", "-v", prior.idx]);
    const next = await merge(mode, `depth-129-${mode}`, [prior, sources[128]]);
    assert.ok(next.summary, JSON.stringify(next.error));
    assert.equal(next.summary.max_delta_depth, 1);
    await git(root, ["verify-pack", "-v", next.idx]);
  }
});

await check("depth admission and shallow forward bases", async () => {
  const hash = (b) => createHash("sha1").update(b).digest();
  const payload = (i) => Buffer.from(`value-${i}`);
  const oid = (b) =>
    hash(Buffer.concat([Buffer.from(`blob ${b.length}\0`), b]));
  async function fixture(name, entries) {
    const header = Buffer.from("PACK00000000");
    header.writeUInt32BE(2, 4);
    header.writeUInt32BE(entries.length, 8);
    const bytes = Buffer.concat([header, ...entries]);
    const pack = join(work, `${name}.pack`),
      idx = join(work, `${name}.idx`);
    await writeFile(pack, Buffer.concat([bytes, hash(bytes)]));
    await git(root, ["index-pack", "-o", idx, pack]);
    return { pack, idx };
  }
  const full = (b) =>
    Buffer.concat([Buffer.from([0x30 | b.length]), deflateSync(b)]);
  const delta = (a, b) =>
    Buffer.concat([Buffer.from([a.length, b.length, b.length]), b]);
  const ref = (a, b) => {
    const d = delta(a, b);
    return Buffer.concat([
      Buffer.from([0x70 | d.length]),
      oid(a),
      deflateSync(d),
    ]);
  };
  const [a, b, c, d] = [0, 1, 2, 3].map(payload);
  const deep = await fixture("source-depth", [
    full(a),
    ref(a, b),
    ref(b, c),
    ref(c, d),
  ]);
  for (const mode of ["native", "wasm"]) {
    const failed = await merge(mode, `admission-${mode}`, [deep], {
      max_delta_depth: 2,
    });
    assert.equal(failed.error?.code, "DepthLimit");
    assert.equal(
      (await stat(join(work, `admission-${mode}.${mode}.pack`))).size,
      0,
      "depth failed after output began",
    );
  }
  const first = full(a),
    db = delta(a, b),
    dc = delta(b, c);
  const second = Buffer.concat([
    Buffer.from([0x60 | db.length, first.length]),
    deflateSync(db),
  ]);
  const third = Buffer.concat([
    Buffer.from([0x60 | dc.length, second.length]),
    deflateSync(dc),
  ]);
  const ofs = await fixture("forward-ofs", [first, second, third]);
  const shallow = await fixture("shallow-base", [full(b)]);
  for (const mode of ["native", "wasm"]) {
    const merged = await merge(mode, `shallow-${mode}`, [ofs, shallow]);
    assert.ok(merged.summary, JSON.stringify(merged.error));
    assert.equal(merged.summary.ofs_to_ref, 1);
    assert.equal(merged.summary.max_delta_depth, 1);
    const oracle = join(work, `shallow-${mode}.oracle.idx`);
    await git(root, ["index-pack", "-o", oracle, merged.pack]);
    assert.deepEqual(await readFile(oracle), await readFile(merged.idx));
    await git(root, ["verify-pack", "-v", merged.idx]);
    const backward = await merge(mode, `backward-${mode}`, [shallow, ofs]);
    assert.ok(backward.summary, JSON.stringify(backward.error));
    assert.equal(backward.summary.ofs_rebased, 1);
    await git(root, ["verify-pack", "-v", backward.idx]);
  }
});

await rm(work, { recursive: true, force: true });
console.table(metrics);
const width = Math.max(...checks.map((row) => row.check.length));
console.log(`${"Check".padEnd(width)} Result       ms`);
for (const row of checks)
  console.log(
    `${row.check.padEnd(width)} ${row.result.padEnd(6)} ${String(row.ms).padStart(8)}`,
  );
console.log(
  `${failures ? "FAIL" : "PASS"}: ${checks.length - failures} passed, ${failures} failed, 0 skipped`,
);
process.exitCode = failures ? 1 : 0;
