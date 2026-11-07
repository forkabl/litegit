import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { open, readFile, writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { initSync, PackIndexer } from "../../core/pkg/litegit_core.js";

const [pack, idx, limits = "{}", chunkArg = "65536", fault = ""] =
  process.argv.slice(2);
const started = performance.now();
const wasm = initSync({
  module: new WebAssembly.Module(
    await readFile(
      new URL("../../core/pkg/litegit_core_bg.wasm", import.meta.url),
    ),
  ),
});
let peak = wasm.memory.buffer.byteLength;
const sample = () => {
  peak = Math.max(peak, wasm.memory.buffer.byteLength);
  assert.ok(peak <= 64 * 2 ** 20, "Wasm linear memory exceeds 64 MiB");
};
let indexer;
let output;
const file = await open(pack);
const cpuStart = process.cpuUsage();
try {
  indexer = new PackIndexer(limits, randomBytes(16));
  const chunk = Buffer.alloc(Number(chunkArg));
  let offset = 0;
  for (;;) {
    const { bytesRead } = await file.read(chunk, 0, chunk.length, offset);
    if (!bytesRead) break;
    indexer.push(chunk.subarray(0, bytesRead));
    sample();
    offset += bytesRead;
  }
  indexer.end_input();
  sample();
  if (fault === "no-pending") indexer.provide(new Uint8Array());
  let injected = false;
  for (;;) {
    const json = indexer.next_request();
    sample();
    if (json === undefined) break;
    const request = JSON.parse(json);
    let bytes = Buffer.alloc(
      request.length + (!injected && fault === "long" ? 1 : 0),
    );
    const { bytesRead } = await file.read(
      bytes,
      0,
      request.length,
      request.offset + (!injected && fault === "shifted" ? 1 : 0),
    );
    if (bytesRead !== request.length && fault !== "shifted")
      throw new Error("short range read");
    if (!injected) {
      if (fault === "short") bytes = bytes.subarray(0, request.length - 1);
      if (fault === "header") bytes[12] ^= 1;
      if (fault === "changed") bytes[13] ^= 1;
      injected = true;
    }
    indexer.provide(bytes);
    sample();
  }
  output = indexer.finish();
  sample();
  const summary = JSON.parse(output.summary());
  await writeFile(idx, output.idx());
  await writeFile(`${idx}.types`, output.object_types());
  sample();
  console.log(
    JSON.stringify({
      ...summary,
      wall_ms: performance.now() - started,
      cpu_ms:
        Object.values(process.cpuUsage(cpuStart)).reduce((a, b) => a + b, 0) /
        1000,
      peak_wasm_memory: peak,
    }),
  );
} catch (error) {
  sample();
  // A trap is a test failure, never an accepted typed rejection.
  let typed;
  try {
    typed = JSON.parse(error);
  } catch {
    throw error;
  }
  if (!typed.code || !typed.message) throw error;
  console.error(JSON.stringify(typed));
  process.exitCode = 1;
} finally {
  output?.free();
  indexer?.free();
  await file.close();
}
