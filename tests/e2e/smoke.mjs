import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { createGitHarness } from "./git.mjs";

// Read-only smoke check of a deployed Worker. Uses no dev hooks and writes
// nothing unless --create is given. Tokens come from the environment only:
// LITEGIT_TOKEN (any token of --repo) and the optional ADMIN_TOKEN.
const { values } = parseArgs({
  options: {
    target: { type: "string" },
    repo: { type: "string" },
    clone: { type: "boolean", default: false },
    create: { type: "boolean", default: false },
    "dev-hooks": { type: "boolean", default: false },
  },
});
const usage =
  "Usage: mise run e2e:smoke -- --target <url> (--repo <id> | --create) [--clone] [--dev-hooks]";
let origin;
try {
  const url = new URL(values.target ?? "");
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  assert.ok(
    url.protocol === "https:" || (loopback && url.protocol === "http:"),
  );
  assert.ok(url.pathname === "/" && !url.search && !url.username);
  origin = url.origin;
} catch {
  console.error(`${usage}\n--target must be an https origin`);
  process.exit(2);
}
if (values.create === Boolean(values.repo)) {
  console.error(`${usage}\nGive exactly one of --repo or --create`);
  process.exit(2);
}
const adminToken = process.env.ADMIN_TOKEN || undefined;
let token = process.env.LITEGIT_TOKEN || adminToken;
if (values.create ? !adminToken : !token) {
  console.error(
    values.create
      ? "--create needs ADMIN_TOKEN in the environment"
      : "Set LITEGIT_TOKEN (a token of --repo) or ADMIN_TOKEN",
  );
  process.exit(2);
}

const secrets = new Set([adminToken, token].filter(Boolean));
const redact = (text) => {
  let result = String(text);
  for (const secret of secrets)
    result = result.replaceAll(secret, "[redacted]");
  return result;
};
const interrupt = new AbortController();
process.once("SIGINT", () => interrupt.abort());
const timed = (init = {}) => ({
  ...init,
  signal: AbortSignal.any([interrupt.signal, AbortSignal.timeout(60_000)]),
});
const call = (path, credential, init = {}) =>
  fetch(
    new URL(path, origin),
    timed({
      ...init,
      headers: {
        ...init.headers,
        ...(credential ? { Authorization: `Bearer ${credential}` } : {}),
      },
    }),
  );
async function json(response, status, label) {
  const text = await response.text();
  assert.equal(
    response.status,
    status,
    `${label}: HTTP ${response.status} ${redact(text.slice(0, 300))}`,
  );
  return JSON.parse(text);
}

const checks = [];
async function check(name, run) {
  const start = performance.now();
  const ms = () => (performance.now() - start).toFixed(1);
  try {
    const note = await run();
    checks.push({ check: name, result: "PASS", ms: ms(), reason: note });
  } catch (error) {
    if (error instanceof Skip)
      checks.push({
        check: name,
        result: "SKIP",
        ms: ms(),
        reason: error.message,
      });
    else {
      checks.push({
        check: name,
        result: "FAIL",
        ms: ms(),
        reason: redact(error.message).replace(/\s+/g, " ").trim(),
      });
      throw error;
    }
  }
}
class Skip extends Error {}

const scratch = await mkdtemp(join(tmpdir(), "litegit-smoke-"));
let repo = values.repo;
let createdTokenId;
let failed = false;
try {
  if (values.create) {
    await check("Smoke: create a repository and push (--create)", async () => {
      repo = `smoke-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}-${randomBytes(3).toString("hex")}`;
      await json(
        await call("/api/v1/repos", adminToken, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: repo }),
        }),
        201,
        "Create repository",
      );
      const created = await json(
        await call(`/api/v1/repos/${repo}/tokens`, adminToken, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            access: "write",
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          }),
        }),
        201,
        "Create write token",
      );
      createdTokenId = created.id;
      token = created.token;
      secrets.add(token);
      const harness = await harnessFor(token, "create");
      const work = join(harness.work, "source");
      await harness.git(["init", "-q", work]);
      await harness.commitFile(work, "README.md", "Litegit smoke check");
      await harness.git(["tag", "-a", "-m", "smoke", "v0"], { cwd: work });
      await harness.git(["push", "-q", harness.remoteUrl(repo), "main", "v0"], {
        cwd: work,
      });
      return repo;
    });
  }
  const harness = await harnessFor(token, "read");
  const remoteUrl = harness.remoteUrl(repo);

  await check("Smoke: health", async () => {
    const response = await call(`/api/v1/repos/${repo}`, token);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await json(response, 200, "Look up repository");
    assert.deepEqual(body, { id: repo, remote_url: remoteUrl });
  });

  await check("Smoke: auth rejection", async () => {
    const wrong = `lgt_${randomBytes(8).toString("hex")}_${randomBytes(32).toString("base64url").slice(0, 43)}`;
    for (const [label, credential] of [
      ["no token", undefined],
      ["wrong token", wrong],
    ]) {
      const response = await call(`/api/v1/repos/${repo}/refs`, credential);
      assert.equal(response.headers.get("www-authenticate"), "Bearer", label);
      const body = await json(response, 401, `API with ${label}`);
      assert.equal(body.error, "unauthorized", label);
    }
    const admin = await call("/_diag/sha1", wrong, { method: "POST" });
    await json(admin, 401, "Admin route with wrong token");
    const git = await call(
      `/${repo}.git/info/refs?service=git-upload-pack`,
      undefined,
    );
    await git.body?.cancel();
    assert.equal(git.status, 401, "Git without credentials");
    assert.match(git.headers.get("www-authenticate") ?? "", /^Basic /);
    await harness.expectGitFailure(
      ["ls-remote", remoteUrl],
      /Authentication failed|401/,
      { env: harness.withPassword(wrong) },
    );
  });

  await check("Smoke: ls-remote matches the API refs", async () => {
    const api = await json(
      await call(`/api/v1/repos/${repo}/refs`, token),
      200,
      "API refs",
    );
    const remote = await harness.lsRemote(remoteUrl);
    assert.deepEqual(
      remote.refs,
      Object.fromEntries(api.refs.map(({ name, oid }) => [name, oid])),
      "ls-remote and API refs differ",
    );
    if (remote.refs[api.head]) {
      assert.equal(remote.headTarget, api.head, "HEAD symref");
      assert.equal(remote.head, remote.refs[api.head], "HEAD oid");
    }
    return `${api.refs.length} refs, HEAD ${api.head}`;
  });

  await check("Smoke: dev hooks disabled", async () => {
    if (!adminToken) throw new Skip("set ADMIN_TOKEN to check");
    // Read-only in both modes: 404 without dev hooks, a digest with them.
    const response = await call(`/_diag/repos/${repo}/objects`, adminToken);
    await response.body?.cancel();
    assert.equal(
      response.status,
      values["dev-hooks"] ? 200 : 404,
      values["dev-hooks"]
        ? "Dev hooks are not enabled"
        : "Dev hooks are enabled on this deployment",
    );
    if (!values["dev-hooks"])
      for (const [suffix, method] of [
        ["state", "GET"],
        ["restart", "POST"],
      ]) {
        const check = await call(
          `/_diag/repos/${repo}/durability/${suffix}`,
          adminToken,
          { method },
        );
        await check.body?.cancel();
        assert.equal(check.status, 404, "Durability dev hook exposed");
      }
    if (values["dev-hooks"]) return "enabled, as expected with --dev-hooks";
  });

  await check("Smoke: clone and fsck", async () => {
    if (!values.clone && !values.create) throw new Skip("add --clone to run");
    const dir = join(harness.work, "clone.git");
    await harness.git(["clone", "-q", "--bare", remoteUrl, dir]);
    const remote = await harness.lsRemote(remoteUrl);
    assert.deepEqual(
      await harness.refsIn(dir, "refs/heads", "refs/tags"),
      remote.refs,
      "Clone refs differ from ls-remote",
    );
    await harness.git(
      ["fsck", "--full", "--strict", "--no-progress", "--no-dangling"],
      { cwd: dir },
    );
    const objects = await harness.gitText(
      ["rev-list", "--objects", "--all", "--count"],
      { cwd: dir },
    );
    return `${objects} objects`;
  });
} catch (error) {
  failed = true;
  if (!checks.some((row) => row.result === "FAIL"))
    console.error(redact(error.stack ?? error.message));
} finally {
  if (createdTokenId) {
    // The repository stays (there is no delete API); its token does not.
    const response = await call(
      `/api/v1/repos/${repo}/tokens/${createdTokenId}`,
      adminToken,
      { method: "DELETE" },
    ).catch((error) => error);
    if (response.status !== 204) {
      failed = true;
      console.error(`Could not revoke the smoke token ${createdTokenId}`);
    }
  }
  await rm(scratch, { recursive: true, force: true });
}

const width = Math.max(40, ...checks.map((row) => row.check.length));
for (const row of checks)
  console.log(
    `${row.check.padEnd(width)} ${row.result.padEnd(6)} ${row.ms.padStart(8)} ms${row.reason ? `  (${row.reason})` : ""}`,
  );
const count = (result) => checks.filter((row) => row.result === result).length;
failed ||= interrupt.signal.aborted;
console.log(
  `${failed ? "FAIL" : "PASS"}: ${count("PASS")} passed, ${count("FAIL")} failed, ${count("SKIP")} skipped (${origin}, ${repo})`,
);
process.exitCode = failed ? 1 : 0;

function harnessFor(credential, name) {
  return createGitHarness({
    baseUrl: origin,
    token: credential,
    runId: "smoke",
    scratch,
    request: (path, init) => call(path, adminToken, init),
    redact,
    signal: interrupt.signal,
    workName: name,
  });
}
