import { AwsClient } from "aws4fetch";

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

  async request(
    method: string,
    key: string,
    query: Record<string, string> = {},
    init: RequestInit = {},
    timeout: "headers" | "total" = "headers",
  ): Promise<Response> {
    const controller = new AbortController();
    const timer =
      timeout === "headers"
        ? setTimeout(() => controller.abort(), 30_000)
        : undefined;
    try {
      return await this.aws.fetch(this.url(key, query), {
        ...init,
        method,
        // Never forward signed credentials to a redirect target.
        redirect: "manual",
        signal:
          timeout === "headers"
            ? controller.signal
            : AbortSignal.timeout(25_000),
      });
    } finally {
      // Streamed responses have no total deadline after headers arrive.
      if (timer !== undefined) clearTimeout(timer);
    }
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
    } catch {
      await Promise.allSettled(inFlight.values());
      if (uploadId) ctx.waitUntil(this.abort(key, uploadId));
      throw new Error("S3 upload failed");
    }
  }
}
