import { spawn } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { configurations } from "./config.mjs";

const { values } = parseArgs({
  options: {
    "secrets-file": { type: "string" },
    bootstrap: { type: "boolean" },
    plan: { type: "boolean" },
    "main-name": { type: "string" },
    "compaction-name": { type: "string" },
    environment: { type: "string" },
  },
});
const config = await configurations({
  mainName: values["main-name"],
  compactionName: values["compaction-name"],
  // Development deployments can enable dev-only hooks with --environment dev.
  vars: values.environment ? { ENVIRONMENT: values.environment } : undefined,
});
const main = JSON.parse(await readFile(config.main, "utf8"));
const compaction = JSON.parse(await readFile(config.compaction, "utf8"));
const filtered = resolve(dirname(config.compaction), "secrets.json");
const mainSecrets = resolve(dirname(config.main), "secrets.json");
const source = values["secrets-file"]
  ? resolve(values["secrets-file"])
  : undefined;
try {
  if (source) {
    const secrets = JSON.parse(await readFile(source, "utf8"));
    const storage = {};
    for (const key of compaction.secrets.required) {
      if (typeof secrets[key] !== "string" || !secrets[key])
        throw new Error(`Missing compaction secret: ${key}`);
      storage[key] = secrets[key];
    }
    if (
      typeof secrets.GITHUB_MIRROR_TOKEN === "string" &&
      secrets.GITHUB_MIRROR_TOKEN
    )
      storage.GITHUB_MIRROR_TOKEN = secrets.GITHUB_MIRROR_TOKEN;
    await writeFile(filtered, JSON.stringify(storage), { mode: 0o600 });
    const publicSecrets = Object.fromEntries(
      Object.entries(secrets).filter(([key]) => key !== "GITHUB_MIRROR_TOKEN"),
    );
    await writeFile(mainSecrets, JSON.stringify(publicSecrets), {
      mode: 0o600,
    });
  }
  const steps = [
    ...(values.bootstrap
      ? [
          {
            role: "bootstrap",
            path: config.main,
            secrets: source ? mainSecrets : undefined,
          },
        ]
      : []),
    {
      role: "compaction",
      path: config.compaction,
      secrets: source ? filtered : undefined,
    },
    {
      role: "main",
      path: config.main,
      secrets: source ? mainSecrets : undefined,
    },
  ];
  if (values.plan)
    console.log(
      JSON.stringify({
        names: config.names,
        steps: steps.map(({ role, path }) => ({ role, path })),
      }),
    );
  else
    for (const step of steps) {
      if (step.role === "bootstrap")
        await writeFile(
          config.main,
          JSON.stringify({
            ...main,
            services: main.services.filter(
              (s) => s.binding !== "COMPACTION_WORKER",
            ),
          }),
        );
      else if (step.role === "main")
        await writeFile(config.main, JSON.stringify(main));
      const args = [
        "deploy",
        "--config",
        step.path,
        ...(step.secrets ? ["--secrets-file", step.secrets] : []),
      ];
      const code = await new Promise((done, reject) => {
        const child = spawn(
          process.execPath,
          [
            fileURLToPath(
              new URL(
                "../node_modules/wrangler/bin/wrangler.js",
                import.meta.url,
              ),
            ),
            ...args,
          ],
          { stdio: "inherit" },
        );
        child.on("error", reject);
        child.on("exit", done);
      });
      if (code !== 0) throw new Error(`Deployment failed: ${step.role}`);
    }
} finally {
  await writeFile(config.main, `${JSON.stringify(main, null, 2)}\n`);
  await rm(filtered, { force: true });
  await rm(mainSecrets, { force: true });
}
