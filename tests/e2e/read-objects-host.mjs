import assert from "node:assert/strict";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  initSync,
  ObjectReader,
  PathLookup,
} from "../../core/pkg/litegit_core.js";

const [mode, directory, first, second, limits = "{}", fault] =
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
let operation;
let ordinal = 0;
try {
  if (mode === "objects") {
    await mkdir(first, { recursive: true });
    operation = new ObjectReader(second, limits);
  } else if (mode === "path") operation = new PathLookup(first, second, limits);
  else throw new Error("unknown read mode");
  sample();
  for (;;) {
    const event = JSON.parse(operation.next_event());
    sample();
    if (event.kind === "lookup") {
      operation.provide_lookup(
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
            assert.equal(bytesRead, length);
            return bytes;
          } finally {
            await file.close();
          }
        }),
      );
      const bytes = Buffer.concat(chunks);
      operation.provide_ranges(
        fault === "short" ? bytes.subarray(0, -1) : bytes,
      );
    } else if (event.kind === "object") {
      const bytes = operation.take_object();
      sample();
      assert.equal(bytes.length, event.size);
      await writeFile(join(first, `${ordinal}.bin`), bytes);
      console.log(JSON.stringify({ ...event, ordinal: ordinal++ }));
    } else if (event.kind === "done") {
      console.log(
        JSON.stringify({
          ...event,
          summary: { ...event.summary, peak_wasm_memory: peak },
        }),
      );
      break;
    } else throw new Error("unexpected object-reader event");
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
  operation?.free();
}
