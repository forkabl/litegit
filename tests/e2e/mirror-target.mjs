import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";

/** An actual Git receive-pack, behind a streaming CGI adapter and Basic auth.
 * Controls are in-process only, never an HTTP administration endpoint. */
export async function mirrorTarget({
  scratch,
  token,
  signal,
  hostileErrors = true,
}) {
  const root = join(scratch, "mirror-target");
  await mkdir(join(root, "home", "hooks"), { recursive: true });
  const repo = join(root, "target.git");
  const env = {
    PATH: process.env.PATH,
    HOME: join(root, "home"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_PROJECT_ROOT: root,
    GIT_HTTP_EXPORT_ALL: "1",
    LC_ALL: "C",
  };
  const children = new Set();
  async function git(args) {
    return new Promise((resolve, reject) => {
      const child = spawn(
        "git",
        ["-c", `core.hooksPath=${join(root, "home", "hooks")}`, ...args],
        { env, stdio: ["ignore", "pipe", "pipe"] },
      );
      const out = [],
        err = [];
      child.stdout.on("data", (b) => out.push(b));
      child.stderr.on("data", (b) => err.push(b));
      child.once("error", reject);
      child.once("close", (code) =>
        code === 0
          ? resolve(Buffer.concat(out).toString().trim())
          : reject(
              new Error(`Fixture git failed (${code}): ${Buffer.concat(err)}`),
            ),
      );
    });
  }
  await git(["init", "--bare", "-q", "-b", "main", repo]);
  for (const [key, value] of [
    ["http.receivepack", "true"],
    ["receive.denyNonFastForwards", "false"],
    ["receive.denyDeletes", "false"],
    ["receive.denyDeleteCurrent", "ignore"],
    ["receive.fsckObjects", "true"],
    ["gc.auto", "0"],
  ])
    await git(["-C", repo, "config", key, value]);
  let password = token,
    hold = false,
    held,
    rejectNext = false;
  let port;
  const stats = { pushes: 0, active: 0, maxActive: 0, chunked: 0 };
  const digest = (value) => createHash("sha256").update(value).digest();
  const server = createServer((request, response) => {
    const authorization = `Basic ${Buffer.from(`x-access-token:${password}`).toString("base64")}`;
    if (
      !timingSafeEqual(
        digest(request.headers.authorization ?? ""),
        digest(authorization),
      )
    ) {
      // Deliberately hostile error text verifies the Worker never relays it.
      response.writeHead(401, {
        "WWW-Authenticate": 'Basic realm="mirror-fixture"',
      });
      response.end(
        hostileErrors ? `Rejected credential: ${token}` : "Unauthorized",
      );
      request.resume();
      return;
    }
    const url = new URL(request.url, "http://fixture.invalid");
    if (
      !/^\/target\.git\/(info\/refs|git-receive-pack|git-upload-pack)$/.test(
        url.pathname,
      )
    ) {
      response.writeHead(404);
      response.end();
      request.resume();
      return;
    }
    const receiving = url.pathname.endsWith("/git-receive-pack");
    const holding = receiving && hold;
    if (holding) hold = false;
    if (receiving && rejectNext) {
      rejectNext = false;
      response.writeHead(503);
      response.end(hostileErrors ? token : "Temporarily unavailable");
      request.resume();
      return;
    }
    if (receiving) {
      stats.pushes++;
      stats.active++;
      stats.maxActive = Math.max(stats.maxActive, stats.active);
      if (
        !request.headers["content-length"] &&
        request.headers["transfer-encoding"] === "chunked"
      )
        stats.chunked++;
    }
    const child = spawn("git", ["http-backend"], {
      env: {
        ...env,
        REQUEST_METHOD: request.method,
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: request.headers["content-type"] ?? "",
        ...(request.headers["content-length"]
          ? { CONTENT_LENGTH: request.headers["content-length"] }
          : {}),
        REMOTE_USER: "x-access-token",
        REMOTE_ADDR: "127.0.0.1",
        SERVER_PROTOCOL: "HTTP/1.1",
      },
      stdio: ["pipe", "pipe", "ignore"],
    });
    children.add(child);
    let headers = Buffer.alloc(0),
      sentHeaders = false;
    const heldChunks = [];
    let heldBytes = 0;
    const fail = () => {
      child.kill("SIGKILL");
      response.destroy();
    };
    const write = (bytes) => {
      if (holding) {
        heldBytes += bytes.length;
        if (heldBytes > 2 * 1024 * 1024) {
          fail();
          return;
        }
        heldChunks.push(bytes);
      } else if (!response.write(bytes)) child.stdout.pause();
    };
    response.on("drain", () => child.stdout.resume());
    child.stdout.on("data", (chunk) => {
      if (sentHeaders) {
        write(chunk);
        return;
      }
      headers = Buffer.concat([headers, chunk]);
      const end = headers.indexOf("\r\n\r\n");
      if (end === -1) {
        if (headers.length > 32 * 1024) fail();
        return;
      }
      const lines = headers.subarray(0, end).toString("latin1").split("\r\n");
      let status = 200;
      const mapped = {};
      for (const line of lines) {
        const colon = line.indexOf(":");
        if (colon < 1) {
          fail();
          return;
        }
        const key = line.slice(0, colon).toLowerCase(),
          value = line.slice(colon + 1).trim();
        if (key === "status") status = Number.parseInt(value, 10);
        else mapped[key] = value;
      }
      response.writeHead(status, mapped);
      sentHeaders = true;
      write(headers.subarray(end + 4));
      headers = Buffer.alloc(0);
    });
    child.stdin.on("error", () => {});
    child.on("error", fail);
    child.on("close", (code) => {
      children.delete(child);
      if (code !== 0 || !sentHeaders) {
        fail();
        return;
      }
      if (holding)
        held = () => {
          response.end(Buffer.concat(heldChunks));
          held = undefined;
        };
      else response.end();
    });
    response.once("close", () => {
      if (receiving) stats.active--;
      if (!child.killed && child.exitCode === null) child.kill("SIGKILL");
    });
    request.once("aborted", fail);
    request.pipe(child.stdin);
  });
  async function start() {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port ?? 0, "127.0.0.1", resolve);
    });
    port = server.address().port;
  }
  async function stop() {
    held?.();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    for (const child of children) child.kill("SIGKILL");
  }
  await start();
  signal.addEventListener(
    "abort",
    () => {
      void stop();
    },
    { once: true },
  );
  return {
    url: `http://127.0.0.1:${port}/target.git`,
    repo,
    stats,
    start,
    stop,
    password(value) {
      password = value;
    },
    holdNext() {
      assert.equal(held, undefined);
      hold = true;
    },
    isHeld() {
      return !!held;
    },
    release() {
      held?.();
    },
    rejectNext() {
      rejectNext = true;
    },
    async refs() {
      return Object.fromEntries(
        (
          await git([
            "-C",
            repo,
            "for-each-ref",
            "--format=%(refname) %(objectname)",
          ])
        )
          .split("\n")
          .filter(Boolean)
          .map((line) => line.split(" ")),
      );
    },
    async fsck() {
      await git(["-C", repo, "fsck", "--full", "--strict"]);
    },
    git,
  };
}
