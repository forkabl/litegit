import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

async function fetchAuthenticated(request: Request) {
  request.headers.set(
    "Authorization",
    "Bearer test-admin-token-with-at-least-32-bytes",
  );
  return worker.fetch(
    request,
    { ...env, ADMIN_TOKEN: "test-admin-token-with-at-least-32-bytes" },
    createExecutionContext(),
  );
}

const url = "https://litegit.test/_diag/sha1";

describe("POST /_diag/sha1", () => {
  it("hashes an empty request", async () => {
    const response = await fetchAuthenticated(
      new Request(url, { method: "POST" }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual({
      sha1: "da39a3ee5e6b4b0d3255bfef95601890afd80709",
      bytes: 0,
    });
  });

  it("hashes a known vector", async () => {
    const response = await fetchAuthenticated(
      new Request(url, { method: "POST", body: "abc" }),
    );
    expect(await response.json()).toEqual({
      sha1: "a9993e364706816aba3e25717850c26c9cd0d89d",
      bytes: 3,
    });
  });

  it("hashes a million bytes arriving in uneven chunks", async () => {
    let remaining = 1_000_000;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const size = Math.min(remaining, 4093);
        if (size === 0) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(size).fill(97));
        remaining -= size;
      },
    });
    const response = await fetchAuthenticated(
      new Request(url, { method: "POST", body }),
    );
    expect(await response.json()).toEqual({
      sha1: "34aa973cd4c4daa4f61eeb2bdbad27316534016f",
      bytes: 1_000_000,
    });
  });

  it("keeps concurrent binary streams independent", async () => {
    await Promise.all(
      [0, 13, 255].map(async (seed) => {
        const input = Uint8Array.from(
          { length: 1025 },
          (_, i) => (i + seed) % 256,
        );
        const digest = new Uint8Array(
          await crypto.subtle.digest("SHA-1", input),
        );
        const expected = Array.from(digest, (b) =>
          b.toString(16).padStart(2, "0"),
        ).join("");
        let offset = 0;
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            await Promise.resolve();
            if (offset >= input.length) {
              controller.close();
              return;
            }
            controller.enqueue(input.slice(offset, offset + 63));
            offset += 63;
          },
        });
        const response = await fetchAuthenticated(
          new Request(url, { method: "POST", body }),
        );
        expect(await response.json()).toEqual({ sha1: expected, bytes: 1025 });
      }),
    );
  });

  it("rejects a failed stream instead of returning a partial digest", async () => {
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) {
          controller.error(new Error("Upload interrupted"));
          return;
        }
        controller.enqueue(new Uint8Array([1, 2, 3]));
        sent = true;
      },
    });
    await expect(
      fetchAuthenticated(new Request(url, { method: "POST", body })),
    ).rejects.toThrow("Upload interrupted");
  });
});

it.each([
  ["GET", "/_diag/sha1", 405],
  ["POST", "/missing", 404],
  ["POST", "/_diag/sha1/", 404],
])("returns JSON for %s %s", async (method, pathname, status) => {
  const response = await fetchAuthenticated(
    new Request(`https://litegit.test${pathname}`, { method }),
  );
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({
    error: status === 405 ? "Method not allowed" : "Not found",
  });
});
