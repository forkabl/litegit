import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { deflateSync } from "node:zlib";

const USERNAME = "litegit-e2e";
const GIT_TIMEOUT_MS = 10 * 60_000;
const MiB = 1024 * 1024;

export async function responseJson(response, status, label, clean = String) {
  const text = await response.text();
  assert.equal(
    response.status,
    status,
    `${label}: HTTP ${response.status} ${clean(text).slice(0, 400)}`,
  );
  return text ? JSON.parse(text) : undefined;
}

// Stage 3 checks (docs/contract-stage3.md and the failure tests in
// docs/poc.md): repository tokens, rebuild, restore, and failure handling.
// Checks share one repository and run in order; the first failure stops the
// rest. Checks that need clone or fetch are in `cloneChecks`, run last.
export function stage3({
  // Returns the current origin; local restarts move Wrangler to a new port.
  baseUrl,
  token,
  runId,
  scratch,
  target,
  check,
  request,
  redact,
  signal,
  s3Xml,
  xmlValues,
  waitFor,
  restartWorker,
}) {
  const work = join(scratch, "stage3");
  const home = join(work, "home");
  const secrets = new Set([token]);
  const clean = (text) => {
    let result = redact(String(text));
    for (const secret of secrets)
      result = result.replaceAll(secret, "[redacted]");
    return result;
  };
  const repoId = (name) => {
    const id = `e2e-${runId}-${name}`;
    assert.match(id, /^[a-z0-9-]{1,64}$/);
    return id;
  };
  const repoA = repoId("s3a");
  const repoB = repoId("s3b");
  const urlOf = (id) => new URL(`/${id}.git`, baseUrl()).href;
  const source = join(work, "source");
  const state = { ready: false, devHooks: undefined, tokens: {} };

  async function setup() {
    if (state.ready) return;
    await mkdir(join(home, "hooks"), { recursive: true });
    await writeFile(
      join(home, "gitconfig"),
      [
        "[user]",
        "\tname = Stage3 E2E",
        "\temail = stage3@litegit.invalid",
        "[init]",
        "\tdefaultBranch = main",
        "[core]",
        `\thooksPath = ${join(home, "hooks")}`,
        "[gc]",
        "\tauto = 0",
        "[commit]",
        "\tgpgSign = false",
        "",
      ].join("\n"),
    );
    await writeFile(
      join(home, "askpass.sh"),
      [
        "#!/bin/sh",
        'case "$1" in',
        `  Username*) echo ${USERNAME} ;;`,
        '  *) printf "%s\\n" "$LITEGIT_E2E_PASSWORD" ;;',
        "esac",
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    for (const id of [repoA, repoB]) {
      const response = await request("/api/v1/repos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      });
      await expectStatus(response, 201, `create ${id}`);
    }
    await git(["init", "-q", "-b", "main", source]);
    await commitFile("README.md", "Stage 3\n");
    await git(["push", "-q", urlOf(repoA), "main"], { cwd: source });
    state.ready = true;
  }

  function envFor(password) {
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: join(home, "askpass.sh"),
      LITEGIT_E2E_PASSWORD: password,
      LANG: "C",
      LC_ALL: "C",
    };
    for (const name of ["TMPDIR", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"])
      if (process.env[name]) env[name] = process.env[name];
    return env;
  }

  function git(
    args,
    { cwd = work, password = token, allowFailure = false } = {},
  ) {
    return new Promise((resolveRun, reject) => {
      const child = spawn("git", args, {
        cwd,
        env: envFor(password),
        stdio: ["ignore", "pipe", "pipe"],
        signal: AbortSignal.any([signal, AbortSignal.timeout(GIT_TIMEOUT_MS)]),
      });
      const out = [];
      const err = [];
      child.stdout.on("data", (chunk) => out.push(chunk));
      child.stderr.on("data", (chunk) => err.push(chunk));
      child.on("error", (error) =>
        reject(new Error(clean(`git ${args.join(" ")}: ${error.message}`))),
      );
      child.on("close", (code, exitSignal) => {
        const result = {
          code,
          stdout: Buffer.concat(out).toString().trim(),
          stderr: clean(Buffer.concat(err).toString()),
        };
        if (code === 0 || (allowFailure && code !== null)) resolveRun(result);
        else
          reject(
            new Error(
              clean(
                `git ${args.join(" ")} (in ${cwd}) exited ${code ?? exitSignal}\n${result.stderr.slice(-3000)}`,
              ),
            ),
          );
      });
    });
  }

  async function gitFails(args, pattern, options) {
    const result = await git(args, { ...options, allowFailure: true });
    const detail = `git ${args.join(" ")} exited ${result.code}\n${result.stderr.slice(-3000)}`;
    assert.notEqual(result.code, 0, `Expected failure: ${detail}`);
    if (pattern) assert.match(result.stderr, pattern, detail);
    return result;
  }

  async function commitFile(path, content) {
    await writeFile(join(source, path), content);
    await git(["add", "-A"], { cwd: source });
    await git(["commit", "-q", "-m", `Update ${path}`], { cwd: source });
    return (await git(["rev-parse", "HEAD"], { cwd: source })).stdout;
  }

  async function remoteRefs(id = repoA, password = token) {
    const { stdout } = await git(["ls-remote", urlOf(id)], { password });
    return Object.fromEntries(
      stdout
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split("\t").reverse()),
    );
  }

  const expectStatus = (response, status, label) =>
    responseJson(response, status, label, clean);

  async function createToken(id, body) {
    const created = await expectStatus(
      await request(`/api/v1/repos/${id}/tokens`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      201,
      `create ${body.access} token`,
    );
    secrets.add(created.token);
    return created;
  }

  async function packKeys(id = repoA) {
    const xml = await s3Xml(
      { "list-type": "2", prefix: `repos/${id}/packs/` },
      "stage3-packs.xml",
    );
    return xmlValues(xml, "Key").filter((key) => key.endsWith(".pack"));
  }

  // Unregistered pack files from a rejected push must be deleted.
  async function expectNoNewPacks(before, label) {
    await waitFor(`${label}: pack cleanup`, async () => {
      const keys = await packKeys();
      return keys.length === before.length;
    });
  }

  function pktLine(text) {
    const body = Buffer.from(text);
    return Buffer.concat([
      Buffer.from((body.length + 4).toString(16).padStart(4, "0")),
      body,
    ]);
  }

  function packOf(entries) {
    const head = Buffer.alloc(12);
    head.write("PACK");
    head.writeUInt32BE(2, 4);
    head.writeUInt32BE(entries.length, 8);
    const body = Buffer.concat([head, ...entries]);
    return Buffer.concat([body, createHash("sha1").update(body).digest()]);
  }

  // Sends receive-pack directly, for packs a real git client will not produce.
  async function rawPush(oldOid, newOid, pack) {
    const body = Buffer.concat([
      pktLine(`${oldOid} ${newOid} refs/heads/main\0report-status agent=e2e\n`),
      Buffer.from("0000"),
      pack,
    ]);
    const response = await request(
      `/${repoA}.git/git-receive-pack`,
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(`${USERNAME}:${token}`).toString("base64")}`,
          "Content-Type": "application/x-git-receive-pack-request",
        },
        body,
      },
      null,
    );
    const text = await response.text();
    assert.equal(response.status, 200, `receive-pack HTTP ${response.status}`);
    return text;
  }

  // Local runs must have the dev hooks; remote deployments may not.
  async function devHooks() {
    if (state.devHooks === undefined) {
      const response = await request(`/_diag/repos/${repoA}/objects`);
      await response.body?.cancel();
      state.devHooks = response.status === 200;
      if (target === "local")
        assert.ok(
          state.devHooks,
          `dev hooks unavailable locally: HTTP ${response.status}`,
        );
    }
    return state.devHooks;
  }

  const s3check = (name, run) =>
    check(name, async (context) => {
      await setup();
      await run(context);
    });

  async function checks() {
    await s3check(
      "Stage3: token lifecycle and immediate revocation",
      async () => {
        const read = await createToken(repoA, { access: "read" });
        const write = await createToken(repoA, {
          access: "write",
          ref_prefixes: ["refs/heads/agent/"],
        });
        state.tokens = { read, write };
        for (const created of [read, write]) {
          assert.match(created.token, /^lgt_[0-9a-f]{16}_[A-Za-z0-9_-]{43}$/);
          assert.match(created.id, /^[0-9a-f]{16}$/);
          assert.ok(created.token.includes(created.id));
          assert.ok(!Number.isNaN(Date.parse(created.created_at)));
          assert.equal(created.expires_at, null);
        }
        assert.deepEqual(write.ref_prefixes, ["refs/heads/agent/"]);
        assert.equal(read.ref_prefixes, null);
        const listed = await expectStatus(
          await request(`/api/v1/repos/${repoA}/tokens`),
          200,
          "list tokens",
        );
        const text = JSON.stringify(listed);
        assert.ok(
          !text.includes(read.token) && !text.includes(write.token),
          "list leaks a secret",
        );
        assert.deepEqual(
          listed.tokens.map((t) => Object.keys(t).sort()),
          Array(2).fill([
            "access",
            "created_at",
            "expires_at",
            "id",
            "ref_prefixes",
          ]),
        );
        assert.deepEqual(
          listed.tokens.map((t) => t.id).sort(),
          [read.id, write.id].sort(),
        );
        // Repository tokens cannot manage tokens or repositories.
        for (const [path, method] of [
          [`/api/v1/repos/${repoA}/tokens`, "GET"],
          [`/api/v1/repos/${repoA}/tokens/${read.id}`, "DELETE"],
          [`/api/v1/repos/${repoA}/admin/rebuild-objects`, "POST"],
          ["/api/v1/repos", "POST"],
        ]) {
          const response = await request(path, { method }, write.token);
          const status = path === "/api/v1/repos" ? 401 : 403;
          await expectStatus(
            response,
            status,
            `${method} ${path} with a repo token`,
          );
        }
        await expectStatus(
          await request(`/api/v1/repos/${repoA}`, {}, read.token),
          200,
          "read token API",
        );
        await remoteRefs(repoA, read.token);
        await expectStatus(
          await request(`/api/v1/repos/${repoA}/tokens/${read.id}`, {
            method: "DELETE",
          }),
          204,
          "revoke",
        );
        await expectStatus(
          await request(`/api/v1/repos/${repoA}`, {}, read.token),
          401,
          "revoked token API",
        );
        await gitFails(["ls-remote", urlOf(repoA)], /Authentication failed/, {
          password: read.token,
        });
        await expectStatus(
          await request(`/api/v1/repos/${repoA}/tokens/${read.id}`, {
            method: "DELETE",
          }),
          404,
          "revoke twice",
        );
        for (const body of [
          { access: "admin" },
          { access: "read", ref_prefixes: ["refs/heads/"] },
          { access: "write", ref_prefixes: [] },
          { access: "write", ref_prefixes: ["heads/x"] },
          { access: "read", expires_at: "tomorrow" },
          { access: "read", extra: true },
        ]) {
          const response = await request(`/api/v1/repos/${repoA}/tokens`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          });
          await expectStatus(
            response,
            400,
            `invalid token ${JSON.stringify(body)}`,
          );
        }
        state.tokens.read = await createToken(repoA, { access: "read" });
      },
    );

    await s3check("Stage3: read token lists refs but cannot push", async () => {
      const before = await remoteRefs();
      assert.deepEqual(
        await remoteRefs(repoA, state.tokens.read.token),
        before,
      );
      const commit = await commitFile("read-only.txt", "denied\n");
      await gitFails(["push", urlOf(repoA), "main"], /403/, {
        cwd: source,
        password: state.tokens.read.token,
      });
      assert.deepEqual(await remoteRefs(), before, "read token moved a ref");
      await git(["reset", "-q", "--hard", `${commit}~1`], { cwd: source });
    });

    await s3check("Stage3: ref_prefixes limit pushes, atomically", async () => {
      const writeToken = state.tokens.write.token;
      const before = await remoteRefs();
      const main = before["refs/heads/main"];
      await commitFile("agent.txt", "agent work\n");
      await git(["push", "-q", urlOf(repoA), "HEAD:refs/heads/agent/x"], {
        cwd: source,
        password: writeToken,
      });
      const head = (await git(["rev-parse", "HEAD"], { cwd: source })).stdout;
      assert.equal((await remoteRefs())["refs/heads/agent/x"], head);
      await gitFails(
        ["push", urlOf(repoA), "HEAD:refs/heads/main"],
        /permission denied/,
        {
          cwd: source,
          password: writeToken,
        },
      );
      assert.equal((await remoteRefs())["refs/heads/main"], main);
      const mixed = await gitFails(
        [
          "push",
          urlOf(repoA),
          "HEAD:refs/heads/agent/y",
          "HEAD:refs/heads/main",
        ],
        /permission denied/,
        { cwd: source, password: writeToken },
      );
      const after = await remoteRefs();
      assert.equal(after["refs/heads/main"], main, "mixed push moved main");
      assert.equal(
        after["refs/heads/agent/y"],
        undefined,
        `mixed push was not atomic\n${mixed.stderr}`,
      );
      await gitFails(
        ["push", urlOf(repoA), ":refs/heads/main"],
        /permission denied/,
        {
          cwd: source,
          password: writeToken,
        },
      );
      await git(["push", "-q", urlOf(repoA), ":refs/heads/agent/x"], {
        cwd: source,
        password: writeToken,
      });
      assert.equal((await remoteRefs())["refs/heads/agent/x"], undefined);
      await git(["reset", "-q", "--hard", main], { cwd: source });
    });

    await s3check(
      "Stage3: wrong-repo and expired tokens are rejected",
      async () => {
        const readA = state.tokens.read.token;
        for (const id of [repoB, repoId("s3-missing")]) {
          await expectStatus(
            await request(`/api/v1/repos/${id}`, {}, readA),
            401,
            `repo A token on ${id}`,
          );
          await gitFails(["ls-remote", urlOf(id)], /Authentication failed/, {
            password: readA,
          });
        }
        const past = await createToken(repoA, {
          access: "read",
          expires_at: new Date(Date.now() - 60_000).toISOString(),
        });
        await expectStatus(
          await request(`/api/v1/repos/${repoA}`, {}, past.token),
          401,
          "expired token",
        );
        const soon = await createToken(repoA, {
          access: "read",
          expires_at: new Date(Date.now() + 4000).toISOString(),
        });
        await expectStatus(
          await request(`/api/v1/repos/${repoA}`, {}, soon.token),
          200,
          "token before expiry",
        );
        await delay(
          Math.max(0, Date.parse(soon.expires_at) - Date.now()) + 500,
          undefined,
          { signal },
        );
        await expectStatus(
          await request(`/api/v1/repos/${repoA}`, {}, soon.token),
          401,
          "token after expiry",
        );
        await gitFails(["ls-remote", urlOf(repoA)], /Authentication failed/, {
          password: soon.token,
        });
      },
    );

    if (target === "local")
      await s3check(
        "Stage3: dev hooks are off unless ENVIRONMENT=dev",
        async () => {
          const hooks = [
            ["GET", `/_diag/repos/${repoA}/objects`],
            ["POST", `/_diag/repos/${repoA}/objects/wipe`],
            ["POST", `/_diag/repos/${repoA}/faults/drop_response_after_commit`],
          ];
          for (const [method, path] of hooks) {
            const response = await request(
              path,
              { method },
              state.tokens.write.token,
            );
            await expectStatus(
              response,
              401,
              `${method} ${path} with a repo token`,
            );
          }
          assert.ok(
            await devHooks(),
            "dev hooks must be on before testing them off",
          );
          await restartWorker({ ENVIRONMENT: "production" });
          try {
            for (const [method, path] of hooks)
              await expectStatus(
                await request(path, { method }),
                404,
                `${method} ${path} in production`,
              );
            await git(["checkout", "-q", "main"], { cwd: source });
            await commitFile(
              "production-compact.txt",
              "Private RPC without development hooks\n",
            );
            await git(["push", "-q", urlOf(repoA), "main"], { cwd: source });
            const endpoint = `/api/v1/repos/${repoA}/admin/compact`;
            const { job } = await expectStatus(
              await request(endpoint, { method: "POST" }),
              202,
              "production compaction",
            );
            assert.ok(
              job.sources.length >= 2,
              "production test must dispatch real merge work",
            );
            await waitFor(
              "production compaction uses private RPC",
              async () => {
                const status = await expectStatus(
                  await request(`${endpoint}?job=${job.id}`),
                  200,
                  "production compaction status",
                );
                assert.notEqual(status.job.state, "failed", status.job.error);
                return (
                  status.job.state === "applied" && status.packs.length === 1
                );
              },
            );
          } finally {
            await restartWorker({});
          }
        },
      );

    await s3check(
      "Stage3: rebuild-objects restores the object table",
      async ({ skip }) => {
        if (!(await devHooks())) skip("dev hooks disabled on this deployment");
        const digest = async () =>
          expectStatus(
            await request(`/_diag/repos/${repoA}/objects`),
            200,
            "objects digest",
          );
        const original = await digest();
        assert.ok(original.objects > 0);
        const wiped = await expectStatus(
          await request(`/_diag/repos/${repoA}/objects/wipe`, {
            method: "POST",
          }),
          200,
          "wipe",
        );
        assert.equal(wiped.deleted, original.objects);
        assert.equal((await digest()).objects, 0);
        const rebuilt = await expectStatus(
          await request(`/api/v1/repos/${repoA}/admin/rebuild-objects`, {
            method: "POST",
          }),
          200,
          "rebuild",
        );
        assert.equal(rebuilt.objects, original.objects);
        assert.ok(rebuilt.packs > 0 && rebuilt.refs > 0);
        assert.deepEqual(await digest(), original, "rebuilt table differs");
        const commit = await commitFile("after-rebuild.txt", "rebuilt\n");
        await git(["push", "-q", urlOf(repoA), "main"], { cwd: source });
        assert.equal((await remoteRefs())["refs/heads/main"], commit);
        assert.ok((await digest()).objects > original.objects);
      },
    );

    await s3check(
      target === "remote"
        ? "Stage3: restore returns refs to an earlier time"
        : "Stage3: unavailable local restore releases its fence",
      async () => {
        if (target !== "remote") {
          const isolated = `e2e-${runId}-restore-unavailable`;
          await expectStatus(
            await request("/api/v1/repos", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ id: isolated }),
            }),
            201,
            "create isolated restore repo",
          );
          const body = await expectStatus(
            await request(`/api/v1/repos/${isolated}/admin/restore`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Idempotency-Key": `restore:${runId}:local`,
              },
              body: JSON.stringify({
                at: new Date(Date.now() - 1000).toISOString(),
              }),
            }),
            501,
            "local restore fails without scheduling",
          );
          assert.equal(body.status, "failed");
          assert.equal(body.error, "restore_unavailable");
          await expectStatus(
            await request(`/api/v1/repos/${isolated}`),
            200,
            "unscheduled restore released its fence",
          );
          return;
        }
        const earlier = await remoteRefs();
        // PITR history becomes available about 30 to 60 s after writes
        // (measured on Cloudflare), and resolves times approximately. Leave
        // a wide margin on both sides of the restore point.
        await delay(75_000, undefined, { signal });
        const at = new Date().toISOString();
        await delay(75_000, undefined, { signal });
        await commitFile("after-restore-point.txt", "later\n");
        await git(["push", "-q", urlOf(repoA), "main"], { cwd: source });
        assert.notDeepEqual(await remoteRefs(), earlier);
        let restored;
        await waitFor("remote restore completion", async () => {
          const response = await request(
            `/api/v1/repos/${repoA}/admin/restore`,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Idempotency-Key": `restore:${runId}:remote`,
              },
              body: JSON.stringify({ at }),
            },
          );
          const body = await expectStatus(
            response,
            response.status === 202 ? 202 : 200,
            "restore",
          );
          if (body.status === "pending") return false;
          restored = body;
          return true;
        });
        assert.match(restored.bookmark, /\S/);
        assert.match(restored.undo_bookmark, /\S/);
        assert.deepEqual(await remoteRefs(), earlier, "refs were not restored");
        await git(["reset", "-q", "--hard", earlier["refs/heads/main"]], {
          cwd: source,
        });
      },
    );

    await s3check(
      "Stage3: oversized object and pack via git push are rejected cleanly",
      async () => {
        const before = await remoteRefs();
        const packs = await packKeys();
        // Random bytes do not compress. One 9 MiB blob exceeds the 8 MiB object
        // limit; thirteen 7.5 MiB blobs make a pack over the 95 MiB limit.
        for (const [label, files, reason] of [
          [
            "object",
            [9 * MiB],
            /remote unpack failed: declared object\/delta program exceeds limit/,
          ],
          [
            "pack",
            Array(13).fill(7.5 * MiB),
            /remote unpack failed: compressed byte limit exceeded/,
          ],
        ]) {
          for (const [i, size] of files.entries())
            await writeFile(
              join(source, `${label}-${i}.bin`),
              randomBytes(size),
            );
          await git(["add", "-A"], { cwd: source });
          await git(["commit", "-q", "-m", `Too large: ${label}`], {
            cwd: source,
          });
          await gitFails(["push", urlOf(repoA), "main"], reason, {
            cwd: source,
          });
          assert.deepEqual(
            await remoteRefs(),
            before,
            `oversized ${label} moved a ref`,
          );
          await expectNoNewPacks(packs, `oversized ${label}`);
          await git(["reset", "-q", "--hard", before["refs/heads/main"]], {
            cwd: source,
          });
        }
      },
    );

    await s3check(
      "Stage3: malformed and missing-base packs leave nothing visible",
      async () => {
        const before = await remoteRefs();
        const main = before["refs/heads/main"];
        const packs = await packKeys();
        const fake = createHash("sha1").update(randomBytes(20)).digest("hex");
        const blob = Buffer.from("not really zlib");
        const malformed = packOf([
          Buffer.concat([Buffer.from([0x30 | blob.length]), blob]),
        ]);
        const missingBase = packOf([
          Buffer.concat([
            Buffer.from([0x74]),
            Buffer.alloc(20, 0x11),
            deflateSync(Buffer.from([1, 1, 1, 0x61])),
          ]),
        ]);
        for (const [label, pack, reason] of [
          ["malformed", malformed, /unpack .*(zlib|invalid)/i],
          ["missing base", missingBase, /unpack .*(base|REF_DELTA)/i],
        ]) {
          const report = await rawPush(main, fake, pack);
          assert.match(report, reason, `${label}: ${report}`);
          assert.match(report, /ng refs\/heads\/main/, `${label}: ${report}`);
          assert.deepEqual(await remoteRefs(), before, `${label} moved a ref`);
        }
        await expectNoNewPacks(packs, "rejected raw packs");
      },
    );

    await s3check(
      "Stage3: lost commit response is resolved by reading refs",
      async ({ skip }) => {
        if (!(await devHooks())) skip("dev hooks disabled on this deployment");
        await expectStatus(
          await request(
            `/_diag/repos/${repoA}/faults/drop_response_after_commit`,
            { method: "POST" },
          ),
          200,
          "arm fault",
        );
        const commit = await commitFile(
          "lost-response.txt",
          "committed anyway\n",
        );
        await gitFails(["push", urlOf(repoA), "main"], null, { cwd: source });
        // The client cannot know the outcome from the response; refs tell it.
        assert.equal((await remoteRefs())["refs/heads/main"], commit);
        const retry = await git(["push", urlOf(repoA), "main"], {
          cwd: source,
        });
        assert.match(retry.stderr, /Everything up-to-date/);
      },
    );
  }

  // Need clone or fetch (pack generation); expected to fail until it lands.
  async function cloneChecks() {
    await s3check("Stage3: read token can clone (needs clone)", async () => {
      const dir = join(work, "read-clone");
      await git(["clone", "-q", urlOf(repoA), dir], {
        password: state.tokens.read.token,
      });
      const head = (await git(["rev-parse", "HEAD"], { cwd: dir })).stdout;
      assert.equal(head, (await remoteRefs())["refs/heads/main"]);
      await git(["fsck", "--full", "--strict", "--no-progress"], { cwd: dir });
    });
    await s3check(
      "Stage3: fetch after a lost response sees the commit (needs clone)",
      async ({ skip }) => {
        const dir = join(work, "fetch-clone");
        await git(["clone", "-q", urlOf(repoA), dir]);
        if (!(await devHooks())) skip("dev hooks disabled on this deployment");
        await expectStatus(
          await request(
            `/_diag/repos/${repoA}/faults/drop_response_after_commit`,
            { method: "POST" },
          ),
          200,
          "arm fault",
        );
        const commit = await commitFile("lost-fetch.txt", "fetch me\n");
        await gitFails(["push", urlOf(repoA), "main"], null, { cwd: source });
        await git(["fetch", "-q", urlOf(repoA), "main"], { cwd: dir });
        assert.equal(
          (await git(["rev-parse", "FETCH_HEAD"], { cwd: dir })).stdout,
          commit,
        );
        await git(["fsck", "--full", "--strict", "--no-progress"], {
          cwd: dir,
        });
      },
    );
  }

  return { checks, cloneChecks };
}
