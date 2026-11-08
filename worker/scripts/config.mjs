import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "jsonc-parser";

const root = fileURLToPath(new URL("../", import.meta.url));
export async function configurations({
  directory = resolve(root, ".wrangler/config"),
  mainName,
  compactionName,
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
    if (vars?.ENVIRONMENT)
      config.vars = { ...config.vars, ENVIRONMENT: vars.ENVIRONMENT };
    const path = resolve(directory, role, "wrangler.json");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${JSON.stringify(config, null, 2)}\n`);
    if (vars) {
      const secrets = (config.secrets?.required ?? [])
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
  };
}
