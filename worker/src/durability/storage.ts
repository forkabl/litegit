import type { S3Client } from "../s3";
import type { ListedObject } from "./types";

export async function checked(response: Response, absent = false) {
  if (!response.ok && !(absent && response.status === 404)) {
    await response.body?.cancel();
    throw new Error(`Durability storage status ${response.status}`);
  }
  return response;
}
export async function readBounded(
  response: Response,
  limit = 4 * 1024 * 1024,
): Promise<string> {
  await checked(response);
  const reader = response.body?.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    if (reader)
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) throw new Error("Durability metadata too large");
        parts.push(value);
      }
  } finally {
    await reader?.cancel().catch(() => {});
    reader?.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const p of parts) {
    bytes.set(p, offset);
    offset += p.length;
  }
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    bytes,
  );
}
function decode(xml: string) {
  return xml
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}
function value(xml: string, tag: string) {
  return decode(new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml)?.[1] ?? "");
}
export async function list(s3: S3Client, prefix: string, cursor = "") {
  const query: Record<string, string> = {
    "list-type": "2",
    prefix,
    "max-keys": "512",
  };
  if (cursor) query["continuation-token"] = cursor;
  const xml = await readBounded(await s3.request("GET", "", query));
  if (!xml.includes("<ListBucketResult"))
    throw new Error("Invalid bucket listing");
  const objects: ListedObject[] = [];
  for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const entry = match[1] ?? "";
    const key = value(entry, "Key");
    const modified = Date.parse(value(entry, "LastModified"));
    const size = Number(value(entry, "Size"));
    if (
      !key.startsWith(prefix) ||
      !Number.isFinite(modified) ||
      !Number.isSafeInteger(size) ||
      size < 0
    )
      throw new Error("Invalid listed object");
    objects.push({ key, modified, size });
  }
  const next = value(xml, "NextContinuationToken");
  if (value(xml, "IsTruncated") === "true" && !next)
    throw new Error("Incomplete bucket listing");
  return { objects, next };
}
export async function remove(s3: S3Client, key: string) {
  const response = await checked(await s3.request("DELETE", key), true);
  await response.body?.cancel();
}
