import { AwsClient } from "aws4fetch";
import { StorageBudget, StorageCancelled } from "./s3-io";

export { StorageCancelled } from "./s3-io";
export class StorageFailure extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = "StorageFailure";
  }
}

export type StorageEnv = Pick<
  Env,
  | "S3_ENDPOINT"
  | "S3_REGION"
  | "S3_BUCKET"
  | "S3_ACCESS_KEY_ID"
  | "S3_SECRET_ACCESS_KEY"
>;

const PART_SIZE = 5 * 1024 * 1024;
// Part buffers: the one filling plus those in flight. Four keeps upload
// connections well under the Workers limit of six simultaneous connections.
const MAX_PART_BUFFERS = 4;

function xmlValue(xml: string, tag: string): string {
  const value = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml)?.[1];
  if (!value) throw new Error("Invalid S3 response");
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export class S3Client {
  private readonly aws: AwsClient;
  readonly budget = new StorageBudget();
  requests = 0;
  retries = 0;

  constructor(private readonly env: StorageEnv) {
    this.aws = new AwsClient({
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
      region: env.S3_REGION,
      service: "s3",
      // Initiation and completion must not be retried implicitly.
      retries: 0,
    });
  }

  private url(key: string, query: Record<string, string> = {}): URL {
    const url = new URL(this.env.S3_ENDPOINT);
    url.pathname = `${url.pathname.replace(/\/$/, "")}/${encodeURIComponent(this.env.S3_BUCKET)}/${key.split("/").map(encodeURIComponent).join("/")}`;
    url.search = new URLSearchParams(query).toString();
    return url;
  }

  /** A test seam for injecting transport failures before real signed S3 I/O. */
  protected send(request: Request): Promise<Response> {
    return fetch(request);
  }

  private lease(
    response: Response,
    release: () => void,
    signal: AbortSignal,
    cancelled: () => Error,
    stop: () => void,
  ): Response {
    if (!response.body) {
      stop();
      release();
      return response;
    }
    const reader = response.body.getReader();
    let live = true;
    let released = false;
    let control: ReadableStreamDefaultController<Uint8Array>;
    const done = () => {
      if (released) return;
      released = true;
      live = false;
      signal.removeEventListener("abort", cancel);
      stop();
      release();
    };
    const cancel = () => {
      if (!live) return;
      live = false;
      control.error(cancelled());
      void reader
        .cancel()
        .catch(() => {})
        .finally(done);
    };
    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          control = controller;
        },
        async pull(controller) {
          try {
            const next = await reader.read();
            if (!live) return;
            if (next.done) {
              done();
              controller.close();
            } else controller.enqueue(next.value);
          } catch {
            const active = live;
            done();
            if (active)
              controller.error(
                signal.aborted
                  ? cancelled()
                  : new StorageFailure("Storage response body failed", true),
              );
          }
        },
        async cancel(reason) {
          live = false;
          try {
            await reader.cancel(reason);
          } finally {
            done();
          }
        },
      },
      { highWaterMark: 0 },
    );
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  private async errorCode(response: Response): Promise<string> {
    const reader = response.body?.getReader();
    let text = "";
    try {
      while (reader && text.length < 4096) {
        const next = await reader.read();
        if (next.done) break;
        text += new TextDecoder().decode(
          next.value.subarray(0, 4096 - text.length),
        );
      }
      return text.match(/<Code>([^<]{1,100})<\/Code>/)?.[1] ?? "none";
    } finally {
      await reader?.cancel().catch(() => {});
      reader?.releaseLock();
    }
  }

  async request(
    method: string,
    key: string,
    query: Record<string, string> = {},
    init: RequestInit = {},
    timeout: "headers" | "total" = "headers",
  ): Promise<Response> {
    const deadline =
      timeout === "total" ? AbortSignal.timeout(25000) : undefined;
    const caller = init.signal ?? undefined;
    const signal =
      caller && deadline
        ? AbortSignal.any([caller, deadline])
        : (caller ?? deadline);
    const body = init.body;
    const replayable =
      body == null ||
      typeof body === "string" ||
      body instanceof ArrayBuffer ||
      ArrayBuffer.isView(body);
    const safe =
      ["GET", "HEAD", "DELETE"].includes(method) ||
      (method === "PUT" && replayable);
    const attempts = safe ? 3 : 1;
    let failure: StorageFailure | undefined;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (caller?.aborted) throw new StorageCancelled();
      if (deadline?.aborted)
        throw new StorageFailure("Storage operation deadline exceeded", true);
      const queuedAt = performance.now();
      // Header timers start after admission, never while waiting for our queue.
      const release = await this.budget.acquire(signal).catch((error) => {
        if (caller?.aborted) throw new StorageCancelled();
        if (deadline?.aborted)
          throw new StorageFailure("Storage operation deadline exceeded", true);
        throw error;
      });
      const started = performance.now();
      const controller = new AbortController();
      const requestSignal = signal
        ? AbortSignal.any([signal, controller.signal])
        : controller.signal;
      const timer = setTimeout(() => controller.abort(), 30000);
      let transferred = false;
      try {
        if (this.requests >= 8000 && method !== "DELETE")
          throw new StorageFailure("S3 request budget exceeded", false);
        this.requests++;
        const signed = await this.aws.sign(this.url(key, query), {
          ...init,
          method,
          redirect: "manual",
          signal: requestSignal,
        });
        const response = await this.send(signed);
        clearTimeout(timer);
        if ([408, 429, 500, 502, 503, 504].includes(response.status)) {
          const code = await this.errorCode(response);
          failure = new StorageFailure(
            `S3 ${method} failed: status ${response.status}, code ${code}`,
            true,
            response.status,
          );
          console.error(
            JSON.stringify({
              event: "s3-upstream-error",
              method,
              key,
              status: response.status,
              code,
              requestId: response.headers.get("x-amz-request-id"),
              ray: response.headers.get("cf-ray"),
              attempt,
              elapsedMs: performance.now() - started,
              queueMs: started - queuedAt,
              active: this.budget.active,
              queued: this.budget.queued,
            }),
          );
        } else {
          const leased = this.lease(
            response,
            release,
            requestSignal,
            () =>
              caller?.aborted
                ? new StorageCancelled()
                : new StorageFailure("Storage body deadline exceeded", true),
            () => controller.abort(),
          );
          transferred = true;
          return leased;
        }
      } catch (error) {
        if (caller?.aborted || error instanceof StorageCancelled)
          throw new StorageCancelled();
        if (error instanceof StorageFailure && !error.retryable) throw error;
        failure =
          error instanceof StorageFailure
            ? error
            : new StorageFailure(
                controller.signal.aborted
                  ? `S3 ${method} headers timed out`
                  : `S3 ${method} transport failed`,
                true,
              );
        console.error(
          JSON.stringify({
            event: "s3-transport-error",
            method,
            key,
            attempt,
            timeout: controller.signal.aborted,
            elapsedMs: performance.now() - started,
            queueMs: started - queuedAt,
            active: this.budget.active,
            queued: this.budget.queued,
          }),
        );
      } finally {
        clearTimeout(timer);
        if (!transferred) {
          controller.abort();
          release();
        }
      }
      if (attempt === attempts || deadline?.aborted) break;
      this.retries++;
      await new Promise<void>((resolve, reject) => {
        const stop = () => {
          clearTimeout(wait);
          signal?.removeEventListener("abort", stop);
          reject(
            caller?.aborted
              ? new StorageCancelled()
              : new StorageFailure("Storage operation deadline exceeded", true),
          );
        };
        const wait = setTimeout(
          () => {
            signal?.removeEventListener("abort", stop);
            resolve();
          },
          100 * 2 ** (attempt - 1) + Math.floor(Math.random() * 100),
        );
        signal?.addEventListener("abort", stop, { once: true });
        if (signal?.aborted) stop();
      });
    }
    throw failure ?? new StorageFailure("Storage request failed", true);
  }

  private async abort(key: string, uploadId: string): Promise<void> {
    try {
      const response = await this.request(
        "DELETE",
        key,
        { uploadId },
        {},
        "total",
      );
      await response.body?.cancel();
      if (!response.ok && response.status !== 404)
        throw new Error("Abort failed");
    } catch {
      console.error("S3 multipart abort failed");
    }
  }

  /** Streams `body` to `key`. Bodies under one part use PutObject; larger
   * ones upload 5 MiB parts with up to four part buffers (20 MiB), so at most
   * four part requests are in flight while the next part fills. Parts are
   * numbered in stream order; any failure stops reading, lets in-flight parts
   * settle, and schedules an abort. */
  async upload(
    key: string,
    body: ReadableStream<Uint8Array> | null,
    ctx: ExecutionContext,
  ) {
    let uploadId: string | undefined;
    const etags: string[] = [];
    const inFlight = new Map<number, Promise<void>>();
    const spare: Uint8Array[] = [];
    let allocated = 0;
    let failure: unknown;
    let bytes = 0;

    const take = async (): Promise<Uint8Array> => {
      while (!spare.length && allocated >= MAX_PART_BUFFERS && inFlight.size)
        await Promise.race(inFlight.values());
      if (failure) throw failure;
      const free = spare.pop();
      if (free) return free;
      allocated++;
      return new Uint8Array(PART_SIZE);
    };
    const initiate = async () => {
      const started = await this.request(
        "POST",
        key,
        { uploads: "" },
        {},
        "total",
      );
      if (!started.ok) {
        await started.body?.cancel();
        throw new Error("S3 initiation failed");
      }
      uploadId = xmlValue(await started.text(), "UploadId");
    };
    const startPart = (buffer: Uint8Array, length: number) => {
      const partNumber = etags.length + 1;
      if (partNumber > 10_000) throw new Error("S3 part limit exceeded");
      etags.push("");
      const index = partNumber - 1;
      const id = uploadId as string;
      const part = (async () => {
        try {
          const response = await this.request(
            "PUT",
            key,
            { uploadId: id, partNumber: String(partNumber) },
            { body: buffer.subarray(0, length) },
          );
          const etag = response.headers.get("etag");
          await response.body?.cancel();
          if (!response.ok || !etag) throw new Error("S3 part failed");
          etags[index] = etag;
        } catch (error) {
          failure ??= error;
        } finally {
          inFlight.delete(partNumber);
          spare.push(buffer);
        }
      })();
      inFlight.set(partNumber, part);
    };

    try {
      let buffer = await take();
      let used = 0;
      if (body) {
        for await (const chunk of body) {
          let offset = 0;
          while (offset < chunk.byteLength) {
            const length = Math.min(
              PART_SIZE - used,
              chunk.byteLength - offset,
            );
            buffer.set(chunk.subarray(offset, offset + length), used);
            offset += length;
            used += length;
            bytes += length;
            if (used === PART_SIZE) {
              if (!uploadId) await initiate();
              startPart(buffer, used);
              buffer = await take();
              used = 0;
            }
          }
        }
      }
      if (!uploadId) {
        // Empty and small streams need only PutObject, with no multipart state.
        const response = await this.request(
          "PUT",
          key,
          {},
          { body: buffer.subarray(0, used) },
        );
        await response.body?.cancel();
        if (!response.ok) throw new Error("S3 put failed");
        return { key, bytes, parts: 1 };
      }
      if (used > 0) startPart(buffer, used);
      await Promise.all(inFlight.values());
      if (failure) throw failure;
      const parts = etags.map(
        (etag, i) =>
          `<Part><PartNumber>${i + 1}</PartNumber><ETag>${escapeXml(etag)}</ETag></Part>`,
      );
      const completed = await this.request(
        "POST",
        key,
        { uploadId },
        {
          headers: { "Content-Type": "application/xml" },
          body: `<CompleteMultipartUpload>${parts.join("")}</CompleteMultipartUpload>`,
        },
        "total",
      );
      // S3 can return HTTP 200 with an Error XML body during completion.
      const result = await completed.text();
      if (
        !completed.ok ||
        !/<CompleteMultipartUploadResult[\s>]/.test(result) ||
        /<Error[\s>]/.test(result)
      ) {
        throw new Error("S3 completion failed");
      }
      return { key, bytes, parts: parts.length };
    } catch (error) {
      await Promise.allSettled(inFlight.values());
      if (uploadId) ctx.waitUntil(this.abort(key, uploadId));
      throw error;
    }
  }
}
