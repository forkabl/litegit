import { withCore } from "../core-admission";
import { devHooksEnabled } from "../dev";
import { ObjectReadError } from "../git/object-reader";
import type { Repo } from "../git/pack-read-host";
import {
  boolean,
  HEX_OID,
  invalid,
  missing,
  pageLimit,
  path,
  query,
  ReadApiError,
  ReadContext,
  revision,
} from "./common";
import { runCore } from "./core";
import { decodeCursor, encodeCursor, invalidCursor } from "./cursors";
import { commit, tree } from "./objects";
import {
  type Comparison,
  DIFF_LIMITS,
  type LogPage,
  type MergeBase,
} from "./types";

export async function readApi(
  request: Request,
  ctx: ExecutionContext,
  env: Env,
  repoId: string,
  repo: Repo,
  operation: "commit" | "log" | "tree" | "compare" | "merge_base",
  generation: number,
  diagnostics: boolean,
  oid?: string,
): Promise<Response> {
  return withCore(request, ctx, "read", () =>
    performRead(
      request,
      env,
      repoId,
      repo,
      operation,
      generation,
      diagnostics && devHooksEnabled(env),
      oid,
    ),
  );
}

async function performRead(
  request: Request,
  env: Env,
  repoId: string,
  repo: Repo,
  operation: "commit" | "log" | "tree" | "compare" | "merge_base",
  generation: number,
  diagnostics: boolean,
  oid?: string,
): Promise<Response> {
  const context = new ReadContext(
    repo,
    repoId,
    env,
    request.signal,
    diagnostics,
  );
  try {
    if (!(await repo.getRefs())) return missing("Repository not found");
    const url = new URL(request.url);
    if (operation === "commit") {
      query(url, []);
      if (!oid || !HEX_OID.test(oid))
        return invalid("Expected a 40-hex object ID");
      const resolved = await context.resolve(oid);
      return context.response(await commit(context, resolved), true);
    }
    if (operation === "tree") {
      const q = query(url, ["rev", "path", "recursive"]);
      const rev = revision(q.get("rev")),
        directory = path(q.get("path")),
        recursive = boolean(q.get("recursive"));
      return context.response(
        await tree(context, await context.resolve(rev), directory, recursive),
        HEX_OID.test(rev),
      );
    }
    if (operation === "log") {
      const q = query(url, ["rev", "path", "limit", "cursor"]);
      const rev = revision(q.get("rev")),
        filter = path(q.get("path")),
        limit = pageLimit(q.get("limit"));
      const token = q.get("cursor");
      const binding = { repo: repoId, rev, path: filter };
      const continuation =
        token !== null
          ? await decodeCursor(repo, env.ADMIN_TOKEN, token, binding)
          : null;
      let resolved: string;
      try {
        resolved = await context.resolve(rev);
      } catch (error) {
        if (
          continuation &&
          ((error instanceof ReadApiError && error.status === 404) ||
            (error instanceof ObjectReadError &&
              error.code === "MissingObject"))
        )
          return invalidCursor();
        throw error;
      }
      if (continuation && continuation.resolved !== resolved)
        return invalidCursor();
      const page = await runCore<Omit<LogPage, "next_cursor">>(
        context,
        {
          op: "history",
          oid: resolved,
          repo: repoId,
          rev,
          limit,
          ...(filter ? { path: filter } : {}),
        },
        continuation?.state,
      );
      if (page.result.commits.length > limit)
        throw new Error("Invalid core page size");
      const next = page.cursor.length
        ? await encodeCursor(
            repo,
            env.ADMIN_TOKEN,
            generation,
            { ...binding, resolved },
            page.cursor,
          )
        : null;
      return context.response(
        { resolved, commits: page.result.commits, next_cursor: next },
        HEX_OID.test(rev) &&
          !token?.startsWith("h1.") &&
          !next?.startsWith("h1."),
      );
    }
    if (operation === "merge_base") {
      const q = query(url, ["a", "b"]);
      const a = revision(q.get("a")),
        b = revision(q.get("b"));
      const resolvedA = await context.resolve(a),
        resolvedB = await context.resolve(b);
      const answer = await runCore<MergeBase>(context, {
        op: "merge_base",
        a: resolvedA,
        b: resolvedB,
      });
      return context.response(
        { a: resolvedA, b: resolvedB, merge_base: answer.result.merge_base },
        HEX_OID.test(a) && HEX_OID.test(b),
      );
    }
    const q = query(url, ["base", "head", "path", "patch"]);
    const base = revision(q.get("base")),
      head = revision(q.get("head")),
      filter = path(q.get("path")),
      patch = boolean(q.get("patch"));
    const resolvedBase = await context.resolve(base),
      resolvedHead = await context.resolve(head);
    const answer = await runCore<Comparison>(context, {
      op: "compare",
      base: resolvedBase,
      head: resolvedHead,
      patch,
      ...(filter ? { path: filter } : {}),
    });
    const result = answer.result;
    let lines = 0,
      bytes = 0,
      omit = false;
    if (result.files.length > DIFF_LIMITS.listed_files) {
      result.files.length = DIFF_LIMITS.listed_files;
      result.truncated = true;
    }
    for (const [i, file] of result.files.entries()) {
      if (file.binary) {
        file.additions = 0;
        file.deletions = 0;
        delete file.patch;
      }
      lines += file.additions + file.deletions;
      const size =
        file.patch === undefined
          ? 0
          : new TextEncoder().encode(file.patch).length;
      if (
        i >= DIFF_LIMITS.files ||
        lines > DIFF_LIMITS.changed_lines ||
        size > DIFF_LIMITS.file_patch_bytes ||
        bytes + size > DIFF_LIMITS.patch_bytes
      ) {
        omit = true;
        result.truncated = true;
      }
      if (!patch || omit) delete file.patch;
      else bytes += size;
    }
    return context.response(
      {
        ...result,
        base: resolvedBase,
        head: resolvedHead,
        limits: { ...result.limits, ...DIFF_LIMITS },
      },
      HEX_OID.test(base) && HEX_OID.test(head),
    );
  } catch (error) {
    try {
      context.check();
    } catch (deadline) {
      return context.failure(deadline);
    }
    return context.failure(error);
  } finally {
    await context.close();
  }
}
