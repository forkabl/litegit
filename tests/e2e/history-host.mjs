import { open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  initSync,
  inspect_history_cursor,
  ReadSession,
} from "../../core/pkg/litegit_core.js";

const [dir, query, limits = "{}", cursorIn = "-", cursorOut = "-", fault = ""] =
  process.argv.slice(2);
const wasm = initSync({
  module: await readFile("core/pkg/litegit_core_bg.wasm"),
});
let peak = wasm.memory.buffer.byteLength;
const sample = () => {
  peak = Math.max(peak, wasm.memory.buffer.byteLength);
  if (peak > 96 * 2 ** 20)
    throw new Error("Wasm linear memory exceeded 96 MiB");
};
let session;
try {
  const table = JSON.parse(await readFile(join(dir, "objects.json"), "utf8"));
  const cursor =
    cursorIn === "-" ? undefined : new Uint8Array(await readFile(cursorIn));
  if (cursor) JSON.parse(inspect_history_cursor(cursor));
  session = new ReadSession(query, limits, cursor);
  sample();
  for (;;) {
    const event = JSON.parse(session.next_event());
    sample();
    if (event.kind === "lookup")
      session.provide_lookup(
        JSON.stringify(
          event.oids.map((oid) =>
            fault === "missing" ? null : (table[oid] ?? null),
          ),
        ),
      );
    else if (event.kind === "ranges") {
      const parts = [];
      for (const r of event.ranges) {
        const bytes = Buffer.alloc(r.length);
        const f = await open(join(dir, `${r.pack_id}.pack`), "r");
        try {
          const { bytesRead } = await f.read(bytes, 0, r.length, r.offset);
          if (bytesRead !== r.length) throw new Error("Short host read");
        } finally {
          await f.close();
        }
        parts.push(bytes);
      }
      let bytes = Buffer.concat(parts);
      if (fault === "short") bytes = bytes.subarray(0, bytes.length - 1);
      session.provide_ranges(bytes);
    } else if (event.kind === "done") {
      const cursor = session.take_cursor();
      sample();
      if (cursorOut !== "-") await writeFile(cursorOut, cursor);
      console.log(JSON.stringify({ ...event, wasm_linear_memory: peak }));
      break;
    } else throw new Error("Unknown read event");
    sample();
  }
} catch (e) {
  sample();
  console.error(
    typeof e === "string"
      ? e
      : JSON.stringify({ code: "Host", message: e.message }),
  );
  process.exitCode = 1;
} finally {
  session?.free();
}
