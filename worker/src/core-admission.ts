import { jsonError } from "./errors";

// Resource admission only, never request data or I/O handles. Existing writes
// retain their concurrency; the new analytical reader is exclusive with every
// public-Worker operation that can hold Wasm allocations. Private maintenance
// already has its own admission in a separate Worker/isolate.
let legacy = 0;
let analytical = false;
export async function withCore(
  request: Request,
  ctx: ExecutionContext,
  kind: "legacy" | "read",
  run: () => Promise<Response>,
): Promise<Response> {
  if (analytical || (kind === "read" && legacy > 0))
    return jsonError(
      503,
      "core_busy",
      "Git processing is busy; retry the request",
      {
        "Retry-After": "1",
        "Cache-Control": "no-store",
        Vary: "Authorization",
      },
    );
  if (kind === "read") analytical = true;
  else legacy++;
  let live = true;
  const release = () => {
    if (!live) return;
    live = false;
    if (kind === "read") analytical = false;
    else legacy--;
  };
  try {
    const response = await run();
    if (!response.body) {
      release();
      return response;
    }
    const reader = response.body.getReader();
    let closing: Promise<void> | undefined;
    const close = () =>
      (closing ??= (async () => {
        try {
          await reader.cancel();
        } catch {
          /* A failed/cancelled source is already closed. */
        } finally {
          request.signal.removeEventListener("abort", aborted);
          release();
        }
      })());
    const aborted = () => ctx.waitUntil(close());
    request.signal.addEventListener("abort", aborted, { once: true });
    if (request.signal.aborted) aborted();
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            try {
              const { value, done } = await reader.read();
              if (done) {
                await close();
                controller.close();
              } else controller.enqueue(value);
            } catch (error) {
              await close();
              controller.error(error);
            }
          },
          cancel: close,
        },
        { highWaterMark: 0 },
      ),
      response,
    );
  } catch (error) {
    release();
    throw error;
  }
}
