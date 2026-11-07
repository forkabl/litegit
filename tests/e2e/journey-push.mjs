import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

// Hold a real Git receive-pack request after a known byte count. Killing its
// process group then aborts the upstream request, locally or through the edge.
export async function interruptPush({
  baseUrl,
  repoId,
  source,
  git,
  env,
  signal,
  onPaused,
}) {
  const limit = 6 * 1024 * 1024;
  let forwarded = 0;
  let paused = false;
  let stopping = false;
  let child;
  let resolvePause, rejectPause;
  const reached = new Promise((resolve, reject) => {
    resolvePause = resolve;
    rejectPause = reject;
  });
  const upstreams = new Set();
  const server = createServer((incoming, outgoing) => {
    if (!incoming.url?.startsWith(`/${repoId}.git/`)) {
      outgoing.writeHead(404).end();
      return;
    }
    const target = new URL(incoming.url, baseUrl);
    // Git sends a short fixed-length authentication probe before its chunked
    // pack request. Forward the probe normally; hold only the actual upload.
    const receive =
      incoming.method === "POST" &&
      target.pathname.endsWith("/git-receive-pack") &&
      incoming.headers["transfer-encoding"]?.includes("chunked");
    const headers = { ...incoming.headers, host: target.host };
    for (const name of [
      "connection",
      "proxy-connection",
      "keep-alive",
      "transfer-encoding",
      "expect",
    ])
      delete headers[name];
    if (receive) delete headers["content-length"];
    const upstream = (
      target.protocol === "https:" ? httpsRequest : httpRequest
    )(
      target,
      {
        method: incoming.method,
        headers,
        signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
      },
      (response) => {
        outgoing.writeHead(response.statusCode, response.headers);
        response.pipe(outgoing);
      },
    );
    upstreams.add(upstream);
    upstream.on("close", () => upstreams.delete(upstream));
    upstream.on("error", (error) => {
      if (!stopping) rejectPause(error);
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    });
    incoming.on("aborted", () => upstream.destroy());
    incoming.on("error", () => upstream.destroy());
    outgoing.on("close", () => {
      if (!outgoing.writableFinished) upstream.destroy();
    });
    if (!receive) {
      incoming.pipe(upstream);
      return;
    }
    incoming.on("data", (chunk) => {
      const bytes = chunk.subarray(0, Math.max(0, limit - forwarded));
      forwarded += bytes.length;
      const ready = upstream.write(bytes);
      if (forwarded === limit) {
        incoming.pause();
        paused = true;
        resolvePause();
      } else if (!ready) {
        incoming.pause();
        upstream.once("drain", () => {
          if (!paused) incoming.resume();
        });
      }
    });
    incoming.on("end", () => {
      if (!paused) {
        rejectPause(new Error("Push body ended before the interruption point"));
        upstream.end();
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const url = `http://127.0.0.1:${server.address().port}/${repoId}.git`;
  const abort = () => rejectPause(signal.reason ?? new Error("Interrupted"));
  signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(
    () =>
      rejectPause(
        new Error(
          "Git did not reach the mid-upload interruption point within 45 seconds",
        ),
      ),
    45_000,
  );
  const push = git(
    [
      "-c",
      "http.postBuffer=65536",
      "-c",
      "http.version=HTTP/1.1",
      "push",
      "--progress",
      url,
      "main",
    ],
    {
      cwd: source,
      env: {
        ...env,
        NO_PROXY: "127.0.0.1,localhost",
        no_proxy: "127.0.0.1,localhost",
      },
      detached: true,
      allowFailure: true,
      allowSignal: true,
      onSpawn: (process) => {
        child = process;
      },
    },
  ).then(
    (result) => {
      if (!paused)
        rejectPause(
          new Error(
            `Git exited before the interruption point: ${result.stderr}`,
          ),
        );
      return { result };
    },
    (error) => {
      rejectPause(error);
      return { error };
    },
  );
  const kill = () => {
    if (child?.pid) {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
  };
  try {
    await reached;
    assert.equal(forwarded, limit);
    assert.equal(
      child.exitCode,
      null,
      "Git already exited before being killed",
    );
    await onPaused?.();
    stopping = true;
    kill();
    for (const upstream of upstreams) upstream.destroy();
    const outcome = await push;
    if (outcome.error) throw outcome.error;
    assert.notEqual(
      outcome.result.code,
      0,
      "Killed push unexpectedly succeeded",
    );
    return {
      forwarded_bytes: forwarded,
      signal: outcome.result.signal,
      git_exit: outcome.result.code,
    };
  } finally {
    stopping = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    kill();
    for (const upstream of upstreams) upstream.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await push;
  }
}
