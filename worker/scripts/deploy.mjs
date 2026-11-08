import { spawn } from "node:child_process";
import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { configurations, profiles } from "./config.mjs";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const { values } = parseArgs({
  options: {
    profile: { type: "string" },
    "secrets-file": { type: "string" },
    environment: { type: "string" },
    "mirror-test-url": { type: "string" },
    bootstrap: { type: "boolean" },
    plan: { type: "boolean" },
  },
});

// Messages name keys and buckets only; secret values never reach output.
async function readSecrets(path, keys, bucket) {
  if (!isAbsolute(path))
    throw new Error("--secrets-file must be an absolute path");
  const inside = relative(repository, path);
  if (!inside.startsWith("..") && !isAbsolute(inside))
    throw new Error("Keep the secrets file outside the repository");
  const stats = await lstat(path);
  if (!stats.isFile())
    throw new Error("The secrets file must be a regular file, not a link");
  if (stats.mode & 0o077)
    throw new Error("The secrets file must have mode 0600 (chmod 600)");
  if (process.getuid && stats.uid !== process.getuid())
    throw new Error("The secrets file must belong to the current user");
  let secrets;
  try {
    secrets = JSON.parse(await readFile(path, "utf8"));
  } catch {
    // JSON.parse errors quote the input, so they are replaced.
    throw new Error("The secrets file is not valid JSON");
  }
  if (!secrets || typeof secrets !== "object" || Array.isArray(secrets))
    throw new Error("The secrets file must contain a JSON object");
  const unknown = Object.keys(secrets).filter((key) => !keys.includes(key));
  if (unknown.length)
    throw new Error(`Unknown keys in the secrets file: ${unknown.join(", ")}`);
  if (secrets.S3_BUCKET !== undefined && secrets.S3_BUCKET !== bucket)
    throw new Error(
      `S3_BUCKET must be ${bucket} for profile ${values.profile}, or omitted`,
    );
  const resolved = { ...secrets, S3_BUCKET: bucket };
  const required = keys.filter(
    (key) => !["GITHUB_MIRROR_TOKEN", "MONITOR_TOKEN"].includes(key),
  );
  const missing = required.filter(
    (key) => typeof resolved[key] !== "string" || !resolved[key],
  );
  if (
    resolved.GITHUB_MIRROR_TOKEN !== undefined &&
    (typeof resolved.GITHUB_MIRROR_TOKEN !== "string" ||
      !/^[\x21-\x7e]{1,512}$/.test(resolved.GITHUB_MIRROR_TOKEN))
  )
    throw new Error(
      "GITHUB_MIRROR_TOKEN must be a nonempty printable ASCII string",
    );
  if (missing.length) throw new Error(`Missing secrets: ${missing.join(", ")}`);
  if (
    keys.includes("ADMIN_TOKEN") &&
    new TextEncoder().encode(resolved.ADMIN_TOKEN).length < 32
  )
    throw new Error("ADMIN_TOKEN must be at least 32 bytes");
  if (
    resolved.MONITOR_TOKEN !== undefined &&
    (typeof resolved.MONITOR_TOKEN !== "string" ||
      new TextEncoder().encode(resolved.MONITOR_TOKEN).length < 32)
  )
    throw new Error("MONITOR_TOKEN must be at least 32 bytes");
  if (
    resolved.MONITOR_TOKEN !== undefined &&
    resolved.MONITOR_TOKEN === resolved.ADMIN_TOKEN
  )
    throw new Error("MONITOR_TOKEN must differ from ADMIN_TOKEN");
  let endpoint;
  try {
    endpoint = new URL(resolved.S3_ENDPOINT);
  } catch {}
  if (endpoint?.protocol !== "https:")
    throw new Error("S3_ENDPOINT must be an https URL");
  return resolved;
}

function wrangler(args) {
  return new Promise((done, reject) => {
    const child = spawn(
      process.execPath,
      [
        fileURLToPath(
          new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url),
        ),
        ...args,
      ],
      { stdio: "inherit" },
    );
    child.on("error", reject);
    child.on("exit", done);
  });
}

async function deploy() {
  if (!Object.hasOwn(profiles, values.profile ?? ""))
    throw new Error(`Use --profile ${Object.keys(profiles).join(" or ")}`);
  const profile = profiles[values.profile];
  const environment = values.environment ?? "production";
  if (!profile.environments.includes(environment))
    throw new Error(
      `Profile ${values.profile} allows --environment ${profile.environments.join(" or ")} only`,
    );
  if (profile.requireSecrets && !values["secrets-file"])
    throw new Error(
      `Profile ${values.profile} requires --secrets-file, so every deploy sets all secrets and the bucket`,
    );
  const mirrorTestUrl = values["mirror-test-url"];
  if (mirrorTestUrl) {
    if (values.profile !== "dev" || environment !== "dev")
      throw new Error(
        "--mirror-test-url requires --profile dev --environment dev",
      );
    let url;
    try {
      url = new URL(mirrorTestUrl);
    } catch {}
    if (
      url?.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !url.pathname.endsWith(".git")
    )
      throw new Error(
        "--mirror-test-url must be a credential-free HTTPS .git URL",
      );
  }
  const config = await configurations({
    mainName: profile.mainName,
    compactionName: profile.compactionName,
    environment,
    ...(mirrorTestUrl
      ? {
          vars: {
            ENVIRONMENT: environment,
            GITHUB_MIRROR_TEST_URL: mirrorTestUrl,
          },
        }
      : {}),
  });
  const main = JSON.parse(await readFile(config.main, "utf8"));
  const compaction = JSON.parse(await readFile(config.compaction, "utf8"));
  const binding = main.services.find((s) => s.binding === "COMPACTION_WORKER");
  const external = compaction.durable_objects.bindings.find(
    (b) => b.name === "REPOSITORIES",
  );
  if (
    binding?.service !== profile.compactionName ||
    external?.script_name !== profile.mainName ||
    compaction.durable_objects.bindings.some(
      (b) =>
        b.script_name !== profile.mainName ||
        !main.durable_objects.bindings.some(
          (local) => local.name === b.name && local.class_name === b.class_name,
        ),
    ) ||
    main.durable_objects.bindings.some(
      (b) =>
        !main.migrations.some((m) =>
          m.new_sqlite_classes?.includes(b.class_name),
        ),
    ) ||
    main.vars.ENVIRONMENT !== environment ||
    compaction.vars.ENVIRONMENT !== environment
  )
    throw new Error("Generated configuration does not match the profile");

  const keys = [
    ...new Set([...config.secrets.main, ...config.secrets.compaction]),
  ];
  const secrets = values["secrets-file"]
    ? await readSecrets(values["secrets-file"], keys, profile.bucket)
    : undefined;
  const steps = [
    ...(values.bootstrap ? ["bootstrap"] : []),
    "compaction",
    "main",
  ];
  if (values.plan) {
    console.log(
      JSON.stringify(
        {
          profile: values.profile,
          environment,
          workers: config.names,
          bindings: {
            [`${config.names.main} COMPACTION_WORKER`]: `${binding.service} (${binding.entrypoint})`,
            ...Object.fromEntries(
              main.durable_objects.bindings.map((b) => [
                `${config.names.main} ${b.name}`,
                b.class_name,
              ]),
            ),
            ...Object.fromEntries(
              compaction.durable_objects.bindings.map((b) => [
                `${config.names.compaction} ${b.name}`,
                `${b.class_name} in ${b.script_name}`,
              ]),
            ),
          },
          migrations: main.migrations,
          observability: {
            [config.names.main]: main.observability,
            [config.names.compaction]: compaction.observability,
          },
          bucket: profile.bucket,
          secrets: secrets
            ? {
                [config.names.main]: config.secrets.main,
                [config.names.compaction]: config.secrets.compaction,
              }
            : "unchanged",
          steps,
        },
        null,
        2,
      ),
    );
    return;
  }

  const directory = secrets
    ? await mkdtemp(join(tmpdir(), "litegit-deploy-"))
    : undefined;
  const files = {};
  try {
    if (secrets)
      for (const role of ["main", "compaction"]) {
        files[role] = join(directory, `${role}.json`);
        await writeFile(
          files[role],
          JSON.stringify(
            Object.fromEntries(
              config.secrets[role]
                .filter((key) => secrets[key] !== undefined)
                .map((key) => [key, secrets[key]]),
            ),
          ),
          { mode: 0o600 },
        );
      }
    for (const step of steps) {
      const role = step === "bootstrap" ? "main" : step;
      // A fresh main Worker must exist before the compactor can bind its DO.
      if (step === "bootstrap")
        await writeFile(
          config.main,
          JSON.stringify({
            ...main,
            services: main.services.filter(
              (s) => s.binding !== "COMPACTION_WORKER",
            ),
          }),
        );
      else if (step === "main")
        await writeFile(config.main, JSON.stringify(main));
      const code = await wrangler([
        "deploy",
        "--config",
        role === "main" ? config.main : config.compaction,
        ...(files[role] ? ["--secrets-file", files[role]] : []),
      ]);
      if (code !== 0) throw new Error(`Deployment failed: ${step}`);
    }
  } finally {
    await writeFile(config.main, `${JSON.stringify(main, null, 2)}\n`);
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}

try {
  await deploy();
} catch (error) {
  console.error(`deploy: ${error.message}`);
  process.exitCode = 1;
}
