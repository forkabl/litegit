import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { deflateSync } from "node:zlib";

const directory = "core/target/step3-hostile";
// These are complete pack E2E fixtures, including the two orchestrator repros.
export async function hardeningChecks({
  index,
  verify,
  pack,
  entry,
  header,
  ofs,
}) {
  await mkdir(directory, { recursive: true });
  const names = ["uniform", "cluster", "padded-20", "padded-400"];
  for (const name of names) {
    const path = `${directory}/${name}.pack`;
    try {
      if ((await stat(path)).size > 0) continue;
    } catch {}
    console.log(`Preparing CPU adversary ${name}...`);
    if (name.startsWith("padded")) {
      const blocks = Math.floor((8 << 20) / 5);
      const z = Buffer.alloc(2 + blocks * 5 + 5 + 4);
      z[0] = 0x78;
      z[1] = 1;
      let p = 2;
      for (let i = 0; i < blocks; i++) {
        z[p + 3] = 255;
        z[p + 4] = 255;
        p += 5;
      }
      z[p] = 1;
      z[p + 3] = 255;
      z[p + 4] = 255;
      p += 5;
      z.writeUInt32BE(1, p);
      const entries = [Buffer.concat([header(3, 0), z])];
      let offset = 12 + entries[0].length;
      const count = name === "padded-20" ? 20 : 400;
      for (let i = 0; i < count; i++) {
        const lit = Buffer.from(`d${i}`);
        const program = Buffer.from([0, lit.length, lit.length, ...lit]);
        const e = Buffer.concat([
          header(6, program.length),
          ofs(offset - 12),
          deflateSync(program),
        ]);
        entries.push(e);
        offset += e.length;
      }
      await writeFile(path, pack(entries));
    } else {
      const n = 20000;
      const slots = 65536;
      const entries = [];
      for (let i = 0; i < n; i++) {
        for (let nonce = 0; ; nonce++) {
          const body = Buffer.from(`blob ${i} ${nonce}\n`);
          const oid = createHash("sha1")
            .update(`blob ${body.length}\0`)
            .update(body)
            .digest();
          let fnv = 2166136261;
          for (const byte of oid) fnv = Math.imul(fnv ^ byte, 16777619) >>> 0;
          if (name === "uniform" || (fnv & (slots - 1)) < 64) {
            entries.push(entry(3, body));
            break;
          }
        }
      }
      await writeFile(path, pack(entries));
    }
  }
  const metrics = [];
  for (const name of names) {
    const path = `${directory}/${name}.pack`;
    await verify(`hardening-${name}`, path);
    for (const mode of ["native", "wasm"]) {
      const result = await index(
        mode,
        path,
        `${directory}/${name}.${mode}.idx`,
      );
      assert.equal(result.code, 0, result.stderr);
      assert.ok(Number.isFinite(result.summary.cpu_ms));
      assert.equal(
        result.summary.objects,
        name === "padded-20" ? 21 : name === "padded-400" ? 401 : 20000,
      );
      if (name === "cluster") {
        const idx = await readFile(`${directory}/${name}.${mode}.idx`);
        for (let i = 0; i < 20000; i++) {
          let fnv = 2166136261;
          for (const byte of idx.subarray(1032 + i * 20, 1032 + (i + 1) * 20))
            fnv = Math.imul(fnv ^ byte, 16777619) >>> 0;
          assert.ok(
            (fnv & 65535) < 64,
            "cached fixture must cluster in the old FNV table",
          );
        }
      }
      if (name.startsWith("padded"))
        assert.ok(result.summary.compressed_work_bytes >= 8 * 2 ** 20);
      assert.ok(
        result.summary.compressed_work_bytes <= result.summary.pack_bytes,
        "no repeated inflate of padded base",
      );
      metrics.push({ case: name, mode, ...result.summary });
    }
  }
  for (const mode of ["native", "wasm"]) {
    const get = (name) =>
      metrics.find((r) => r.case === name && r.mode === mode);
    assert.ok(
      get("cluster").cpu_ms <= 3 * get("uniform").cpu_ms + 30,
      `${mode}: clustered OIDs amplify CPU: ${get("cluster").cpu_ms} vs ${get("uniform").cpu_ms} ms`,
    );
    assert.ok(
      get("cluster").lookup_probes < 20000 * 8,
      "randomized lookup must not cluster",
    );
    assert.ok(
      get("padded-400").cpu_ms <= 3 * get("padded-20").cpu_ms + 100,
      `${mode}: empty-block padding amplifies CPU with child count`,
    );
    assert.ok(
      get("padded-400").cpu_ms < (mode === "native" ? 500 : 1000),
      "padded-base CPU ceiling",
    );
  }
  await verify(
    "hardening-empty-base-zero-cache",
    `${directory}/padded-400.pack`,
    { base_cache_bytes: 0, max_pass2_read_factor: 1 },
  );
  const base = Buffer.from("a");
  const faultPack = `${directory}/host-fault.pack`;
  await writeFile(
    faultPack,
    pack([
      entry(3, base),
      entry(
        6,
        Buffer.from([1, 2, 0x90, 1, 1, 120]),
        ofs(entry(3, base).length),
      ),
    ]),
  );
  let faults = 0;
  for (const [fault, expected] of [
    ["short", "HostRange"],
    ["long", "HostRange"],
    ["shifted", "RangeChecksum"],
    ["changed", "RangeChecksum"],
    ["header", "RangeChecksum"],
    ["no-pending", "HostRange"],
  ]) {
    for (const mode of ["native", "wasm"]) {
      const out = `${directory}/fault-${fault}.${mode}.idx`;
      await rm(out, { force: true });
      const result = await index(mode, faultPack, out, {}, 65536, fault);
      assert.equal(result.code, 1, `${fault}/${mode}: ${result.stderr}`);
      const line = result.stderr
        .trim()
        .split("\n")
        .findLast((s) => s.startsWith("{"));
      assert.equal(
        JSON.parse(line).code,
        expected,
        `${fault}/${mode}: ${result.stderr}`,
      );
      await assert.rejects(stat(out), { code: "ENOENT" });
      faults++;
    }
    console.log(`PASS host ${fault}: typed ${expected} in native + Wasm`);
  }
  // Alternating forward references revisit raw windows; the read-work cap
  // rejects excess I/O before requesting it, in both file-backed hosts.
  const objectId = (bytes) =>
    createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest();
  const noise = Buffer.alloc(70 * 1024);
  let noiseState = 123;
  for (let i = 0; i < noise.length; i++) {
    noiseState ^= noiseState << 13;
    noiseState ^= noiseState >>> 17;
    noiseState ^= noiseState << 5;
    noise[i] = noiseState & 255;
  }
  const alternating = pack([
    entry(7, Buffer.from([1, 2, 0x90, 1, 1, 98]), objectId(Buffer.from("a"))),
    entry(
      7,
      Buffer.from([3, 4, 0x90, 3, 1, 100]),
      objectId(Buffer.from("abc")),
    ),
    entry(3, noise),
    entry(3, Buffer.from("a")),
    entry(7, Buffer.from([2, 3, 0x90, 2, 1, 99]), objectId(Buffer.from("ab"))),
  ]);
  const alternatingPath = `${directory}/alternating-refs.pack`;
  await writeFile(alternatingPath, alternating);
  await verify("hardening-alternating-refs", alternatingPath);
  for (const mode of ["native", "wasm"]) {
    const result = await index(
      mode,
      alternatingPath,
      `${directory}/alternating-budget.${mode}.idx`,
      { max_pass2_read_factor: 1 },
    );
    assert.equal(result.code, 1, result.stderr);
    assert.equal(
      JSON.parse(
        result.stderr
          .trim()
          .split("\n")
          .findLast((s) => s.startsWith("{")),
      ).code,
      "WorkLimit",
    );
    faults++;
  }
  // Alternate object sizes and branching deltas through the same fixed arenas.
  const parts = [];
  let offset = 12;
  for (const [i, size] of [
    7 << 20,
    64 << 10,
    3 << 20,
    128 << 10,
    5 << 20,
    16 << 10,
  ].entries()) {
    const bytes = Buffer.alloc(size, i + 65);
    const rootOffset = offset;
    const full = entry(3, bytes);
    parts.push(full);
    offset += full.length;
    for (let child = 0; child < 3; child++) {
      const varint = (n) => {
        const b = [];
        do {
          const v = n & 127;
          n = Math.floor(n / 128);
          b.push(v | (n ? 128 : 0));
        } while (n);
        return b;
      };
      // A literal result keeps large base validation while varying buffer sizes.
      const literal = Buffer.from(`s${i}-${child}`);
      const program = Buffer.from([
        ...varint(size),
        literal.length,
        literal.length,
        ...literal,
      ]);
      const e = entry(6, program, ofs(offset - rootOffset));
      parts.push(e);
      offset += e.length;
    }
  }
  const mixed = `${directory}/mixed-sizes.pack`;
  await writeFile(mixed, pack(parts));
  await verify("hardening-mixed-sizes", mixed);
  // A declared live frontier above wasm32's integer range must not wrap/panic.
  const wide = [entry(3, Buffer.alloc(0))];
  const parents = [];
  let wideOffset = 12 + wide[0].length;
  const huge = [128, 128, 128, 4]; // 8 MiB, encoded as a Git delta size.
  for (let i = 0; i < 600; i++) {
    parents.push(wideOffset);
    const e = entry(6, Buffer.from([0, ...huge, 0]), ofs(wideOffset - 12));
    wide.push(e);
    wideOffset += e.length;
  }
  for (const parent of parents) {
    const e = entry(6, Buffer.from([...huge, 0]), ofs(wideOffset - parent));
    wide.push(e);
    wideOffset += e.length;
  }
  const widePath = `${directory}/wide-frontier.pack`;
  await writeFile(widePath, pack(wide));
  for (const mode of ["native", "wasm"]) {
    const result = await index(mode, widePath, `${directory}/wide.${mode}.idx`);
    assert.equal(result.code, 1, result.stderr);
    assert.equal(
      JSON.parse(
        result.stderr
          .trim()
          .split("\n")
          .findLast((s) => s.startsWith("{")),
      ).code,
      "InvalidDelta",
    );
    faults++;
  }
  console.table(
    metrics.map((r) => ({
      case: r.case,
      mode: r.mode,
      cpuMs: +r.cpu_ms.toFixed(1),
      probes: r.lookup_probes,
      compressedMiB: +(r.compressed_work_bytes / 2 ** 20).toFixed(2),
      wasmMiB: r.peak_wasm_memory
        ? +(r.peak_wasm_memory / 2 ** 20).toFixed(2)
        : "-",
    })),
  );
  await writeFile(
    "core/target/step3-hardening.json",
    JSON.stringify(metrics, null, 2),
  );
  // verify() accounts for valid fixtures. Faults use the same two process hosts.
  return faults;
}
