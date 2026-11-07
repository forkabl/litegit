import { PackReadHost } from "./git/pack-read-host";
import { S3Client, StorageCancelled, StorageFailure } from "./s3";

class FaultClient extends S3Client {
  getFaults = 2;
  putFaults = 1;
  postCalls = 0;
  protected override send(request: Request): Promise<Response> {
    if (request.method === "PUT" && this.putFaults-- > 0)
      return Promise.resolve(
        new Response("<Error><Code>InjectedInternalError</Code></Error>", {
          status: 500,
        }),
      );
    if (request.method === "POST") {
      this.postCalls++;
      return Promise.resolve(
        new Response("<Error><Code>InjectedInternalError</Code></Error>", {
          status: 500,
        }),
      );
    }
    if (request.method === "GET" && this.getFaults > 0) {
      const n = this.getFaults--;
      return n === 2
        ? Promise.resolve(
            new Response("<Error><Code>InjectedInternalError</Code></Error>", {
              status: 500,
            }),
          )
        : Promise.reject(
            new DOMException("Injected transport interruption", "AbortError"),
          );
    }
    return super.send(request);
  }
}
class SlowClient extends S3Client {
  protected override send(request: Request): Promise<Response> {
    return new Promise((_, reject) => {
      if (request.signal.aborted) reject(new StorageCancelled());
      else
        request.signal.addEventListener(
          "abort",
          () => reject(new StorageCancelled()),
          { once: true },
        );
    });
  }
}
const ensure = (condition: unknown, message: string) => {
  if (!condition) throw new Error(message);
};
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 30));

/** Admin/dev-only end-to-end probe: real signed storage plus controlled faults. */
export async function storageProbe(prefix: string, env: Env) {
  if (!/^e2e\/[A-Za-z0-9._~-]+\/$/.test(prefix))
    return new Response(null, { status: 400 });
  const s3 = new FaultClient(env);
  const key = `${prefix}io-probe.bin`;
  const held: Response[] = [];
  try {
    const put = await s3.request(
      "PUT",
      key,
      {},
      { body: new Uint8Array(1024).fill(42) },
    );
    ensure(put.ok, "probe PUT failed");
    await put.body?.cancel();
    const before = s3.requests;
    const recovered = await s3.request("GET", key);
    const bytes = new Uint8Array(await recovered.arrayBuffer());
    ensure(
      bytes.length === 1024 && bytes.every((b) => b === 42),
      "retry changed response bytes",
    );
    ensure(
      s3.requests - before >= 3 && s3.retries >= 2,
      "transient GET did not retry",
    );
    let postRejected = false;
    try {
      await s3.request("POST", key, { uploads: "" });
    } catch (error) {
      postRejected = error instanceof StorageFailure;
    }
    ensure(postRejected && s3.postCalls === 1, "multipart POST was replayed");
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        held.push(await s3.request("GET", key));
      }),
    );
    ensure(s3.budget.active === 4, "body-owning leases were released early");
    const abort = new AbortController();
    const queued = s3.request("GET", key, {}, { signal: abort.signal }).then(
      () => false,
      (error) => error instanceof StorageCancelled,
    );
    await pause();
    ensure(s3.budget.queued === 1, "request bypassed shared budget");
    abort.abort();
    ensure(await queued, "queue cancellation became a storage failure");
    ensure(s3.budget.queued === 0, "cancelled queue entry remained");
    const waiting = s3.request("GET", key);
    await pause();
    ensure(s3.budget.queued === 1, "fifth request was not queued");
    await held.shift()?.body?.cancel();
    held.push(await waiting);
    for (const response of held) await response.body?.cancel();
    held.length = 0;
    ensure(
      s3.budget.active === 0 && s3.budget.queued === 0,
      "response bodies leaked leases",
    );
    const slow = new SlowClient(env);
    const repoId = `e2e-io-${crypto.randomUUID()}`;
    const host = new PackReadHost(
      repoId,
      env,
      env.REPOSITORIES.getByName(repoId),
      { s3: slow },
    );
    host.addPack("probe", 32);
    const read = host
      .ranges([{ pack_id: "probe", offset: 0, length: 32 }])
      .then(
        () => false,
        (error) => error instanceof StorageCancelled,
      );
    await host.close();
    ensure(await read, "host close was reported as a failed range");
    ensure(
      slow.budget.active === 0 && slow.budget.queued === 0,
      "host close outlived its I/O",
    );
    return Response.json({
      peak: s3.budget.peak,
      active: s3.budget.active,
      queued: s3.budget.queued,
      attempts: s3.requests,
      retries: s3.retries,
      postCalls: s3.postCalls,
      closed: true,
    });
  } finally {
    await Promise.allSettled(held.map((r) => r.body?.cancel()));
    const removed = await s3.request("DELETE", key, {}, {}, "total");
    await removed.body?.cancel();
  }
}
