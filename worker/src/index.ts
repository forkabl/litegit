import { initSync, Sha1Hasher } from "../../core/pkg/litegit_core.js";
import coreModule from "../../core/pkg/litegit_core_bg.wasm";

initSync({ module: coreModule });

export default {
  async fetch(request: Request): Promise<Response> {
    if (
      request.method !== "POST" ||
      new URL(request.url).pathname !== "/_diag/sha1"
    ) {
      return Response.json({ error: "Not found" }, { status: 404 });
    }

    const hasher = new Sha1Hasher();
    let bytes = 0;
    try {
      if (request.body) {
        for await (const chunk of request.body) {
          hasher.update(chunk);
          bytes += chunk.byteLength;
        }
      }
    } catch (error) {
      // finalize consumes the hasher; failed streams need explicit cleanup.
      hasher.free();
      throw error;
    }

    return Response.json({ sha1: hasher.finalize(), bytes });
  },
} satisfies ExportedHandler;
