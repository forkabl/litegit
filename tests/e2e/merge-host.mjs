// Wasm E2E host: merge-host.mjs OUT_PACK OUT_IDX LIMITS_JSON PACK IDX [PACK IDX ...]
// Mirrors core/src/bin/merge-packs.rs through the wasm-bindgen PackMerger.
import { open, readFile, writeFile } from "node:fs/promises";
import { initSync, PackMerger } from "../../core/pkg/litegit_core.js";

const [outPack, outIdx, limits, ...pairs] = process.argv.slice(2);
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
const files = [];
let merger;
let result;
const out = await open(outPack, "w");
try {
  merger = new PackMerger(limits);
  for (let i = 0; i < pairs.length; i += 2) {
    const file = await open(pairs[i]);
    files.push(file);
    merger.add_pack((await file.stat()).size, await readFile(pairs[i + 1]));
    sample();
  }
  for (;;) {
    const json = merger.next_request();
    sample();
    if (json === undefined) break;
    const { pack, offset, length } = JSON.parse(json);
    const bytes = Buffer.alloc(length);
    const { bytesRead } = await files[pack].read(bytes, 0, length, offset);
    if (bytesRead !== length) throw new Error("short read");
    merger.provide(
      process.env.MERGE_HOST_SHORT ? bytes.subarray(0, length - 1) : bytes,
    );
    sample();
    await out.write(merger.take_output());
  }
  await out.write(merger.take_output());
  result = merger.finish();
  sample();
  await out.write(result.tail());
  await writeFile(outIdx, result.idx());
  sample();
  console.log(
    JSON.stringify({ ...JSON.parse(result.summary()), peak_wasm_memory: peak }),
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
  result?.free();
  merger?.free();
  await out.close();
  for (const file of files) await file.close();
}
