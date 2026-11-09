import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { link, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { hardeningChecks } from "./core-hardening.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
process.chdir(root);
const cache = join(root, "core/target/e2e-core");
const artifacts = join(cache, "run");
await mkdir(artifacts, { recursive: true });
const native = join(root, "core/target/release/index-pack");
const prepareOnly = process.argv.includes("--prepare-only");
const includeLarge = process.argv.includes("--large");
const rows = [];
let checks = 0;
async function command(
  program,
  args,
  {
    cwd = root,
    input,
    output,
    allowFailure = false,
    ignore = false,
    env = process.env,
  } = {},
) {
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      signal: AbortSignal.timeout(600_000),
    });
    const stdout = [];
    const stderr = [];
    const stream = output ? createWriteStream(output) : undefined;
    if (stream) child.stdout.pipe(stream);
    else
      child.stdout.on("data", (bytes) => {
        if (!ignore) stdout.push(bytes);
      });
    child.stderr.on("data", (bytes) => stderr.push(bytes));
    child.on("error", reject);
    child.on("close", async (code, signal) => {
      if (stream && !stream.writableFinished)
        await new Promise((done) => stream.on("finish", done));
      const result = {
        code,
        signal,
        stdout: Buffer.concat(stdout).toString(),
        stderr: Buffer.concat(stderr).toString(),
        wall_ms: performance.now() - started,
      };
      if (signal || (code !== 0 && !allowFailure))
        reject(
          new Error(
            `${program} ${args.join(" ")} failed (${signal ?? code}): ${result.stderr}`,
          ),
        );
      else resolve(result);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}
const git = (repo, args, options) =>
  command("git", ["-C", repo, ...args], options);
async function repository(path) {
  await rm(path, { recursive: true, force: true });
  await mkdir(path, { recursive: true });
  await git(path, ["init", "-q", "-b", "main"]);
  // Fixture directories are repeatedly recreated; no detached maintenance may
  // retain handles into a previous run or race subsequent object writes.
  await git(path, ["config", "gc.auto", "0"]);
  await git(path, ["config", "maintenance.auto", "false"]);
  await git(path, ["config", "user.name", "Litegit E2E"]);
  await git(path, ["config", "user.email", "e2e@litegit.invalid"]);
}
let commitTick = 0;
async function commit(path, message) {
  await git(path, ["add", "."]);
  const date = `${1700000000 + commitTick++} +0000`;
  await git(
    path,
    [
      "-c",
      "commit.gpgSign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "-qm",
      message,
    ],
    {
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    },
  );
}
async function generatedRepos() {
  const delta = join(artifacts, "delta-repo");
  await repository(delta);
  for (let revision = 0; revision < 100; revision++) {
    for (let file = 0; file < 8; file++) {
      const lines = Array.from(
        { length: 500 },
        (_, i) =>
          `file ${file}, line ${i}: stable content ${i === revision ? revision : "original"}\n`,
      );
      await writeFile(join(delta, `${file}.txt`), lines.join(""));
    }
    await commit(delta, `edit ${revision}`);
  }
  const blob = join(artifacts, "blob-repo");
  await repository(blob);
  const bytes = Buffer.alloc(7 << 20);
  let state = 0x12345678;
  for (let i = 0; i < bytes.length; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    bytes[i] = state & 255;
  }
  await writeFile(join(blob, "incompressible.bin"), bytes);
  await commit(blob, "7 MiB incompressible blob");
  return { delta, blob };
}
async function fetchHistory(repo, args) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await git(repo, args, {
        env: {
          ...process.env,
          GIT_HTTP_LOW_SPEED_LIMIT: "1",
          GIT_HTTP_LOW_SPEED_TIME: "20",
        },
      });
    } catch (error) {
      if (attempt === 2) throw error;
      await new Promise((done) => setTimeout(done, 1000 * (attempt + 1)));
    }
  }
}
async function gitHistory(older = "v2.51.0") {
  const repo = join(cache, `cache/git-${older}-v2.52.0`);
  await mkdir(dirname(repo), { recursive: true });
  if (
    (await git(repo, ["rev-parse", "--git-dir"], { allowFailure: true }))
      .code !== 0
  ) {
    await mkdir(repo, { recursive: true });
    await git(repo, ["init", "--bare"]);
  }
  const refs = [older, "v2.52.0"];
  if (
    (
      await git(repo, ["show-ref", "--verify", "refs/tags/v2.52.0"], {
        allowFailure: true,
      })
    ).code !== 0
  ) {
    await fetchHistory(repo, [
      "fetch",
      "--no-tags",
      "--depth=1",
      "https://github.com/git/git.git",
      ...refs.map((tag) => `refs/tags/${tag}:refs/tags/${tag}`),
    ]);
  }
  const marker = join(repo, "litegit-slice-ready");
  try {
    assert.equal(await readFile(marker, "utf8"), `${older}..v2.52.0\n`);
  } catch {
    await fetchHistory(repo, [
      "fetch",
      "--no-tags",
      `--shallow-exclude=${older}`,
      "https://github.com/git/git.git",
      "refs/tags/v2.52.0:refs/tags/v2.52.0",
    ]);
    await writeFile(marker, `${older}..v2.52.0\n`);
  }
  return repo;
}
function lastJson(text) {
  const line = text
    .trim()
    .split("\n")
    .findLast((s) => s.startsWith("{"));
  return JSON.parse(line);
}
async function index(mode, pack, idx, limits = {}, chunk = 65536, fault = "") {
  const args = [pack, idx, JSON.stringify(limits), String(chunk), fault];
  if (mode === "wasm") {
    const result = await command(
      process.execPath,
      ["tests/e2e/core-host.mjs", ...args],
      { allowFailure: true },
    );
    return {
      ...result,
      summary: result.code === 0 ? lastJson(result.stdout) : undefined,
    };
  }
  const mac = process.platform === "darwin";
  const result = await command(
    "/usr/bin/time",
    [mac ? "-l" : "-v", native, ...args],
    { allowFailure: true },
  );
  const match = mac
    ? result.stderr.match(/(\d+)\s+maximum resident set size/)
    : result.stderr.match(/Maximum resident set size \(kbytes\):\s*(\d+)/);
  const cpu = mac
    ? /([\d.]+) user\s+([\d.]+) sys/.exec(result.stderr)
    : [
        null,
        /User time \(seconds\):\s*([\d.]+)/.exec(result.stderr)?.[1],
        /System time \(seconds\):\s*([\d.]+)/.exec(result.stderr)?.[1],
      ];
  assert.ok(
    cpu?.[1] !== undefined && cpu[2] !== undefined,
    "native CPU measurement missing",
  );
  return {
    ...result,
    summary:
      result.code === 0
        ? {
            ...lastJson(result.stdout),
            cpu_ms: (Number(cpu[1]) + Number(cpu[2])) * 1000,
          }
        : undefined,
    rss: match ? Number(match[1]) * (mac ? 1 : 1024) : null,
  };
}
async function verify(name, pack, limits = {}, chunk = 65536, report = false) {
  const expected = join(artifacts, `${name}.git.idx`);
  await command("git", [
    "index-pack",
    "--index-version=2",
    "-o",
    expected,
    pack,
  ]);
  const reference = await readFile(expected);
  for (const mode of ["native", "wasm"]) {
    const prefix = join(artifacts, `${name}.${mode}`);
    const idx = `${prefix}.idx`;
    await rm(`${prefix}.pack`, { force: true });
    await link(pack, `${prefix}.pack`);
    const result = await index(mode, pack, idx, limits, chunk);
    assert.equal(result.code, 0, `${name}/${mode}: ${result.stderr}`);
    assert.deepEqual(
      await readFile(idx),
      reference,
      `${name}/${mode}: index must match Git byte for byte`,
    );
    const verified = await command("git", ["verify-pack", "-v", idx]);
    const types = { commit: 0, tree: 0, blob: 0, tag: 0 };
    let deltas = 0;
    const entryTypes = [];
    for (const line of verified.stdout.split("\n")) {
      const fields = line.trim().split(/\s+/);
      if (!/^[0-9a-f]{40}$/.test(fields[0])) continue;
      types[fields[1]]++;
      entryTypes.push({
        offset: Number(fields[4]),
        type:
          ["", "commit", "tree", "blob", "tag"].indexOf(fields[1]) |
          (fields.length === 7 ? 128 : 0),
      });
      if (fields.length === 7) deltas++;
    }
    assert.equal(result.summary.objects, reference.readUInt32BE(1028));
    assert.equal(
      result.summary.pack_checksum,
      reference.subarray(-40, -20).toString("hex"),
    );
    assert.deepEqual(
      [
        result.summary.commits,
        result.summary.trees,
        result.summary.blobs,
        result.summary.tags,
      ],
      [types.commit, types.tree, types.blob, types.tag],
    );
    assert.equal(result.summary.deltas, deltas);
    entryTypes.sort((a, b) => a.offset - b.offset);
    assert.deepEqual(
      await readFile(`${idx}.types`),
      Buffer.from(entryTypes.map((entry) => entry.type)),
      "pack-order logical type vector matches Git",
    );
    assert.ok(result.summary.peak_tracked_memory <= 56 * 2 ** 20);
    assert.ok(result.summary.range_bytes <= 2 * result.summary.pack_bytes);
    if (mode === "wasm")
      assert.ok(result.summary.peak_wasm_memory <= 64 * 2 ** 20);
    assert.ok(
      result.summary.compressed_work_bytes <= result.summary.pack_bytes,
      "each compressed entry is decoded at most once",
    );
    checks++;
    if (report)
      rows.push({
        corpus: name,
        runtime: mode,
        objects: result.summary.objects,
        deltas: result.summary.deltas,
        pack_bytes: result.summary.pack_bytes,
        wall_ms: Math.round(result.wall_ms),
        peak_rss: result.rss ?? null,
        peak_wasm_memory: result.summary.peak_wasm_memory ?? null,
        peak_tracked_memory: result.summary.peak_tracked_memory,
        ranges: result.summary.range_requests,
        range_bytes: result.summary.range_bytes,
      });
  }
  console.log(
    `PASS ${name}: native + Wasm indexes match Git; verify-pack passed`,
  );
}
function oid(type, bytes) {
  return createHash("sha1")
    .update(`${type} ${bytes.length}\0`)
    .update(bytes)
    .digest();
}
function header(type, size) {
  const bytes = [];
  let byte = (type << 4) | (size & 15);
  size = Math.floor(size / 16);
  while (size) {
    bytes.push(byte | 128);
    byte = size & 127;
    size = Math.floor(size / 128);
  }
  return Buffer.from([...bytes, byte]);
}
function entry(type, bytes, base = Buffer.alloc(0), size = bytes.length) {
  return Buffer.concat([header(type, size), base, deflateSync(bytes)]);
}
function pack(entries, count = entries.length, version = 2) {
  const head = Buffer.alloc(12);
  head.write("PACK");
  head.writeUInt32BE(version, 4);
  head.writeUInt32BE(count, 8);
  const body = Buffer.concat([head, ...entries]);
  return Buffer.concat([body, createHash("sha1").update(body).digest()]);
}
function ofs(distance) {
  const bytes = [distance & 127];
  for (;;) {
    distance = Math.floor(distance / 128);
    if (distance === 0) break;
    distance--;
    bytes.unshift((distance & 127) | 128);
  }
  return Buffer.from(bytes);
}
async function fixtures() {
  const full = entry(3, Buffer.from("hello\n"));
  const valid = pack([full]);
  const flipped = Buffer.from(valid);
  flipped[flipped.length - 21] ^= 1;
  const trailer = Buffer.from(valid);
  trailer[trailer.length - 1] ^= 1;
  const chain = [entry(3, Buffer.from("a"))];
  let previous = 12;
  let offset = 12 + chain[0].length;
  for (let n = 1; n <= 8; n++) {
    const delta = entry(
      6,
      Buffer.from([n, n + 1, 0x90, n, 1, 120]),
      ofs(offset - previous),
    );
    chain.push(delta);
    previous = offset;
    offset += delta.length;
  }
  const cases = [
    ["truncated", valid.subarray(0, valid.length - 7), {}, "Truncated"],
    ["flipped-entry", flipped, {}, "Zlib"],
    ["bad-trailer", trailer, {}, "PackChecksum"],
    ["wrong-count", pack([full], 0), {}, "ObjectCountMismatch"],
    [
      "zlib-bomb",
      pack([entry(3, Buffer.alloc(4 << 20))]),
      { max_expanded_bytes: 1 << 20 },
      "ExpandedLimit",
    ],
    [
      "oversized-object",
      pack([entry(3, Buffer.alloc(0), Buffer.alloc(0), 9 << 20)]),
      {},
      "ObjectTooLarge",
    ],
    [
      "missing-ref",
      pack([entry(7, Buffer.from([1, 1, 1, 97]), Buffer.alloc(20, 0x11))]),
      {},
      "MissingBase",
    ],
    [
      "bad-ofs",
      pack([entry(6, Buffer.from([1, 1, 1, 97]), ofs(100))]),
      {},
      "InvalidOffset",
    ],
    ["deep-chain", pack(chain), { max_delta_depth: 4 }, "DepthLimit"],
    [
      "deep-chain-no-cache",
      pack(chain),
      { max_delta_depth: 4, base_cache_bytes: 0 },
      "DepthLimit",
    ],
    [
      "resolution-work-limit",
      pack(chain),
      { max_resolution_steps: 1, base_cache_bytes: 0 },
      "WorkLimit",
    ],
    [
      "compressed-config-ceiling",
      valid,
      { max_compressed_bytes: 2 ** 31 },
      "InvalidLimits",
    ],
    [
      "expanded-config-ceiling",
      valid,
      { max_expanded_bytes: 8 * 2 ** 30 + 1 },
      "InvalidLimits",
    ],
    [
      "work-config-ceiling",
      valid,
      { max_resolution_steps: 50_000_001 },
      "InvalidLimits",
    ],
    [
      "read-config-ceiling",
      valid,
      { max_pass2_read_factor: 5 },
      "InvalidLimits",
    ],
    ["version-3", pack([], 0, 3), {}, "UnsupportedVersion"],
    ["metadata-limit", valid, { max_metadata_bytes: 1 }, "MetadataLimit"],
    ["object-count-limit", valid, { max_objects: 0 }, "ObjectCountLimit"],
    [
      "compressed-limit",
      valid,
      { max_compressed_bytes: 12 },
      "CompressedLimit",
    ],
    [
      "delta-result-limit",
      pack([entry(7, Buffer.from([1, 100, 1, 97]), Buffer.alloc(20))]),
      { max_delta_result_bytes: 8 },
      "DeltaResultLimit",
    ],
    ["duplicate-oid", pack([full, full]), {}, "DuplicateObject"],
    ["reserved-type", pack([entry(0, Buffer.alloc(0))]), {}, "InvalidHeader"],
    [
      "header-overflow",
      pack([Buffer.from([0xb0, ...Array(10).fill(255)])]),
      {},
      "InvalidHeader",
    ],
    ["bad-count-header", pack([], 0xffffffff), {}, "ObjectCountLimit"],
    [
      "zero-ofs",
      pack([entry(6, Buffer.from([1, 1, 1, 97]), ofs(0))]),
      {},
      "InvalidOffset",
    ],
    [
      "size-mismatch",
      pack([entry(3, Buffer.alloc(1000), Buffer.alloc(0), 1)]),
      {},
      "SizeMismatch",
    ],
    [
      "stalled-refs",
      pack([
        entry(7, Buffer.from([1, 1, 1, 97]), Buffer.alloc(20, 1)),
        entry(7, Buffer.from([1, 1, 1, 98]), Buffer.alloc(20, 2)),
      ]),
      {},
      "MissingBase",
    ],
    [
      "memory-limit",
      pack([
        entry(3, Buffer.alloc(1 << 20)),
        entry(
          7,
          Buffer.from([128, 128, 64, 1, 1, 97]),
          oid("blob", Buffer.alloc(1 << 20)),
        ),
      ]),
      {
        max_memory_bytes: 2 << 20,
        max_metadata_bytes: 1 << 20,
        max_object_bytes: 1 << 20,
        max_delta_result_bytes: 1 << 20,
        base_cache_bytes: 0,
      },
      "MemoryLimit",
    ],
    [
      "delta-opcode",
      pack([
        entry(3, Buffer.from("a")),
        entry(7, Buffer.from([1, 1, 0]), oid("blob", Buffer.from("a"))),
      ]),
      {},
      "InvalidDelta",
    ],
  ];
  for (const [name, bytes, limits, expected] of cases) {
    const path = join(artifacts, `${name}.pack`);
    await writeFile(path, bytes);
    for (const mode of ["native", "wasm"]) {
      const result = await index(
        mode,
        path,
        join(artifacts, `${name}.${mode}.idx`),
        limits,
        7,
      );
      assert.equal(
        result.code,
        1,
        `${name}/${mode}: must fail without signal/trap`,
      );
      assert.equal(
        lastJson(result.stderr).code,
        expected,
        `${name}/${mode}: ${result.stderr}`,
      );
      checks++;
    }
    console.log(`PASS ${name}: typed ${expected} in native + Wasm`);
  }
  const base = Buffer.from("a");
  const middle = Buffer.from("ax");
  const positive = {
    empty: pack([]),
    "empty-blob": pack([entry(3, Buffer.alloc(0))]),
    "one-byte-chunks": valid,
    "ofs-chain": pack(chain),
    "forward-ref": pack([
      entry(7, Buffer.from([2, 3, 0x90, 2, 1, 121]), oid("blob", middle)),
      entry(7, Buffer.from([1, 2, 0x90, 1, 1, 120]), oid("blob", base)),
      entry(3, base),
    ]),
  };
  for (const [name, bytes] of Object.entries(positive)) {
    const path = join(artifacts, `${name}.pack`);
    await writeFile(path, bytes);
    await verify(name, path, {}, 1);
  }
}
console.log(
  "Building reproducible Git corpora (cache: core/target/e2e-core)...",
);
const { delta, blob } = await generatedRepos();
const history = await gitHistory();
const corpora = [
  ["forkabl", root, "HEAD\n"],
  ["limitless", "/Users/arhmjn/projects/forkabl/limitless", "HEAD\n"],
  ["delta-heavy", delta, "HEAD\n"],
  ["incompressible", blob, "HEAD\n"],
  ["git-v2.51.0..v2.52.0", history, "v2.52.0\n^v2.51.0\n"],
];
if (includeLarge)
  corpora.push([
    "git-v2.35.0..v2.52.0",
    await gitHistory("v2.35.0"),
    "v2.52.0\n^v2.35.0\n",
  ]);
const manifest = [];
for (const [name, repo, revs] of corpora) {
  const path = join(artifacts, `${name}.pack`);
  const large = name === "git-v2.35.0..v2.52.0";
  const packOptions = [
    "--stdout",
    "--revs",
    "--window=32",
    `--depth=${large ? 2 : 50}`,
    "--threads=1",
    ...(large
      ? ["--no-reuse-object", "--no-reuse-delta", "--compression=1"]
      : []),
  ];
  await git(repo, ["pack-objects", ...packOptions], {
    input: revs,
    output: path,
  });
  const packBytes = (await stat(path)).size;
  assert.ok(
    packBytes < 95 * 2 ** 20,
    `${name}: corpus pack must be under 95 MiB`,
  );
  if (large)
    assert.ok(
      packBytes >= 80 * 2 ** 20,
      "large Git corpus must be at least 80 MiB",
    );
  manifest.push({
    name,
    repo,
    packBytes,
    packOptions,
    revisions: revs.trim(),
    head: (await git(repo, ["rev-parse", revs.split("\n")[0]])).stdout.trim(),
  });
  if (!prepareOnly) await verify(name, path, {}, 65536, true);
}
await writeFile(
  join(artifacts, "corpus.json"),
  JSON.stringify(manifest, null, 2),
);
if (!prepareOnly) {
  await fixtures();
  const hostFaultChecks = await hardeningChecks({
    index,
    verify,
    pack,
    entry,
    header,
    ofs,
  });
  checks += hostFaultChecks;
  await writeFile(
    join(artifacts, "results.json"),
    JSON.stringify({ checks, manifest, rows }, null, 2),
  );
  console.table(
    rows.map((r) => ({
      corpus: r.corpus,
      runtime: r.runtime,
      objects: r.objects,
      deltas: r.deltas,
      "pack MiB": (r.pack_bytes / 2 ** 20).toFixed(2),
      "wall s": (r.wall_ms / 1000).toFixed(3),
      "RSS MiB": r.peak_rss ? (r.peak_rss / 2 ** 20).toFixed(2) : "-",
      "Wasm MiB": r.peak_wasm_memory
        ? (r.peak_wasm_memory / 2 ** 20).toFixed(2)
        : "-",
      "tracked MiB": (r.peak_tracked_memory / 2 ** 20).toFixed(2),
    })),
  );
  console.log(
    `PASS ${checks} E2E checks. Results and revision manifest: core/target/e2e-core/run/results.json`,
  );
}
