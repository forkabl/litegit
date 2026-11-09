import {
  inspect_history_cursor,
  ReadSession,
} from "../../../core/pkg/litegit_core.js";
import { coreError, type ObjectReadRequest } from "../git/object-reader";
import {
  READ_LIMITS,
  ReadApiError,
  type ReadContext,
  tooLarge,
} from "./common";
import { MAX_CURSOR_BYTES } from "./cursor-state";
import { invalidCursor } from "./cursors";
import { DIFF_LIMITS } from "./types";

export type CoreQuery =
  | {
      op: "history";
      oid: string;
      repo: string;
      rev: string;
      path?: string;
      limit: number;
    }
  | { op: "compare"; base: string; head: string; patch: boolean; path?: string }
  | { op: "merge_base"; a: string; b: string };
type Event<T> =
  | ObjectReadRequest
  | {
      kind: "done";
      result: T;
      cursor_size: number;
      summary: { peak_tracked_memory: number };
    };
export async function runCore<T>(
  context: ReadContext,
  query: CoreQuery,
  cursor?: Uint8Array,
): Promise<{ result: T; cursor: Uint8Array }> {
  let session: ReadSession | undefined;
  try {
    if (cursor && query.op === "history") {
      const binding: {
        repository: string;
        rev: string;
        path: string | null;
        resolved: string;
      } = JSON.parse(inspect_history_cursor(cursor));
      if (
        binding.repository !== query.repo ||
        binding.rev !== query.rev ||
        (binding.path ?? "") !== (query.path ?? "") ||
        binding.resolved !== query.oid
      )
        invalidCursor();
    }
    const objects = await context.repo.packReadObjectCount();
    session = new ReadSession(
      JSON.stringify(query),
      JSON.stringify({
        reader: {
          max_compressed_bytes: 2 ** 31 - 1,
          max_objects: Math.min(100000, Math.max(objects + 256, 256)),
          max_memory_bytes: 56 * 1024 * 1024,
          max_metadata_bytes: 16 * 1024 * 1024,
          base_cache_bytes: 4 * 1024 * 1024,
          max_expanded_bytes: READ_LIMITS.max_expanded_bytes,
        },
        page_work: 1000,
        max_commits: 50000,
        max_cursor_bytes: MAX_CURSOR_BYTES,
        // The core's defaults enforce DIFF_LIMITS. The HTTP layer checks its
        // result again below so a binding change cannot enlarge the response.
      }),
      cursor,
    );
    for (;;) {
      context.check();
      const json = session.next_event();
      context.check();
      if (json.length > READ_LIMITS.max_response_bytes)
        tooLarge("max_response_bytes");
      const event = JSON.parse(json) as Event<T>;
      if (event.kind === "done") {
        context.observeTracked(event.summary.peak_tracked_memory);
        if (
          !Number.isSafeInteger(event.cursor_size) ||
          event.cursor_size < 0 ||
          event.cursor_size > MAX_CURSOR_BYTES
        )
          tooLarge("max_cursor_bytes");
        const bytes = event.cursor_size
          ? session.take_cursor()
          : new Uint8Array();
        context.check();
        if (bytes.length !== event.cursor_size)
          throw new ReadApiError(
            502,
            "object_read_failed",
            "Invalid read-core cursor response",
          );
        return { result: event.result, cursor: bytes };
      }
      if (event.kind !== "lookup" && event.kind !== "ranges")
        throw new ReadApiError(
          502,
          "object_read_failed",
          "Invalid read-core event",
        );
      await context.store.answer(session, event);
    }
  } catch (error) {
    if (error instanceof ReadApiError) throw error;
    throw coreError(error);
  } finally {
    session?.free();
  }
}
export { DIFF_LIMITS };
