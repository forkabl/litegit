import { AwsClient } from "aws4fetch";

const PART_SIZE = 5 * 1024 * 1024;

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

  constructor(private readonly env: Env) {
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

  async upload(
    key: string,
    body: ReadableStream<Uint8Array> | null,
    ctx: ExecutionContext,
  ) {
    let uploadId: string | undefined;
    const parts: string[] = [];
    let bytes = 0;
    const buffer = new Uint8Array(PART_SIZE);
    let used = 0;

    const uploadPart = async () => {
      if (!uploadId) {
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
      }
      if (parts.length === 10_000) throw new Error("S3 part limit exceeded");
      const partNumber = parts.length + 1;
      const response = await this.request(
        "PUT",
        key,
        {
          uploadId,
          partNumber: String(partNumber),
        },
        { body: buffer.subarray(0, used) },
      );
      const etag = response.headers.get("etag");
      await response.body?.cancel();
      if (!response.ok || !etag) throw new Error("S3 part failed");
      parts.push(
        `<Part><PartNumber>${partNumber}</PartNumber><ETag>${escapeXml(etag)}</ETag></Part>`,
      );
      used = 0;
    };

    try {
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
            if (used === PART_SIZE) await uploadPart();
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
      if (used > 0) await uploadPart();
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
      if (uploadId) ctx.waitUntil(this.abort(key, uploadId));
      throw new Error("S3 upload failed");
    }
  }
}
