import { initSync, PackGenerator } from "../../../core/pkg/litegit_core.js";
import coreModule from "../../../core/pkg/litegit_core_bg.wasm";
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
  constructor(
    private readonly repoId: string,
    private readonly env: Env,
    private readonly repo: Repo,
  ) {}
  async generate(
    wants: readonly string[],
    haves: readonly string[],
  ): Promise<ReadableStream<Uint8Array>> {
    const count = await this.repo.packReadObjectCount();
    const host = new PackReadHost(this.repoId, this.env, this.repo);
    let generator: PackGenerator;
    try {
      generator = new PackGenerator(
        JSON.stringify(wants),
        JSON.stringify(haves),
        JSON.stringify({
          max_objects: Math.min(
            100000,
            Math.max(count, wants.length + haves.length, 1),
          ),
        }),
      );
    } catch {
      host.close();
      throw new PackGenerationError("cannot initialize pack generator");
    }
    const hostRepoId = this.repoId;
    let live = true;
    const release = () => {
      if (live) {
        live = false;
        generator.free();
        host.close();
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
                release();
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
              }),
            );
            release();
            controller.error(new PackGenerationError("pack generation failed"));
          }
        },
        cancel() {
          release();
        },
      },
      { highWaterMark: 0 },
    );
  }
}
