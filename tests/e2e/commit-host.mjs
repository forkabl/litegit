// Wasm E2E host: commit-host.mjs REQUEST_JSON REPO PACK_OUT [LIMITS_JSON]
// Mirrors core/src/bin/build-commit.rs through the wasm-bindgen CommitBuilder.
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { CommitBuilder, initSync } from "../../core/pkg/litegit_core.js";

const [requestPath, repo, packOut, limits] = process.argv.slice(2);
initSync({
  module: new WebAssembly.Module(
    await readFile(
      new URL("../../core/pkg/litegit_core_bg.wasm", import.meta.url),
    ),
  ),
});
const request = JSON.parse(await readFile(requestPath, "utf8"));
let builder;
let result;
try {
  builder = new CommitBuilder(JSON.stringify(request.metadata), limits);
  for (const change of request.changes) {
    if (change.op === "put")
      builder.put(
        change.path,
        Buffer.from(change.content_base64 ?? "", "base64"),
        change.executable ?? false,
      );
    else builder.delete(change.path);
  }
  for (;;) {
    const oid = builder.next_request();
    if (oid === undefined) break;
    const bytes = execFileSync("git", ["-C", repo, "cat-file", "tree", oid]);
    if (process.env.COMMIT_HOST_CORRUPT) bytes[bytes.length - 1] ^= 1;
    builder.provide_tree(bytes);
  }
  result = builder.finish();
  await writeFile(packOut, result.pack());
  console.log(result.summary());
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
  builder?.free();
}
