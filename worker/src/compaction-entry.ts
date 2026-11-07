import { WorkerEntrypoint } from "cloudflare:workers";
import { executeCompaction } from "./compaction";

// Resource admission only: no request data or I/O handles live globally.
let busy = false;
export class CompactionWorker extends WorkerEntrypoint<CompactionEnv> {
  async compact(repoId: string, jobId: string): Promise<string> {
    if (busy) return JSON.stringify({ busy: true });
    busy = true;
    try {
      // A DO RPC result has runtime-owned disposal hooks. Never forward that
      // object through another RPC: return only data, so this invocation ends
      // when the method returns rather than inheriting the caller's lifetime.
      return JSON.stringify(
        await executeCompaction(repoId, jobId, this.env, this.ctx),
      );
    } finally {
      busy = false;
    }
  }
}
export default {
  fetch() {
    return new Response(null, { status: 404 });
  },
};
