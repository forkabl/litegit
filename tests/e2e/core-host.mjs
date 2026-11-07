import { open, readFile, writeFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { initSync, PackIndexer } from "../../core/pkg/litegit_core.js";

const [pack, idx, limits = "{}", chunkArg = "65536"] = process.argv.slice(2);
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
};
let indexer;
let output;
const file = await open(pack);
try {
  indexer = new PackIndexer(limits);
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
  for (;;) {
    const json = indexer.next_request();
    sample();
    if (json === undefined) break;
    const request = JSON.parse(json);
    const bytes = Buffer.alloc(request.length);
    const { bytesRead } = await file.read(
      bytes,
      0,
      bytes.length,
      request.offset,
    );
    if (bytesRead !== request.length) throw new Error("short range read");
    indexer.provide(bytes);
    sample();
  }
  output = indexer.finish();
  sample();
  const summary = JSON.parse(output.summary());
  await writeFile(idx, output.idx());
  sample();
  console.log(
    JSON.stringify({
      ...summary,
      wall_ms: performance.now() - started,
      peak_wasm_memory: peak,
    }),
  );
} catch (error) {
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
