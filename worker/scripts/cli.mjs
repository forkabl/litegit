import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { parseEnv } from "node:util";
import { configurations } from "./config.mjs";

const [command, ...args] = process.argv.slice(2);
let vars;
if (command === "dev") {
  let file = "";
  try {
    file = await readFile(new URL("../.dev.vars", import.meta.url), "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  vars = { ENVIRONMENT: "dev", ...process.env, ...parseEnv(file) };
}
const paths = await configurations({ vars });
const configArgs = ["-c", paths.main, "-c", paths.compaction];
const operations =
  command === "types"
    ? [
        ["types", ...configArgs, "--env-interface", "Env", ...args],
        [
          "types",
          "-c",
          paths.compaction,
          "-c",
          paths.main,
          "--env-interface",
          "CompactionEnv",
          "--include-runtime=false",
          "worker-compaction-configuration.d.ts",
        ],
      ]
    : [[command, ...configArgs, ...args]];
for (const operation of operations) {
  const code = await new Promise((done, reject) => {
    const child = spawn(
      process.execPath,
      ["node_modules/wrangler/bin/wrangler.js", ...operation],
      { stdio: "inherit" },
    );
    child.on("error", reject);
    child.on("exit", done);
  });
  if (code !== 0) process.exit(code ?? 1);
}
