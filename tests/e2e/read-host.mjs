import assert from "node:assert/strict";
import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { initSync, PackGenerator } from "../../core/pkg/litegit_core.js";

const [directory, outputPath, wants, haves, limits = "{}", fault] =
  process.argv.slice(2);
const table = JSON.parse(
  await readFile(join(directory, "objects.json"), "utf8"),
);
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
  assert.ok(
    peak <= 64 * 1024 * 1024,
    `Wasm linear memory exceeded 64 MiB: ${peak}`,
  );
};
const started = performance.now();
let generator;
const output = await open(outputPath, "w");
try {
  generator = new PackGenerator(wants, haves, limits);
  sample();
  for (;;) {
    const event = JSON.parse(generator.next_event());
    sample();
    if (event.kind === "lookup") {
      generator.provide_lookup(
        JSON.stringify(
          event.oids.map((oid) =>
            fault === "missing" ? null : (table[oid] ?? null),
          ),
        ),
      );
    } else if (event.kind === "ranges") {
      const chunks = await Promise.all(
        event.ranges.map(async ({ pack_id, offset, length }) => {
          const file = await open(join(directory, `${pack_id}.pack`));
          try {
            const bytes = Buffer.alloc(length);
            const { bytesRead } = await file.read(bytes, 0, length, offset);
            if (bytesRead !== length)
              throw new Error("host file range is short");
            return bytes;
          } finally {
            await file.close();
          }
        }),
      );
      const bytes = Buffer.concat(chunks);
      generator.provide_ranges(
        fault === "short" ? bytes.subarray(0, -1) : bytes,
      );
    } else if (event.kind === "chunk") {
      const chunk = generator.take_chunk();
      if (chunk.length > 65536) throw new Error("unbounded output chunk");
      await output.writeFile(chunk);
    } else if (event.kind === "done") {
      console.log(
        JSON.stringify({
          ...event.summary,
          peak_wasm_memory: peak,
          wall_ms: performance.now() - started,
        }),
      );
      break;
    } else throw new Error("unknown reader event");
    sample();
  }
} catch (error) {
  sample();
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
  generator?.free();
  await output.close();
}
