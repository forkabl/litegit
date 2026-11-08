import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "jsonc-parser";

const root = fileURLToPath(new URL("../", import.meta.url));

// Deployment profiles pin both Worker names, which also name the private service
// binding and the compactor's external DO script, and the bucket that every
// uploaded secrets file must use. Production never exposes dev-only hooks.
export const profiles = {
  dev: {
    mainName: "litegit-dev",
    compactionName: "litegit-dev-compaction",
    bucket: "litegit-dev",
    environments: ["production", "dev"],
    requireSecrets: false,
  },
  prod: {
    mainName: "litegit",
    compactionName: "litegit-compaction",
    bucket: "litegit-prod",
    environments: ["production"],
    requireSecrets: true,
  },
};

export async function configurations({
  directory = resolve(root, ".wrangler/config"),
  mainName,
  compactionName,
  environment,
  vars,
} = {}) {
  async function read(name) {
    const errors = [];
    const config = parse(await readFile(resolve(root, name), "utf8"), errors, {
      allowTrailingComma: true,
    });
    if (errors.length) throw new Error(`Invalid Worker configuration: ${name}`);
    return config;
  }
  const main = await read("wrangler.jsonc");
  const compaction = await read("wrangler.compaction.jsonc");
  // Wrangler ignores undeclared .dev.vars secrets when `secrets.required`
  // exists. Declare the optional PAT only when this local run supplied it.
  if (vars?.MONITOR_TOKEN) main.secrets.required.push("MONITOR_TOKEN");
  if (vars?.GITHUB_MIRROR_TOKEN)
    compaction.secrets.required.push("GITHUB_MIRROR_TOKEN");
  main.name = mainName ?? main.name;
  compaction.name = compactionName ?? compaction.name;
  if (main.name === compaction.name)
    throw new Error("Workers must have distinct names");
  main.services = [
    ...(main.services ?? []).filter((s) => s.binding !== "COMPACTION_WORKER"),
    {
      binding: "COMPACTION_WORKER",
      service: compaction.name,
      entrypoint: "CompactionWorker",
    },
  ];
  compaction.durable_objects.bindings = [
    { name: "REPOSITORIES", class_name: "Repository", script_name: main.name },
    {
      name: "REPOSITORY_DURABILITY",
      class_name: "RepositoryDurability",
      script_name: main.name,
    },
  ];
  const paths = [];
  for (const [role, config] of [
    ["main", main],
    ["compaction", compaction],
  ]) {
    config.main = resolve(root, config.main);
    config.$schema = resolve(root, "node_modules/wrangler/config-schema.json");
    const pinned = vars?.ENVIRONMENT ?? environment;
    if (pinned) config.vars = { ...config.vars, ENVIRONMENT: pinned };
    if (config.vars?.ENVIRONMENT === "production")
      config.observability = {
        ...config.observability,
        enabled: true,
        traces: {
          ...config.observability?.traces,
          enabled: true,
          head_sampling_rate:
            config.observability?.traces?.head_sampling_rate ?? 0.01,
        },
      };
    if (vars?.GITHUB_MIRROR_TEST_URL && pinned === "dev")
      config.vars = {
        ...config.vars,
        GITHUB_MIRROR_TEST_URL: vars.GITHUB_MIRROR_TEST_URL,
      };
    const path = resolve(directory, role, "wrangler.json");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${JSON.stringify(config, null, 2)}\n`);
    if (vars) {
      const secrets = [
        ...new Set([
          ...(config.secrets?.required ?? []),
          ...(role === "compaction" ? ["GITHUB_MIRROR_TOKEN"] : []),
        ]),
      ]
        .filter((key) => vars[key] !== undefined)
        .map((key) => `${key}=${JSON.stringify(vars[key])}`)
        .join("\n");
      await writeFile(resolve(dirname(path), ".dev.vars"), secrets, {
        mode: 0o600,
      });
    }
    paths.push(path);
  }
  return {
    main: paths[0],
    compaction: paths[1],
    names: { main: main.name, compaction: compaction.name },
    secrets: {
      main: [...new Set([...(main.secrets?.required ?? []), "MONITOR_TOKEN"])],
      compaction: [
        ...new Set([
          ...(compaction.secrets?.required ?? []),
          "GITHUB_MIRROR_TOKEN",
        ]),
      ],
    },
  };
}
