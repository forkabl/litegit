import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import {
  createServer as createHttpServer,
  request as httpRequest,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { configurations } from "../../worker/scripts/config.mjs";
import { apiChecks } from "./api.mjs";
import { cliChecks } from "./cli.mjs";
import { deploymentChecks } from "./deploy.mjs";
import { dogfoodChecks } from "./dogfood.mjs";
import { durabilityChecks } from "./durability.mjs";
import { gitChecks } from "./git.mjs";
import { healthChecks } from "./health.mjs";
import { mirrorChecks } from "./mirror.mjs";
import { mirrorTarget } from "./mirror-target.mjs";
import { readApiChecks } from "./read-api.mjs";
import { readMemoryChecks } from "./read-memory.mjs";
import { securityChecks } from "./security.mjs";
import { stage3 } from "./stage3.mjs";
import { stage4Checks } from "./stage4.mjs";
import { packChecks, preparePacks } from "./worker-packs.mjs";

const { values } = parseArgs({
  options: {
    target: { type: "string" },
    only: { type: "string" },
    journey: { type: "boolean", default: false },
    smoke: { type: "boolean", default: false },
  },
});
assert.ok(
  !values.smoke ||
    (values.target === "local" && !values.journey && !values.only),
  "--smoke requires --target local without --journey or --only",
);
assert.ok(
  !values.journey || !values.only,
  "Journey runs all nine steps; omit --only",
);
assert.ok(
  ["local", "remote"].includes(values.target),
  "Use --target local or --target remote",
);
const root = fileURLToPath(new URL("../../", import.meta.url));
process.chdir(root);
const runId = randomUUID();
const prefix = `e2e/${runId}/`;
const key = `${prefix}random.bin`;
const project = `litegit-e2e-${runId}`;
const checks = [];
const config = {};
const extraSecrets = new Set();
const transcript = values.journey
  ? {
      version: 1,
      run_id: runId,
      target: values.target,
      started_at: new Date().toISOString(),
      steps: [],
    }
  : undefined;
const transcriptPath = resolve(`worker/.wrangler/journeys/${runId}.json`);
async function saveTranscript() {
  if (!transcript) return;
  await mkdir(resolve("worker/.wrangler/journeys"), { recursive: true });
  const json = JSON.stringify(
    transcript,
    (_key, value) => (typeof value === "string" ? redact(value) : value),
    2,
  );
  await writeFile(`${transcriptPath}.tmp`, `${json}\n`, { mode: 0o600 });
  await rename(`${transcriptPath}.tmp`, transcriptPath);
}
let scratch;
let worker;
let stoppingWorker = Promise.resolve();
const workerStdout = [];
const workerStderr = [];
let cleaningUp = false;
const interrupt = new AbortController();
let composeStarted = false;
let baseUrl;
let slowServer;
let mirrorFixture;
let failed = false;

function redact(message) {
  let result = String(message);
  for (const name of [
    "ADMIN_TOKEN",
    "S3_ACCESS_KEY_ID",
    "S3_SECRET_ACCESS_KEY",
    "GITHUB_MIRROR_TOKEN",
  ]) {
    if (config[name]) result = result.replaceAll(config[name], "[redacted]");
  }
  for (const secret of extraSecrets)
    result = result.replaceAll(secret, "[redacted]");
  return result;
}

async function command(program, args, { input, env = process.env } = {}) {
  return new Promise((resolveCommand, reject) => {
    const child = spawn(program, args, {
      env,
      stdio: ["pipe", "pipe", "pipe"],
      signal: cleaningUp ? undefined : interrupt.signal,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => {
      stdout += data;
    });
    child.stderr.on("data", (data) => {
      stderr += data;
    });
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolveCommand(stdout.trim())
        : reject(new Error(`${program} exited ${code}: ${redact(stderr)}`)),
    );
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

function compose(args) {
  return command(
    "docker-compose",
    ["-f", "compose.yaml", "-p", project, ...args],
    {
      env: { ...process.env, ...config, S3_PORT: "0" },
    },
  );
}

async function waitFor(label, probe) {
  const deadline = Date.now() + 60_000;
  let lastError;
  while (Date.now() < deadline) {
    if (interrupted) throw new Error("Interrupted");
    try {
      if (await probe()) return;
    } catch (error) {
      lastError = error;
    }
    if (worker && worker.exitCode !== null)
      throw new Error("Wrangler stopped during startup");
    await delay(250);
  }
  const detail =
    lastError === undefined
      ? "Last probe returned false."
      : `Last probe error: ${redact(lastError instanceof Error ? lastError.message : lastError)}`;
  throw new Error(`${label} did not become ready within 60 seconds. ${detail}`);
}

async function availablePort() {
  const server = createServer();
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const port = server.address().port;
  await new Promise((resolveClose) => server.close(resolveClose));
  return port;
}

function curlString(value) {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

async function directS3(
  method,
  objectKey,
  output,
  query = {},
  timeoutSeconds = 30,
  bodyFile,
) {
  const url = new URL(config.S3_ENDPOINT);
  url.pathname = `${url.pathname.replace(/\/$/, "")}/${encodeURIComponent(config.S3_BUCKET)}/${objectKey.split("/").map(encodeURIComponent).join("/")}`;
  url.search = new URLSearchParams(query).toString();
  // Curl signs independently of the Worker. Credentials go through stdin.
  const options = [
    `url = ${curlString(url.href)}`,
    `aws-sigv4 = ${curlString(`aws:amz:${config.S3_REGION}:s3`)}`,
    `user = ${curlString(`${config.S3_ACCESS_KEY_ID}:${config.S3_SECRET_ACCESS_KEY}`)}`,
  ].join("\n");
  return command(
    "curl",
    [
      "--config",
      "-",
      "--silent",
      "--show-error",
      "--fail",
      "--max-time",
      String(timeoutSeconds),
      "--request",
      method,
      "--output",
      output,
      ...(bodyFile ? ["--upload-file", bodyFile] : []),
    ],
    { input: options },
  );
}

async function request(path, init = {}, token = config.ADMIN_TOKEN) {
  const headers = new Headers(init.headers);
  if (token !== null) headers.set("Authorization", `Bearer ${token}`);
  return fetch(new URL(path, baseUrl), {
    ...init,
    headers,
    signal: AbortSignal.any([
      interrupt.signal,
      AbortSignal.timeout(path.startsWith("/_diag/packs/") ? 600_000 : 60_000),
    ]),
    redirect: "error",
  });
}

async function rawRequest(path, method = "PUT", token = config.ADMIN_TOKEN) {
  const base = new URL(baseUrl);
  return new Promise((resolveResponse, reject) => {
    const req = (base.protocol === "https:" ? httpsRequest : httpRequest)(
      base,
      {
        path,
        method,
        signal: AbortSignal.any([
          interrupt.signal,
          AbortSignal.timeout(30_000),
        ]),
        headers: token === null ? {} : { Authorization: `Bearer ${token}` },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () =>
          resolveResponse(
            new Response(Buffer.concat(chunks), {
              status: res.statusCode,
              headers: res.headers,
            }),
          ),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function xmlValues(xml, tag) {
  return Array.from(
    xml.matchAll(new RegExp(`<${tag}>([^<]*)</${tag}>`, "g")),
    (match) =>
      match[1]
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&"),
  );
}

async function s3Xml(query, filename = "listing.xml") {
  await directS3("GET", "", `${scratch}/${filename}`, query);
  return readFile(`${scratch}/${filename}`, "utf8");
}

async function cleanupPrefix() {
  let query = { uploads: "", prefix };
  while (true) {
    const xml = await s3Xml(query);
    for (const [upload] of xml.matchAll(/<Upload>([\s\S]*?)<\/Upload>/g)) {
      const objectKey = xmlValues(upload, "Key")[0];
      const uploadId = xmlValues(upload, "UploadId")[0];
      assert.ok(
        objectKey?.startsWith(prefix) && uploadId,
        "Invalid multipart listing",
      );
      await directS3("DELETE", objectKey, `${scratch}/abort.txt`, { uploadId });
    }
    if (xmlValues(xml, "IsTruncated")[0] !== "true") break;
    const keyMarker = xmlValues(xml, "NextKeyMarker")[0];
    const idMarker = xmlValues(xml, "NextUploadIdMarker")[0];
    assert.ok(keyMarker && idMarker, "Missing multipart continuation markers");
    query = {
      uploads: "",
      prefix,
      "key-marker": keyMarker,
      "upload-id-marker": idMarker,
    };
  }
  query = { "list-type": "2", prefix };
  while (true) {
    const xml = await s3Xml(query);
    for (const objectKey of xmlValues(xml, "Key")) {
      assert.ok(objectKey.startsWith(prefix), "Object outside run prefix");
      await directS3("DELETE", objectKey, `${scratch}/delete.txt`);
    }
    if (xmlValues(xml, "IsTruncated")[0] !== "true") break;
    const token = xmlValues(xml, "NextContinuationToken")[0];
    assert.ok(token, "Missing object continuation token");
    query = { "list-type": "2", prefix, "continuation-token": token };
  }
  assert.equal(
    xmlValues(await s3Xml({ "list-type": "2", prefix }), "Key").length,
    0,
  );
  assert.equal(
    xmlValues(await s3Xml({ uploads: "", prefix }), "UploadId").length,
    0,
  );
}

// Thrown by `skip(reason)`; the check is reported as SKIP, never PASS.
class SkipCheck extends Error {}
const skip = (reason) => {
  throw new SkipCheck(reason);
};

async function check(name, run) {
  // --only <prefix> selects checks by name; cleanup always runs.
  if (values.only && !cleaningUp && !name.startsWith(values.only)) return;
  if (interrupted && !cleaningUp) throw new Error("Interrupted");
  const start = performance.now();
  const ms = () => (performance.now() - start).toFixed(1);
  try {
    await run({ skip });
    const row = { check: name, result: "PASS", ms: ms() };
    checks.push(row);
    return row;
  } catch (error) {
    if (error instanceof SkipCheck) {
      checks.push({
        check: name,
        result: "SKIP",
        ms: ms(),
        reason: error.message,
      });
      return checks.at(-1);
    }
    checks.push({
      check: name,
      result: "FAIL",
      ms: ms(),
      reason: redact(error.message),
    });
    throw error;
  }
}

async function stopWorker() {
  const child = worker;
  if (!child) return stoppingWorker;
  worker = undefined;
  stoppingWorker = (async () => {
    const stopped = new Promise((resolveExit) => {
      if (child.exitCode !== null || child.signalCode !== null) resolveExit();
      else child.once("exit", resolveExit);
    });
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      /* Already stopped. */
    }
    await Promise.race([stopped, delay(5000, undefined, { ref: false })]);
    if (child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        /* Already stopped. */
      }
      await stopped;
    }
  })();
  return stoppingWorker;
}

async function startWorker(overrides = {}) {
  const generated = await configurations({
    directory: `${scratch}/configs`,
    mainName: `e2e-${runId}`,
    compactionName: `e2e-${runId}-compact`,
    vars: { ...config, ...overrides },
  });
  assert.ok(
    !(
      await readFile(
        new URL(".dev.vars", `file://${generated.compaction}`),
        "utf8",
      )
    ).includes("ADMIN_TOKEN="),
    "Compaction Worker received the admin secret",
  );
  assert.ok(
    !(
      await readFile(new URL(".dev.vars", `file://${generated.main}`), "utf8")
    ).includes("GITHUB_MIRROR_TOKEN="),
    "Public Worker received the mirror secret",
  );
  const port = await availablePort();
  baseUrl = `http://127.0.0.1:${port}`;
  worker = spawn(
    process.execPath,
    [
      "worker/node_modules/wrangler/bin/wrangler.js",
      "dev",
      "--config",
      generated.main,
      "--config",
      generated.compaction,
      "--local",
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--inspector-port",
      "0",
      "--persist-to",
      `${scratch}/state`,
      "--log-level",
      "error",
    ],
    {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
    },
  );
  worker.stdout.on("data", (data) => {
    workerStdout.push(data);
  });
  worker.stderr.on("data", (data) => {
    workerStderr.push(data);
  });
  await waitFor("Worker", async () => {
    const response = await request("/", {}, null);
    await response.body?.cancel();
    return response.status === 401;
  });
}

let interrupted = false;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (interrupted) return;
    interrupted = true;
    if (!cleaningUp) {
      interrupt.abort(new Error("Interrupted"));
      void stopWorker();
    }
  });
}

try {
  await mkdir("worker/.wrangler", { recursive: true });
  scratch = await mkdtemp(resolve("worker/.wrangler/e2e-"));
  // Building the pack corpus is slow; skip it when --only excludes those checks.
  const corpus =
    !values.journey &&
    !values.smoke &&
    (!values.only ||
      "Stage4: 92.7 MiB corpus compaction measurement".startsWith(
        values.only,
      ) ||
      "Packs:".startsWith(values.only) ||
      values.only.startsWith("Packs:"))
      ? await preparePacks(command)
      : [];
  if (values.target === "local") {
    Object.assign(config, {
      ADMIN_TOKEN: randomBytes(32).toString("hex"),
      MONITOR_TOKEN: randomBytes(32).toString("hex"),
      S3_REGION: "us-east-1",
      S3_BUCKET: "litegit-dev",
      S3_ACCESS_KEY_ID: `litegit-${randomBytes(8).toString("hex")}`,
      S3_SECRET_ACCESS_KEY: randomBytes(32).toString("hex"),
      // Enables the development-only fault and object-table hooks locally.
      ENVIRONMENT: values.smoke ? "production" : "dev",
    });
    console.log("Starting local S3 and Wrangler...");
    composeStarted = true;
    await compose(["up", "-d"]);
    config.S3_ENDPOINT = `http://${await compose(["port", "s3", "8333"])}`;
    await waitFor("S3 bucket", async () => {
      await directS3("GET", "", `${scratch}/bucket.xml`);
      return true;
    });
    if (
      !values.journey &&
      !values.smoke &&
      (!values.only ||
        ["Mirror:", "CLI:"].some(
          (group) =>
            values.only.startsWith(group) || group.startsWith(values.only),
        ))
    ) {
      config.GITHUB_MIRROR_TOKEN = randomBytes(32).toString("hex");
      mirrorFixture = await mirrorTarget({
        scratch,
        token: config.GITHUB_MIRROR_TOKEN,
        signal: interrupt.signal,
      });
      config.GITHUB_MIRROR_TEST_URL = mirrorFixture.url;
    }
    await startWorker();
  } else {
    for (const name of [
      "ADMIN_TOKEN",
      "S3_ENDPOINT",
      "S3_REGION",
      "S3_BUCKET",
      "S3_ACCESS_KEY_ID",
      "S3_SECRET_ACCESS_KEY",
    ]) {
      assert.ok(process.env[name], `Missing ${name}`);
      config[name] = process.env[name];
    }
    assert.ok(process.env.E2E_BASE_URL, "Missing E2E_BASE_URL");
    baseUrl = process.env.E2E_BASE_URL;
    if (process.env.MONITOR_TOKEN)
      config.MONITOR_TOKEN = process.env.MONITOR_TOKEN;
    if (process.env.E2E_MIRROR_TOKEN)
      extraSecrets.add(process.env.E2E_MIRROR_TOKEN);
  }

  if (values.smoke) {
    console.log(
      await command(
        "mise",
        ["run", "e2e:smoke", "--", "--target", baseUrl, "--create", "--clone"],
        { env: { ...process.env, ADMIN_TOKEN: config.ADMIN_TOKEN } },
      ),
    );
    await check(
      "Smoke: production snapshot and GC execute without dev hooks",
      async () => {
        const id = `e2e-${runId}-prod`;
        assert.equal(
          (
            await request("/api/v1/repos", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ id }),
            })
          ).status,
          201,
        );
        for (const kind of ["snapshot", "gc"]) {
          const response = await request(`/api/v1/repos/${id}/admin/${kind}`, {
            method: "POST",
          });
          assert.equal(response.status, 202);
          const { job } = await response.json();
          await waitFor(`Production ${kind}`, async () => {
            const status = await (
              await request(`/api/v1/repos/${id}/admin/${kind}?job=${job.id}`)
            ).json();
            if (status.job.error) throw new Error(status.job.error);
            return status.job.state === "complete";
          });
        }
      },
    );
  } else if (values.journey) {
    transcript.base_url = new URL(baseUrl).origin;
    await saveTranscript();
    const { journeyChecks } = await import("./journey.mjs");
    await journeyChecks({
      baseUrl,
      runId,
      scratch,
      target: values.target,
      check,
      checks,
      request,
      redact,
      signal: interrupt.signal,
      s3Xml,
      xmlValues,
      waitFor,
      transcript,
      saveTranscript,
      addSecret: (secret) => {
        if (secret) extraSecrets.add(secret);
      },
    });
  } else {
    await deploymentChecks(check);
    const bytes = randomBytes(12 * 1024 * 1024);
    const file = `${scratch}/random.bin`;
    await writeFile(file, bytes);
    const sha256 = (input) => createHash("sha256").update(input).digest("hex");
    const expected = sha256(bytes);
    const objectPath = `/_diag/objects/${key}`;

    await healthChecks({
      request,
      baseUrl: () => baseUrl,
      monitorToken: config.MONITOR_TOKEN,
      adminToken: config.ADMIN_TOKEN,
      runId,
      check,
      target: values.target,
      signal: interrupt.signal,
      restartWorker: async (overrides = {}) => {
        await stopWorker();
        await startWorker(overrides);
      },
      secrets: Object.values(config),
    });
    await check("Auth: missing and wrong tokens", async () => {
      for (const [path, method] of [
        ["/_diag/sha1", "POST"],
        [`/_diag/packs/${prefix}unauthorized`, "POST"],
        [objectPath, "PUT"],
        [objectPath, "GET"],
        [objectPath, "HEAD"],
        [objectPath, "DELETE"],
        [`/_diag/repos/e2e-${runId}-a/kv/item`, "PUT"],
        [`/_diag/repos/e2e-${runId}-a/kv/item`, "GET"],
        ["/missing", "GET"],
        ["/_diag/objects/outside", "GET"],
      ]) {
        for (const token of [null, "wrong-token"]) {
          const response = await request(path, { method }, token);
          assert.equal(response.status, 401, `${method} ${path}`);
          assert.match(
            response.headers.get("content-type"),
            /application\/json/,
          );
          if (method !== "HEAD")
            assert.equal((await response.json()).error, "unauthorized");
        }
      }
    });
    await check(
      "S3 I/O: shared budget, retries, cancellation and close",
      async ({ skip }) => {
        const response = await request(`/_diag/io/${prefix}`, {
          method: "POST",
        });
        if (response.status === 404) {
          skip("requires dev hooks");
          return;
        }
        assert.equal(response.status, 200, await response.clone().text());
        const value = await response.json();
        assert.equal(value.peak, 4);
        assert.equal(value.active, 0);
        assert.equal(value.queued, 0);
        assert.ok(value.retries >= 2);
        assert.equal(value.postCalls, 1);
        assert.equal(value.closed, true);
      },
    );
    await check("Auth: admin token", async () => {
      const response = await request("/missing");
      assert.equal(response.status, 404);
      assert.equal((await response.json()).error, "not_found");
    });
    if (values.target === "local") {
      await check("Auth: weak configured token fails closed", async () => {
        await stopWorker();
        await startWorker({ ADMIN_TOKEN: "too-short" });
        try {
          const response = await request(
            "/_diag/sha1",
            { method: "POST" },
            "too-short",
          );
          assert.equal(response.status, 401);
          assert.equal((await response.json()).error, "unauthorized");
        } finally {
          await stopWorker();
          if (!interrupted) await startWorker();
        }
      });
    }
    await check("HTTP validation contracts", async () => {
      const cases = [
        [`/_diag/objects/e2e/${runId}/bad!key`, { method: "GET" }, 400],
        [objectPath, { method: "POST" }, 405],
        [`/_diag/repos/e2e-${runId}-a/kv/invalid`, { method: "DELETE" }, 405],
        ["/_diag/sha1", { method: "GET" }, 405],
        [`/_diag/packs/${prefix}wrong-method`, { method: "GET" }, 405],
        ["/_diag/packs/outside", { method: "POST" }, 400],
        [
          `/_diag/repos/e2e-${runId}-a/kv/invalid`,
          { method: "PUT", body: new Uint8Array([0xff]) },
          400,
        ],
      ];
      const failures = [];
      for (const [path, init, expectedStatus] of cases) {
        const response = await request(path, init);
        assert.match(response.headers.get("content-type"), /application\/json/);
        if (expectedStatus === 405) assert.ok(response.headers.has("allow"));
        await response.body?.cancel();
        if (response.status !== expectedStatus)
          failures.push(
            `${init.method} ${path}: expected ${expectedStatus}, got ${response.status}`,
          );
      }
      assert.deepEqual(failures, []);
      const missing = await request(`/_diag/repos/e2e-${runId}-a/kv/invalid`);
      assert.equal(missing.status, 404);
      await missing.body.cancel();
    });
    await check("Key and repo ID validation", async () => {
      for (const path of [
        "/_diag/objects/outside",
        "/_diag/objects/e2e/",
        "/_diag/objects/e2e/%2e%2e/outside",
        "/_diag/objects/e2e/a%2F..%2F..%2Foutside",
        "/_diag/objects/e2e//x",
        "/_diag/objects/e2e/%00x",
        "/_diag/objects/e2e/a%5Cb",
        "/_diag/objects/e2e/%7fx",
        "/_diag/objects/e2e/%25x",
        "/_diag/objects/e2e/%20x",
        "/_diag/objects/e2e/%C3%A9",
        `/_diag/objects/e2e/${"x".repeat(1021)}`,
        "/_diag/repos/a%2Fb/kv/item",
        "/_diag/repos/UPPERCASE/kv/item",
        `/_diag/repos/${"a".repeat(65)}/kv/item`,
      ]) {
        const response = await rawRequest(path);
        assert.equal(response.status, 400, path);
        await response.body.cancel();
      }
    });
    await check("S3: object and multipart listing permissions", async () => {
      await s3Xml({ "list-type": "2", prefix });
      await s3Xml({ uploads: "", prefix });
    });
    for (const [name, length, parts] of [
      ["empty", 0, 1],
      ["small", 1024, 1],
      ["exact-10mib", 10 * 1024 * 1024, 2],
    ]) {
      await check(`Storage: ${name} upload and readback`, async () => {
        const objectKey = `${prefix}${name}.bin`;
        const path = `/_diag/objects/${objectKey}`;
        const input = bytes.subarray(0, length);
        const response = await request(path, { method: "PUT", body: input });
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), {
          key: objectKey,
          bytes: length,
          parts,
        });
        const head = await request(path, { method: "HEAD" });
        assert.equal(head.status, 200);
        assert.equal(head.headers.get("content-length"), String(length));
        const fetched = await request(path);
        assert.equal(fetched.status, 200);
        assert.equal(
          sha256(Buffer.from(await fetched.arrayBuffer())),
          sha256(input),
        );
        // Leave these keys for the prefix-wide cleanup check.
      });
    }
    await check("Storage: stream 12 MiB, 3 parts", async () => {
      const response = await request(objectPath, {
        method: "PUT",
        body: createReadStream(file),
        duplex: "half",
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        key,
        bytes: bytes.length,
        parts: 3,
      });
    });
    await check("Storage: HEAD", async () => {
      const response = await request(objectPath, { method: "HEAD" });
      assert.equal(response.status, 200);
      assert.equal(
        Number(response.headers.get("content-length")),
        bytes.length,
      );
    });
    await check("Storage: full GET SHA-256", async () => {
      const response = await request(objectPath);
      assert.equal(response.status, 200);
      assert.equal(sha256(Buffer.from(await response.arrayBuffer())), expected);
    });
    await check("Storage: Range across part boundary", async () => {
      const start = 5 * 1024 * 1024 - 31;
      const end = start + 1023;
      const response = await request(objectPath, {
        headers: { Range: `bytes=${start}-${end}` },
      });
      assert.equal(response.status, 206);
      assert.equal(
        response.headers.get("content-range"),
        `bytes ${start}-${end}/${bytes.length}`,
      );
      assert.equal(
        sha256(Buffer.from(await response.arrayBuffer())),
        sha256(bytes.subarray(start, end + 1)),
      );
    });
    await check("Storage: direct S3 SHA-256 (curl SigV4)", async () => {
      await directS3("GET", key, `${scratch}/direct.bin`);
      assert.equal(sha256(await readFile(`${scratch}/direct.bin`)), expected);
    });
    await check("Storage: DELETE then GET 404", async () => {
      const deleted = await request(objectPath, { method: "DELETE" });
      assert.equal(deleted.status, 204);
      const response = await request(objectPath);
      assert.equal(response.status, 404);
      assert.equal((await response.json()).error, "not_found");
    });
    if (values.target === "local") {
      await check("Storage: disconnect aborts multipart", async () => {
        const abortKey = `e2e/${runId}/interrupted.bin`;
        const url = new URL(`/_diag/objects/${abortKey}`, baseUrl);
        const upload = (url.protocol === "https:" ? httpsRequest : httpRequest)(
          url,
          {
            method: "PUT",
            headers: { Authorization: `Bearer ${config.ADMIN_TOKEN}` },
          },
        );
        upload.on("error", () => {});
        upload.on("response", (response) => response.resume());
        upload.write(bytes.subarray(0, 6 * 1024 * 1024));
        try {
          await waitFor("First multipart part", async () => {
            await directS3("GET", "", `${scratch}/uploads.xml`, {
              uploads: "",
              prefix: abortKey,
            });
            const xml = await readFile(`${scratch}/uploads.xml`, "utf8");
            const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(xml)?.[1];
            if (!uploadId) return false;
            await directS3("GET", abortKey, `${scratch}/parts.xml`, {
              uploadId,
            });
            return /<PartNumber>1<\/PartNumber>/.test(
              await readFile(`${scratch}/parts.xml`, "utf8"),
            );
          });
        } finally {
          upload.destroy();
        }
        await waitFor("Multipart abort", async () => {
          await directS3("GET", "", `${scratch}/uploads.xml`, {
            uploads: "",
            prefix: abortKey,
          });
          return !/<Upload>/.test(
            await readFile(`${scratch}/uploads.xml`, "utf8"),
          );
        });
        const response = await request(`/_diag/objects/${abortKey}`);
        assert.equal(response.status, 404);
        await response.body.cancel();
      });
    } else {
      await check(
        "Storage: client disconnect leaves nothing (edge buffers body)",
        async () => {
          const abortKey = `${prefix}interrupted.bin`;
          const url = new URL(`/_diag/objects/${abortKey}`, baseUrl);
          const expectedReset = (error) =>
            ["ECONNRESET", "EPIPE"].includes(error.code);
          let uploadError;
          const upload = (
            url.protocol === "https:" ? httpsRequest : httpRequest
          )(url, {
            method: "PUT",
            headers: {
              Authorization: `Bearer ${config.ADMIN_TOKEN}`,
              "Transfer-Encoding": "chunked",
            },
            signal: AbortSignal.any([
              interrupt.signal,
              AbortSignal.timeout(15_000),
            ]),
          });
          upload.on("error", (error) => {
            if (!expectedReset(error)) uploadError = error;
          });
          upload.on("response", (response) => response.resume());
          try {
            await new Promise((resolveWrite, reject) => {
              const finished = (error) =>
                error && !expectedReset(error) ? reject(error) : resolveWrite();
              upload.once("error", finished);
              upload.write(bytes.subarray(0, 6 * 1024 * 1024), finished);
            });
            await delay(5000, undefined, { signal: interrupt.signal });
          } finally {
            upload.destroy();
          }
          if (uploadError) throw uploadError;
          // Absence must hold throughout the observation window, not just eventually.
          const until = performance.now() + 10_000;
          while (true) {
            const uploads = await s3Xml({ uploads: "", prefix: abortKey });
            assert.equal(
              xmlValues(uploads, "UploadId").length,
              0,
              "Disconnected upload created multipart state",
            );
            const objects = await s3Xml({ "list-type": "2", prefix: abortKey });
            assert.equal(
              xmlValues(objects, "Key").length,
              0,
              "Disconnected upload created an object",
            );
            const remaining = until - performance.now();
            if (remaining <= 0) break;
            await delay(Math.min(1000, remaining), undefined, {
              signal: interrupt.signal,
            });
          }
        },
      );
      await check("Edge: request body over 100 MB is rejected", async () => {
        const url = new URL(`/_diag/objects/${prefix}too-large.bin`, baseUrl);
        let upload;
        try {
          const status = await new Promise((resolveResponse, reject) => {
            const chunk = bytes.subarray(0, 1024 * 1024);
            let chunksWritten = 0;
            let responseReceived = false;
            upload = (url.protocol === "https:" ? httpsRequest : httpRequest)(
              url,
              {
                method: "PUT",
                headers: {
                  Authorization: `Bearer ${config.ADMIN_TOKEN}`,
                  "Transfer-Encoding": "chunked",
                },
                signal: AbortSignal.any([
                  interrupt.signal,
                  AbortSignal.timeout(120_000),
                ]),
              },
              (response) => {
                responseReceived = true;
                resolveResponse(response.statusCode);
                upload.off("drain", writeChunks);
                upload.destroy();
                response.destroy();
              },
            );
            upload.on("error", reject);
            function writeChunks() {
              while (
                !responseReceived &&
                !upload.destroyed &&
                chunksWritten < 101
              ) {
                chunksWritten++;
                if (!upload.write(chunk)) {
                  upload.once("drain", writeChunks);
                  return;
                }
              }
              if (!responseReceived && !upload.destroyed) upload.end();
            }
            writeChunks();
          });
          assert.equal(
            status,
            413,
            "Expected edge rejection while streaming the 101 MiB body",
          );
        } finally {
          upload?.destroy();
        }
      });
    }
    await check("Durable Object: isolation and read-after-write", async () => {
      const a = `/_diag/repos/e2e-${runId}-a/kv/item`;
      const b = `/_diag/repos/e2e-${runId}-b/kv/item`;
      let response = await request(a, { method: "PUT", body: "value-a" });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        key: "item",
        value: "value-a",
      });
      response = await request(a);
      assert.deepEqual(await response.json(), {
        key: "item",
        value: "value-a",
      });
      response = await request(b);
      assert.equal(response.status, 404);
      await response.body.cancel();
      response = await request(b, { method: "PUT", body: "value-b" });
      assert.equal(response.status, 200);
      await response.body.cancel();
      for (const [path, value] of [
        [a, "value-a"],
        [b, "value-b"],
      ]) {
        response = await request(path);
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { key: "item", value });
      }
    });
    if (values.target === "local") {
      await check("Durable Object: survives Wrangler restart", async () => {
        await stopWorker();
        await startWorker();
        for (const [repo, value] of [
          ["a", "value-a"],
          ["b", "value-b"],
        ]) {
          const response = await request(
            `/_diag/repos/e2e-${runId}-${repo}/kv/item`,
          );
          assert.equal(response.status, 200);
          assert.deepEqual(await response.json(), { key: "item", value });
        }
      });
      await check("Storage: response body streams beyond 30s", async () => {
        // Local HTTP fixture delays the S3 body, not its headers.
        const input = bytes.subarray(0, 64 * 1024);
        slowServer = createHttpServer(async (_req, res) => {
          res.writeHead(200, { "Content-Length": String(input.length) });
          res.write(input.subarray(0, 1));
          try {
            await delay(31_000, undefined, { signal: interrupt.signal });
            res.end(input.subarray(1));
          } catch {
            res.destroy();
          }
        });
        await new Promise((resolveListen, reject) => {
          slowServer.once("error", reject);
          slowServer.listen(0, "127.0.0.1", resolveListen);
        });
        await stopWorker();
        await startWorker({
          S3_ENDPOINT: `http://127.0.0.1:${slowServer.address().port}`,
        });
        try {
          const response = await request(`/_diag/objects/${prefix}slow.bin`);
          assert.equal(response.status, 200);
          assert.equal(
            sha256(Buffer.from(await response.arrayBuffer())),
            sha256(input),
          );
        } finally {
          slowServer.closeAllConnections();
          await new Promise((resolveClose) => slowServer.close(resolveClose));
          slowServer = undefined;
          await stopWorker();
          if (!interrupted) await startWorker();
        }
      });
    }
    if (corpus.length)
      await packChecks({
        command,
        request,
        directS3,
        check,
        prefix,
        scratch,
        waitFor,
        s3Xml,
        xmlValues,
        corpus,
        target: values.target,
      });
    await check("Wasm: 12 MiB SHA-1 vs shasum", async () => {
      const expectedSha1 = (await command("shasum", ["-a", "1", file])).split(
        " ",
      )[0];
      const response = await request("/_diag/sha1", {
        method: "POST",
        body: createReadStream(file),
        duplex: "half",
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        sha1: expectedSha1,
        bytes: bytes.length,
      });
    });
    const stage3Checks = stage3({
      baseUrl: () => baseUrl,
      token: config.ADMIN_TOKEN,
      runId,
      scratch,
      target: values.target,
      check,
      request,
      redact,
      signal: interrupt.signal,
      s3Xml,
      xmlValues,
      waitFor,
      restartWorker: async (overrides) => {
        await stopWorker();
        await startWorker(overrides);
      },
    });
    await stage3Checks.checks();
    await gitChecks({
      baseUrl,
      token: config.ADMIN_TOKEN,
      runId,
      scratch,
      check,
      request,
      redact,
      signal: interrupt.signal,
    });
    await stage3Checks.cloneChecks();
    await stage4Checks({
      baseUrl,
      token: config.ADMIN_TOKEN,
      runId,
      scratch,
      check,
      request,
      redact,
      signal: interrupt.signal,
      target: values.target,
      directS3,
      s3Xml,
      xmlValues,
    });
    await durabilityChecks({
      baseUrl,
      token: config.ADMIN_TOKEN,
      runId,
      scratch,
      check,
      request,
      redact,
      signal: interrupt.signal,
      target: values.target,
      directS3,
      s3Xml,
      xmlValues,
    });
    await dogfoodChecks({
      baseUrl,
      token: config.ADMIN_TOKEN,
      runId,
      scratch,
      check,
      request,
      redact,
      signal: interrupt.signal,
      target: values.target,
      directS3,
      s3Xml,
      xmlValues,
    });
    await securityChecks({
      baseUrl: () => baseUrl,
      adminToken: config.ADMIN_TOKEN,
      signal: interrupt.signal,
      runId,
      scratch,
      check,
      request,
      redact,
      waitFor,
      target: values.target,
      restartWorker: async () => {
        await stopWorker();
        await startWorker();
      },
    });
    await mirrorChecks({
      baseUrl,
      token: config.ADMIN_TOKEN,
      runId,
      scratch,
      check,
      request,
      redact,
      signal: interrupt.signal,
      waitFor,
      restartWorker: async () => {
        await stopWorker();
        await startWorker();
        return baseUrl;
      },
      fixture: mirrorFixture,
      mirrorUrl: mirrorFixture?.url ?? process.env.E2E_MIRROR_URL,
      mirrorToken: config.GITHUB_MIRROR_TOKEN ?? process.env.E2E_MIRROR_TOKEN,
    });
    await apiChecks({
      baseUrl,
      token: config.ADMIN_TOKEN,
      runId,
      scratch,
      check,
      request,
      redact,
      signal: interrupt.signal,
    });
    await readApiChecks({
      baseUrl,
      token: config.ADMIN_TOKEN,
      runId,
      scratch,
      check,
      redact,
      signal: interrupt.signal,
    });
    await readMemoryChecks({
      baseUrl,
      token: config.ADMIN_TOKEN,
      runId,
      scratch,
      check,
      request,
      redact,
      signal: interrupt.signal,
      target: values.target,
    });
    await cliChecks({
      baseUrl,
      token: config.ADMIN_TOKEN,
      runId,
      scratch,
      check,
      redact,
      signal: interrupt.signal,
      fixture: mirrorFixture,
      mirrorToken: config.GITHUB_MIRROR_TOKEN,
    });
  }
} catch (error) {
  failed = true;
  if (transcript) transcript.error = redact(error.message);
  console.error(redact(error.message));
} finally {
  cleaningUp = true;
  await stopWorker();
  await mirrorFixture?.stop();
  if (slowServer) {
    slowServer.closeAllConnections();
    await new Promise((resolveClose) => slowServer.close(resolveClose));
  }
  if (config.S3_ENDPOINT) {
    try {
      await check("Cleanup: objects and multipart prefix empty", cleanupPrefix);
    } catch (error) {
      failed = true;
      console.error(`Prefix cleanup failed: ${redact(error.message)}`);
    }
  }
  if (failed)
    console.error(
      redact(
        Buffer.concat([...workerStdout, ...workerStderr]).toString(),
      ).slice(-8000),
    );
  if (composeStarted) {
    try {
      await compose(["down", "--volumes", "--remove-orphans"]);
    } catch (error) {
      failed = true;
      console.error(redact(error.message));
    }
  }
  if (scratch) await rm(scratch, { recursive: true, force: true });
  const report = transcript ? transcript.steps : checks;
  const count = (result) =>
    report.filter((row) => row.result === result).length;
  const labelWidth = Math.max(50, ...report.map((row) => row.check.length));
  console.log(`${"Check".padEnd(labelWidth)} Result       ms`);
  for (const row of report)
    console.log(
      `${row.check.padEnd(labelWidth)} ${row.result.padEnd(6)} ${row.ms.padStart(8)}${row.reason ? `  (${row.reason})` : ""}`,
    );
  failed ||= interrupted;
  console.log(
    `${failed ? "FAIL" : "PASS"}: ${count("PASS")} passed, ${count("FAIL")} failed, ${count("SKIP")} skipped (${values.target})`,
  );
  if (transcript) {
    transcript.finished_at = new Date().toISOString();
    transcript.result = failed ? "FAIL" : "PASS";
    transcript.counts = {
      passed: count("PASS"),
      failed: count("FAIL"),
      skipped: count("SKIP"),
    };
    transcript.cleanup = checks.filter((row) =>
      row.check.startsWith("Cleanup:"),
    );
    await saveTranscript();
    console.log(`Transcript: ${transcriptPath}`);
  }
  process.exitCode = failed ? 1 : 0;
}
