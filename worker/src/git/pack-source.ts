import { initSync, PackGenerator } from "../../../core/pkg/litegit_core.js";
import coreModule from "../../../core/pkg/litegit_core_bg.wasm";
import { devHooksEnabled } from "../dev";
import { S3Client, type StorageEnv } from "../s3";
import type { PackSource } from "./pack";
import { PackReadHost, type Range, type Repo } from "./pack-read-host";
import { PackGenerationError } from "./types";

initSync({ module: coreModule });

type Event =
  | { kind: "lookup"; oids: string[] }
  | { kind: "ranges"; ranges: Range[] }
  | { kind: "chunk"; length: number }
  | { kind: "done"; summary: Record<string, number | string> };
export class S3PackSource implements PackSource {
  private readonly s3: S3Client;
  constructor(
    private readonly repoId: string,
    private readonly env: Env,
    private readonly repo: Repo,
  ) {
    this.s3 = new S3Client(env);
  }
  async fullClone(
    wants: readonly string[],
  ): Promise<ReadableStream<Uint8Array> | null> {
    try {
      if (
        devHooksEnabled(this.env) &&
        (await this.repo.takeFault("compact_clone_lookup"))
      )
        throw new Error("Injected clone lookup failure");
      const candidate = await this.repo.clonePack([...wants]);
      if (!candidate) return null;
      const fault =
        devHooksEnabled(this.env) &&
        (await this.repo.takeFault("compact_clone_get"));
      const response = await this.s3.request(
        "GET",
        candidate.key + (fault ? ".missing" : ""),
      );
      if (
        response.status !== 200 ||
        !response.body ||
        Number(response.headers.get("content-length")) !== candidate.size
      ) {
        await response.body?.cancel();
        throw new Error("Stored clone pack unavailable");
      }
      return response.body;
    } catch {
      console.error(
        JSON.stringify({ event: "clone-pack-fallback", repoId: this.repoId }),
      );
      return null;
    }
  }
  async generate(
    wants: readonly string[],
    haves: readonly string[],
  ): Promise<ReadableStream<Uint8Array>> {
    const count = await this.repo.packReadObjectCount();
    const host = new PackReadHost(this.repoId, this.env, this.repo, {
      s3: this.s3,
    });
    let generator: PackGenerator;
    try {
      generator = new PackGenerator(
        JSON.stringify(wants),
        JSON.stringify(haves),
        JSON.stringify({
          max_compressed_bytes: 2 ** 31 - 1,
          max_objects: Math.min(
            100000,
            Math.max(count, wants.length + haves.length, 1),
          ),
        }),
      );
    } catch {
      await host.close();
      throw new PackGenerationError("cannot initialize pack generator");
    }
    const hostRepoId = this.repoId;
    let live = true;
    const release = async () => {
      if (live) {
        live = false;
        generator.free();
        await host.close();
      }
    };
    return new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            while (live) {
              const event: Event = JSON.parse(generator.next_event());
              if (event.kind === "lookup") {
                const rows = await host.lookup(event.oids);
                if (!live) return;
                generator.provide_lookup(rows);
              } else if (event.kind === "ranges") {
                const bytes = await host.ranges(event.ranges);
                if (!live) return;
                generator.provide_ranges(bytes);
              } else if (event.kind === "chunk") {
                const chunk = generator.take_chunk();
                if (chunk.length !== event.length || chunk.length > 1024 * 1024)
                  throw new PackGenerationError("invalid pack output chunk");
                controller.enqueue(chunk);
                return;
              } else if (event.kind === "done") {
                controller.close();
                await release();
                return;
              } else
                throw new PackGenerationError("unknown pack generator event");
            }
          } catch (error) {
            if (!live) return;
            let code = "Host";
            if (typeof error === "string") {
              try {
                code = String(JSON.parse(error).code);
              } catch {}
            }
            console.error(
              JSON.stringify({
                event: "pack-generation-failed",
                repoId: hostRepoId,
                code,
                message:
                  error instanceof Error
                    ? error.message
                    : String(error).slice(0, 200),
              }),
            );
            await release();
            controller.error(new PackGenerationError("pack generation failed"));
          }
        },
        async cancel() {
          await release();
        },
      },
      { highWaterMark: 0 },
    );
  }
}

/** Counts the reachable closure without reading or inflating blob payloads.
 * Only used before marking a stored pack eligible for the clone fast path. */
export async function reachableObjectCount(
  repoId: string,
  env: StorageEnv,
  repo: Repo,
  tips: readonly string[],
  requestBudget: number,
  s3?: S3Client,
): Promise<{ objects: number; s3Requests: number; s3ReadBytes: number }> {
  const count = await repo.packReadObjectCount();
  const host = new PackReadHost(repoId, env, repo, {
    requestBudget,
    ...(s3 ? { s3 } : {}),
    concurrency: 2,
    cacheBytes: 4 * 1024 * 1024,
  });
  const generator = new PackGenerator(
    JSON.stringify(tips),
    "[]",
    JSON.stringify({
      max_objects: Math.min(100000, Math.max(count, tips.length, 1)),
      max_compressed_bytes: 2 ** 31 - 1,
      max_memory_bytes: 32 * 1024 * 1024,
      max_metadata_bytes: 16 * 1024 * 1024,
    }),
    true,
  );
  try {
    for (;;) {
      const event: Event = JSON.parse(generator.next_event());
      if (event.kind === "lookup")
        generator.provide_lookup(await host.lookup(event.oids));
      else if (event.kind === "ranges")
        generator.provide_ranges(await host.ranges(event.ranges));
      else if (event.kind === "done")
        return {
          objects: Number(event.summary.objects),
          s3Requests: host.s3Requests,
          s3ReadBytes: host.s3ReadBytes,
        };
      else throw new PackGenerationError("Unexpected count-only output");
    }
  } finally {
    generator.free();
    await host.close();
  }
}
