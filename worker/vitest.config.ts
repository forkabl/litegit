import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

Object.assign(
  process.env,
  parseEnv(
    readFileSync(new URL("./.dev.vars.example", import.meta.url), "utf8"),
  ),
);

export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.jsonc" } })],
});
