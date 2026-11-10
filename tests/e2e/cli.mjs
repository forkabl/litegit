import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createGitHarness } from "./git.mjs";

const TOKEN = /lgt_[0-9a-f]{16}_[A-Za-z0-9_-]{43}/g;
const CLI = resolve("cli/dist/main.js");

// Runs every `litegit` CLI command as a separate process, the way an operator
// would, against the suite's Worker. Every output is recorded and checked for
// secrets at the end; a created token may appear only in its one-time print.
export async function cliChecks({
  baseUrl,
  token,
  runId,
  scratch,
  check,
  redact,
  signal,
  fixture,
  mirrorToken,
}) {
  const work = join(scratch, "cli");
  const home = join(work, "home");
  await mkdir(home, { recursive: true });
  const gitconfig = join(home, "gitconfig");
  await writeFile(gitconfig, "");
  const runs = [];
  const revealed = new Set();
  const id = `e2e-${runId.slice(0, 8)}-cli`;
  const harness = await createGitHarness({
    baseUrl,
    token,
    runId,
    scratch,
    request: undefined,
    redact,
    signal,
    workName: "cli-git",
  });
  const remote = harness.remoteUrl(id);
  async function lsRemote(env) {
    const output = await harness.gitText(["ls-remote", remote], { env });
    return Object.fromEntries(
      output
        .split("\n")
        .filter(
          (line) => line && !line.endsWith("\tHEAD") && !line.endsWith("^{}"),
        )
        .map((line) => line.split("\t").reverse()),
    );
  }

  const baseEnv = () => ({
    PATH: process.env.PATH,
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_TERMINAL_PROMPT: "0",
    LITEGIT_URL: baseUrl,
    LITEGIT_ADMIN_TOKEN: token,
  });

  function cli(args, { env = baseEnv() } = {}) {
    return new Promise((done, reject) => {
      const child = spawn(process.execPath, [CLI, ...args], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        signal,
      });
      const stdout = [];
      const stderr = [];
      child.stdout.on("data", (chunk) => stdout.push(chunk));
      child.stderr.on("data", (chunk) => stderr.push(chunk));
      child.on("error", reject);
      child.on("close", (code) => {
        const run = {
          args,
          code,
          stdout: Buffer.concat(stdout).toString(),
          stderr: Buffer.concat(stderr).toString(),
        };
        runs.push(run);
        done(run);
      });
    });
  }
  const show = (run) =>
    redact(
      `litegit ${run.args.join(" ")} exited ${run.code}\n${run.stdout}${run.stderr}`,
    ).slice(-3000);
  async function ok(args, options) {
    const run = await cli(args, options);
    assert.equal(run.code, 0, show(run));
    return run;
  }
  async function okJson(args, options) {
    return JSON.parse((await ok(["--json", ...args], options)).stdout);
  }
  async function fails(args, exitCode, code, options) {
    const run = await cli(["--json", ...args], options);
    assert.equal(run.code, exitCode, show(run));
    assert.equal(run.stdout, "", show(run));
    assert.equal(JSON.parse(run.stderr).error, code, show(run));
    return run;
  }

  await check("CLI: usage, configuration, and exit codes", async () => {
    const none = await cli([]);
    assert.equal(none.code, 2);
    assert.match(none.stderr, /Usage: litegit/);
    assert.match((await ok(["--help"])).stdout, /status <repo>/);
    await fails(["bogus"], 2, "usage");
    await fails(["status"], 2, "usage");
    await fails(["status", id, "--wait"], 2, "usage");
    await fails(["status", id, "--token", token], 2, "usage");
    await fails(["status", id, `--token=${token}`], 2, "usage");
    const { LITEGIT_URL: _url, ...noUrl } = baseEnv();
    await fails(["status", id], 2, "missing_url", { env: noUrl });
    await fails(
      ["--url", "http://example.com", "status", id],
      2,
      "invalid_url",
    );
    await fails(["--url", `${baseUrl}/api`, "status", id], 2, "invalid_url");
    const { LITEGIT_ADMIN_TOKEN: _token, ...noToken } = baseEnv();
    await fails(["status", id], 2, "missing_admin_token", { env: noToken });
    await fails(["status", id], 1, "unauthorized", {
      env: {
        ...baseEnv(),
        LITEGIT_ADMIN_TOKEN: randomBytes(32).toString("hex"),
      },
    });
    // A dotenv secrets file replaces the environment variable.
    const secrets = join(work, "secrets.env");
    await writeFile(
      secrets,
      `# comment\nOTHER=1\nexport LITEGIT_PROD_ADMIN_TOKEN="${token}"\n`,
      { mode: 0o644 },
    );
    await fails(
      ["--secrets-file", secrets, "status", id],
      2,
      "insecure_secrets_file",
      {
        env: noToken,
      },
    );
    await writeFile(secrets, `LITEGIT_PROD_ADMIN_TOKEN="${token}"\n`, {
      mode: 0o600,
    });
    await chmod(secrets, 0o600);
    await fails(["--secrets-file", secrets, "status", id], 1, "not_found", {
      env: noToken,
    });
    await fails(
      ["--secrets-file", join(work, "missing.env"), "status", id],
      2,
      "unreadable_secrets_file",
      { env: noToken },
    );
    await fails(
      ["--url", "http://127.0.0.1:9", "status", id],
      1,
      "network_error",
    );
  });

  let refs;
  await check("CLI: repo create and show", async () => {
    const created = await ok(["repo", "create", id]);
    assert.match(created.stdout, new RegExp(`Remote\\s+${remote}`));
    await fails(["repo", "create", id], 1, "repository_exists");
    await fails(["repo", "create", "Not_Valid"], 1, "invalid_repository_id");
    const empty = await ok(["repo", "show", id]);
    assert.match(empty.stdout, /HEAD\s+refs\/heads\/main \(unborn\)/);

    const source = join(harness.work, "source");
    await harness.git(["init", "-q", source]);
    await harness.commitFile(source, "README.md", "CLI repository");
    await harness.git(["push", "-q", remote, "main"], { cwd: source });
    // A second push leaves two packs for compaction to merge.
    await harness.commitFile(source, "NOTES.md", "Second push");
    await harness.git(["tag", "-a", "-m", "v1", "v1"], { cwd: source });
    await harness.git(["branch", "agent/base"], { cwd: source });
    await harness.git(["push", "-q", remote, "main", "v1", "agent/base"], {
      cwd: source,
    });
    refs = await harness.refsIn(source, "refs/heads", "refs/tags");

    const shown = await okJson(["repo", "show", id]);
    assert.equal(shown.remote_url, remote);
    assert.equal(shown.head, "refs/heads/main");
    assert.deepEqual(
      Object.fromEntries(shown.refs.map((r) => [r.name, r.oid])),
      refs,
    );
    const text = (await ok(["repo", "show", id])).stdout;
    assert.match(
      text,
      new RegExp(
        `HEAD\\s+refs/heads/main ${refs["refs/heads/main"].slice(0, 12)}`,
      ),
    );
    assert.match(text, /Refs\s+3/);
    assert.match(text, /refs\/tags\/v1/);
  });

  const tokenIds = async () =>
    new Set((await okJson(["token", "list", id])).tokens.map((t) => t.id));

  await check("CLI: token create, list, and revoke", async () => {
    const read = await ok(["token", "create", id, "--access", "read"]);
    assert.match(read.stdout, /^lgt_[0-9a-f]{16}_[A-Za-z0-9_-]{43}\n$/);
    const readToken = read.stdout.trim();
    revealed.add(readToken);
    assert.ok(!read.stderr.includes("lgt_"), "Token printed to stderr");
    const readId = /read token ([0-9a-f]{16})/.exec(read.stderr)?.[1];
    assert.ok(readId, show(read));
    assert.deepEqual(await lsRemote(harness.withPassword(readToken)), refs);

    const write = await okJson([
      "token",
      "create",
      id,
      "--access",
      "write",
      "--ref-prefix",
      "refs/heads/agent/",
      "--ref-prefix",
      "refs/tags/agent/",
      "--expires",
      "90d",
    ]);
    revealed.add(write.token);
    assert.equal(write.access, "write");
    assert.deepEqual(write.ref_prefixes, [
      "refs/heads/agent/",
      "refs/tags/agent/",
    ]);
    const expiry = Date.parse(write.expires_at) - Date.now();
    assert.ok(Math.abs(expiry - 90 * 86_400_000) < 120_000, write.expires_at);
    const dated = await okJson([
      "token",
      "create",
      id,
      "--access",
      "read",
      "--expires",
      "2099-01-02T03:04:05Z",
    ]);
    revealed.add(dated.token);
    assert.equal(dated.expires_at, "2099-01-02T03:04:05.000Z");
    await fails(["token", "create", id, "--access", "admin"], 2, "usage");
    await fails(["token", "create", id], 2, "usage");
    await fails(
      [
        "token",
        "create",
        id,
        "--access",
        "read",
        "--expires",
        "2020-01-01T00:00:00Z",
      ],
      2,
      "usage",
    );
    await fails(
      ["token", "create", id, "--access", "read", "--expires", "soon"],
      2,
      "usage",
    );
    await fails(
      [
        "token",
        "create",
        id,
        "--access",
        "read",
        "--ref-prefix",
        "refs/heads/x/",
      ],
      1,
      "invalid_ref_prefixes",
    );

    const list = await ok(["token", "list", id]);
    assert.match(
      list.stdout,
      /^ID\s+ACCESS\s+EXPIRES\s+CREATED\s+REF PREFIXES$/m,
    );
    for (const tokenId of [readId, write.id, dated.id])
      assert.match(list.stdout, new RegExp(`^${tokenId}\\s`, "m"));
    assert.match(list.stdout, /refs\/heads\/agent\/, refs\/tags\/agent\//);
    assert.ok(!list.stdout.includes("lgt_"), "Token list printed a secret");
    assert.deepEqual(await tokenIds(), new Set([readId, write.id, dated.id]));

    assert.match(
      (await ok(["token", "revoke", id, readId])).stdout,
      new RegExp(`Revoked token ${readId}`),
    );
    await harness.expectGitFailure(
      ["ls-remote", remote],
      /Authentication failed|401/,
      {
        env: harness.withPassword(readToken),
      },
    );
    await fails(["token", "revoke", id, readId], 1, "not_found");
    for (const tokenId of [write.id, dated.id])
      await ok(["token", "revoke", id, tokenId]);
    assert.equal((await ok(["token", "list", id])).stdout, "No tokens.\n");
  });

  await check(
    "CLI: token create --keychain stores only in Git credentials",
    async () => {
      // An isolated store helper stands in for the macOS keychain.
      const store = join(work, "credentials");
      const helperConfig = join(home, "helper-gitconfig");
      await writeFile(
        helperConfig,
        `[credential]\n\thelper = store --file ${store}\n`,
      );
      const env = { ...baseEnv(), GIT_CONFIG_GLOBAL: helperConfig };
      const stored = await ok(
        ["token", "create", id, "--access", "read", "--keychain"],
        { env },
      );
      assert.ok(
        !`${stored.stdout}${stored.stderr}`.includes("lgt_"),
        show(stored),
      );
      const origin = new URL(baseUrl);
      assert.match(
        stored.stdout,
        new RegExp(`Stored in Git's credential helper for ${origin.origin}`),
      );
      const line = (await readFile(store, "utf8")).trim();
      // Local targets use http with an explicit port; deployed ones use https
      // without one. git-credential-store percent-encodes the port separator.
      const host = origin.hostname.replaceAll(".", "\\.");
      const port = origin.port ? `(?:%3a|:)${origin.port}` : "";
      const match = new RegExp(
        `^${origin.protocol}//litegit:(lgt_[0-9a-f]{16}_[A-Za-z0-9_-]{43})@${host}${port}$`,
      ).exec(line);
      assert.ok(match, "Credential helper did not receive the token");
      // Plain Git, with no askpass, now authenticates through the helper alone.
      const {
        GIT_ASKPASS: _askpass,
        LITEGIT_E2E_PASSWORD: _pw,
        ...plain
      } = harness.env;
      assert.deepEqual(
        await lsRemote({ ...plain, GIT_CONFIG_GLOBAL: helperConfig }),
        refs,
      );

      const json = await okJson(
        ["token", "create", id, "--access", "read", "--keychain"],
        { env },
      );
      assert.equal(json.token, undefined);
      assert.deepEqual(json.credential, {
        protocol: origin.protocol.replace(/:$/, ""),
        host: origin.host,
        username: "litegit",
      });

      // Without a helper the token is revoked rather than lost while valid.
      const before = await tokenIds();
      await fails(
        ["token", "create", id, "--access", "read", "--keychain"],
        1,
        "keychain_failed",
      );
      assert.deepEqual(await tokenIds(), before);
      for (const tokenId of before) await ok(["token", "revoke", id, tokenId]);
    },
  );

  async function waitSynced() {
    const deadline = Date.now() + 60_000;
    let status;
    while (Date.now() < deadline) {
      status = await okJson(["mirror", "status", id]);
      if (status.state === "synced" && status.lag === 0) return;
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.fail(`Mirror not synced: ${JSON.stringify(status)}`);
  }

  await check("CLI: mirror set and status", async ({ skip }) => {
    if (!fixture) skip("needs the local Git mirror fixture");
    fixture.password(mirrorToken);
    assert.equal(
      (await ok(["mirror", "status", id])).stdout,
      "Mirror disabled.\n",
    );
    await fails(
      ["mirror", "set", id, fixture.url, "--refs", "branches"],
      2,
      "usage",
    );
    await fails(
      ["mirror", "set", id, "https://example.com/x.git"],
      1,
      "invalid_mirror",
    );
    const set = await okJson([
      "mirror",
      "set",
      id,
      fixture.url,
      "--refs",
      "heads",
    ]);
    assert.equal(set.enabled, true);
    assert.deepEqual(set.refs, ["refs/heads/*"]);
    await waitSynced();
    const heads = Object.fromEntries(
      Object.entries(await fixture.refs()).filter(([ref]) =>
        ref.startsWith("refs/heads/"),
      ),
    );
    assert.deepEqual(
      heads,
      Object.fromEntries(
        Object.entries(refs).filter(([ref]) => ref.startsWith("refs/heads/")),
      ),
    );
    const text = (await ok(["mirror", "status", id])).stdout;
    assert.match(text, /^State\s+synced$/m);
    assert.match(text, new RegExp(`^URL\\s+${fixture.url}$`, "m"));
    assert.match(text, /^Lag\s+0 \(desired v\d+, mirrored v\d+\)$/m);
  });

  await check("CLI: compact, snapshot, and gc", async () => {
    await fails(["compact", id, "--mode", "fast"], 2, "usage");
    await fails(["compact", id, "--wait", "--timeout", "0"], 2, "usage");
    const compacted = await okJson([
      "compact",
      id,
      "--wait",
      "--timeout",
      "120",
    ]);
    assert.equal(compacted.job.state, "applied", JSON.stringify(compacted.job));
    const again = await ok(["compact", id, "--mode", "geometric", "--wait"]);
    assert.match(again.stdout, /^compact job [0-9a-f-]+: (applied|noop)$/m);
    const snapshot = await okJson([
      "snapshot",
      id,
      "--wait",
      "--timeout",
      "120",
    ]);
    assert.equal(snapshot.job.kind, "snapshot");
    assert.equal(snapshot.job.state, "complete", JSON.stringify(snapshot.job));
    const gc = await ok(["gc", id, "--wait", "--timeout", "120"]);
    assert.match(gc.stdout, /^gc job [0-9a-f-]+: complete$/m);
    const queued = await ok(["snapshot", id]);
    assert.match(
      queued.stdout,
      /^snapshot job [0-9a-f-]+: (queued|running|complete)$/m,
    );
    // GC must stay schedulable after a metadata loss, so unknown IDs are 409.
    await fails(["gc", "missing-repo-cli"], 1, "maintenance_unavailable");
  });

  await check(
    "CLI: concurrent maintenance --wait schedules each requested job",
    async () => {
      // Real processes race for the same ledger slot. Each must wait for the
      // other kind when needed, then return its own completed job.
      for (let attempt = 0; attempt < 2; attempt++) {
        const [snapshot, gc] = await Promise.all([
          okJson(["snapshot", id, "--wait", "--timeout", "120"]),
          okJson(["gc", id, "--wait", "--timeout", "120"]),
        ]);
        assert.equal(snapshot.job.kind, "snapshot");
        assert.equal(gc.job.kind, "gc");
        assert.equal(snapshot.job.state, "complete");
        assert.equal(gc.job.state, "complete");
      }
      await fails(
        ["gc", "missing-repo-cli", "--wait", "--timeout", "5"],
        1,
        "maintenance_unavailable",
      );
    },
  );

  await check(
    "CLI: status shows refs, packs, snapshot, mirror, and jobs",
    async () => {
      const status = await okJson(["status", id]);
      assert.equal(status.id, id);
      assert.equal(status.head_oid, refs["refs/heads/main"]);
      assert.deepEqual(status.refs, { total: 3, branches: 2, tags: 1 });
      assert.equal(status.packs.live, 1);
      assert.equal(status.packs.clone_ready, true);
      assert.ok(status.latest_snapshot >= 1);
      for (const kind of ["compact", "gc", "snapshot"])
        assert.ok(status.jobs[kind], `No ${kind} job`);
      assert.equal(status.jobs.recover, null);
      const text = (await ok(["status", id])).stdout;
      assert.match(text, /^Refs\s+3 \(2 branches, 1 tag\)$/m);
      assert.match(
        text,
        /^Packs\s+1 live, \d+ retired, \d+ objects, .+, clone pack ready$/m,
      );
      assert.match(text, /^Snapshot\s+v\d+$/m);
      // The latest compaction is the geometric request, a no-op on one pack.
      assert.match(text, /^compact\s+noop\s+\d+[smhd] ago/m);
      assert.match(
        text,
        /^snapshot\s+complete\s+\d+[smhd] ago\s+snapshotVersion=\d+/m,
      );
      assert.match(text, /^recover\s+none$/m);
      if (fixture)
        assert.match(text, /^Mirror\s+synced, lag 0, last attempt /m);
      await fails(["status", "missing-repo-cli"], 1, "not_found");
    },
  );

  await check("CLI: mirror disable", async ({ skip }) => {
    if (!fixture) skip("needs the local Git mirror fixture");
    assert.match(
      (await ok(["mirror", "disable", id])).stdout,
      /Mirror disabled for .+ GitHub refs are unchanged/,
    );
    assert.equal((await okJson(["mirror", "status", id])).enabled, false);
    assert.match((await ok(["status", id])).stdout, /^Mirror\s+disabled$/m);
    // Disable then set starts a fresh delivery epoch, as docs/dogfood.md says.
    const reset = await okJson([
      "mirror",
      "set",
      id,
      fixture.url,
      "--refs",
      "heads",
    ]);
    assert.equal(reset.last_mirrored_ref_version, null);
    assert.equal(reset.state, "pending");
    await waitSynced();
    await ok(["mirror", "disable", id]);
  });

  await check("CLI: recover, rebuild-objects, and restore status", async () => {
    await fails(["recover", id], 2, "usage");
    // A lost install reply leaves recovery pending, with the restore fence up,
    // until the ledger's retry about five seconds later. --wait must poll
    // through the fence, where other routes answer 503, and follow the retry.
    const armed = await fetch(
      new URL(`/_diag/repos/${id}/faults/recover_lost_install_reply`, baseUrl),
      { method: "POST", headers: { Authorization: `Bearer ${token}` }, signal },
    );
    await armed.body?.cancel();
    assert.ok([200, 404].includes(armed.status), `Fault hook ${armed.status}`);
    if (armed.status === 200) {
      const run = await ok([
        "--json",
        "recover",
        id,
        "--yes",
        "--wait",
        "--timeout",
        "180",
      ]);
      assert.equal(JSON.parse(run.stdout).job.state, "complete", show(run));
      assert.match(
        run.stderr,
        /will retry: Error: Injected lost recovery install reply/,
      );
    }
    const recovered = await okJson([
      "recover",
      id,
      "--yes",
      "--wait",
      "--timeout",
      "180",
    ]);
    assert.equal(recovered.job.kind, "recover");
    assert.equal(
      recovered.job.state,
      "complete",
      JSON.stringify(recovered.job),
    );
    const shown = await okJson(["repo", "show", id]);
    assert.deepEqual(
      Object.fromEntries(shown.refs.map((r) => [r.name, r.oid])),
      refs,
    );
    assert.equal((await okJson(["status", id])).jobs.recover.state, "complete");
    assert.match(
      (await ok(["rebuild-objects", id])).stdout,
      /^Rebuilt the object table: \d+ objects in 1 pack, 3 refs verified\.$/m,
    );
    await fails(["rebuild-objects", "missing-repo-cli"], 1, "not_found");
    await fails(["restore", "status", id, "no-such-operation"], 1, "not_found");
  });

  await check("CLI: secrets appear only in one-time token output", async () => {
    assert.ok(runs.length > 50, `Only ${runs.length} CLI runs`);
    for (const run of runs) {
      const output = `${run.stdout}${run.stderr}`;
      assert.ok(!output.includes(token), `Admin token printed: ${run.args[0]}`);
      const printed = output.match(TOKEN) ?? [];
      const oneTime =
        run.args.includes("create") &&
        run.args.includes("token") &&
        !run.args.includes("--keychain") &&
        run.code === 0;
      assert.ok(
        printed.length === 0 || (oneTime && printed.length === 1),
        `Unexpected token in output of litegit ${run.args.slice(0, 2).join(" ")}`,
      );
      if (printed[0]) assert.ok(revealed.has(printed[0]));
    }
  });
}
