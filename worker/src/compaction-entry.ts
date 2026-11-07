import { WorkerEntrypoint } from "cloudflare:workers";
import { executeCompaction } from "./compaction";

// Resource admission only: no request data or I/O handles live globally.
let busy = false;
export class CompactionWorker extends WorkerEntrypoint<CompactionEnv> {
  async compact(repoId: string, jobId: string) {
    if (busy) return { busy: true as const };
    busy = true;
    try {
      return await executeCompaction(repoId, jobId, this.env, this.ctx);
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
