import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createGitHarness } from "./git.mjs";

// Opt-in large corpus run, using the self-contained, normalized Git history
// prepared by e2e:history. All storage is populated through receive-pack.
export async function readMemoryChecks(options) {
  const { check, target, runId } = options;
  await check(
    "ReadMemory: large Git history and compare in the Worker",
    async ({ skip }) => {
      const corpus = process.env.LITEGIT_READ_MEMORY_CORPUS;
      if (!corpus)
        return skip(
          "set LITEGIT_READ_MEMORY_CORPUS to e2e:history's git-large.git",
        );
      const h = await createGitHarness({ ...options, workName: "read-memory" });
      const db = join(h.work, "source.git");
      await h.git(["clone", "--bare", "--shared", "-q", resolve(corpus), db]);
      const git = (args, input) => h.gitText(args, { cwd: db, input });
      const head = await git(["rev-parse", "HEAD"]);
      const cache = resolve("core/target/e2e-read-memory", head);
      await mkdir(cache, { recursive: true });
      const parent = await git(["rev-parse", "HEAD^"]);
      const commits = (await git(["rev-list", head])).split("\n");
      const all = (await git(["rev-list", "--objects", head]))
        .split("\n")
        .map((line) => line.split(" ")[0]);
      assert.ok(
        commits.length >= 10_000 && all.length >= 80_000,
        "Use the full normalized Git corpus",
      );
      const id = h.repoId("read-memory");
      const remote = await h.createRepoOk(id);
      const empty = await git(
        ["hash-object", "-w", "-t", "tree", "--stdin"],
        "",
      );
      let previous = "0".repeat(40),
        parts = 0,
        bytes = 0;
      async function upload(ids) {
        const anchor = await git(
          ["hash-object", "-w", "-t", "commit", "--stdin"],
          `tree ${empty}\n${parts ? `parent ${previous}\n` : ""}author E2E <e2e@litegit.invalid> 1700000000 +0000\ncommitter E2E <e2e@litegit.invalid> 1700000000 +0000\n\nMemory corpus part ${parts}\n`,
        );
        const cacheKey = createHash("sha256")
          .update(JSON.stringify([previous, ids]))
          .digest("hex");
        const splitFile = join(cache, `${cacheKey}.split`);
        async function split() {
          assert.ok(ids.length > 1, "One object exceeds the ingest budget");
          await writeFile(splitFile, "split\n");
          const middle = Math.ceil(ids.length / 2);
          await upload(ids.slice(0, middle));
          await upload(ids.slice(middle));
        }
        try {
          await readFile(splitFile);
          return await split();
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        const packFile = join(cache, `${cacheKey}.pack`);
        let pack;
        try {
          pack = await readFile(packFile);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
          pack = (
            await h.git(
              [
                "pack-objects",
                "--stdout",
                "--window=32",
                "--depth=2",
                "--threads=1",
                "--no-reuse-delta",
              ],
              {
                cwd: db,
                input: [...ids, empty, anchor, ""].join("\n"),
              },
            )
          ).stdout;
          await writeFile(packFile, pack);
        }
        if (pack.length > 85 * 2 ** 20) return split();
        const result = await h.receivePack(
          remote,
          { old: previous, new: anchor, ref: "refs/heads/main" },
          pack,
        );
        if (
          !result.ok &&
          result.lines.some((line) =>
            line.includes("live base frontier exceeds cache arena"),
          )
        ) {
          return split();
        }
        assert.ok(result.ok, result.lines.join("\n"));
        previous = anchor;
        bytes += pack.length;
        parts++;
        console.log(
          `ReadMemory: imported part ${parts} (${(pack.length / 2 ** 20).toFixed(2)} MiB)`,
        );
      }
      // Small self-contained packs keep ingress under the edge limit. The anchor
      // refs remain valid while all real history objects are registered in the DO.
      for (let at = 0; at < all.length; at += 6000)
        await upload(all.slice(at, at + 6000));
      const header = Buffer.from("5041434b0000000200000000", "hex");
      const emptyPack = Buffer.concat([
        header,
        createHash("sha1").update(header).digest(),
      ]);
      assert.ok(
        (
          await h.receivePack(
            remote,
            { old: previous, new: head, ref: "refs/heads/main" },
            emptyPack,
          )
        ).ok,
      );
      const oldTree = await git(["rev-parse", `${head}~100^{tree}`]);
      const changeTime =
        Number(await git(["show", "-s", "--format=%ct", head])) + 1;
      const changed = await git(
        ["hash-object", "-w", "-t", "commit", "--stdin"],
        `tree ${oldTree}\nparent ${head}\nauthor E2E <e2e@litegit.invalid> ${changeTime} +0000\ncommitter E2E <e2e@litegit.invalid> ${changeTime} +0000\n\nRestore the tree from 100 first-parent commits ago\n`,
      );
      const changePack = (
        await h.git(["pack-objects", "--stdout"], {
          cwd: db,
          input: `${changed}\n`,
        })
      ).stdout;
      assert.ok(
        (
          await h.receivePack(
            remote,
            { old: head, new: changed, ref: "refs/heads/main" },
            changePack,
          )
        ).ok,
      );
      const rows = [];
      async function measured(name, path, params, verify) {
        const url = new URL(path, options.baseUrl);
        for (const [key, value] of Object.entries(params))
          url.searchParams.set(key, String(value));
        const start = performance.now();
        const response = await fetch(url, {
          headers: { Authorization: `Bearer ${options.token}` },
          signal: AbortSignal.any([
            options.signal,
            AbortSignal.timeout(90_000),
          ]),
          redirect: "error",
        });
        const value = await response.json();
        assert.equal(response.status, 200, `${name}: ${JSON.stringify(value)}`);
        const lookups = Number(
          response.headers.get("X-Litegit-Read-Lookup-Rpcs"),
        );
        assert.ok(
          lookups > 0 && lookups < 512,
          `${name}: ${lookups} location RPCs`,
        );
        const tracked = Number(
          response.headers.get("X-Litegit-Read-Tracked-Bytes"),
        );
        const wasm = Number(response.headers.get("X-Litegit-Read-Wasm-Bytes"));
        assert.ok(
          tracked > 0 && tracked <= 56 * 2 ** 20,
          `${name}: tracked ${tracked}`,
        );
        assert.ok(
          wasm > 0 && wasm <= 60 * 2 ** 20,
          `${name}: Wasm ${wasm}, require at least 4 MiB below 64 MiB`,
        );
        await verify(value, response);
        rows.push({
          operation: name,
          lookup_rpcs: lookups,
          ms: Math.round(performance.now() - start),
          tracked_mib: +(tracked / 2 ** 20).toFixed(2),
          wasm_mib: +(wasm / 2 ** 20).toFixed(2),
          margin_mib: +((64 * 2 ** 20 - wasm) / 2 ** 20).toFixed(2),
        });
        console.log(`ReadMemory: ${JSON.stringify(rows.at(-1))}`);
        return value;
      }
      const logPath = `/api/v1/repos/${id}/commits`;
      const first = await measured(
        "history, 100 commits",
        logPath,
        { rev: head, limit: 100 },
        (v, r) => {
          assert.deepEqual(
            v.commits.map((c) => c.oid),
            commits.slice(0, 100),
          );
          assert.ok(v.next_cursor?.startsWith("h1."));
          assert.equal(r.headers.get("Cache-Control"), "no-store");
        },
      );
      await measured(
        "history, hosted cursor",
        logPath,
        { rev: head, limit: 100, cursor: first.next_cursor },
        (v, r) => {
          assert.deepEqual(
            v.commits.map((c) => c.oid),
            commits.slice(100, 200),
          );
          assert.equal(r.headers.get("Cache-Control"), "no-store");
        },
      );
      for (const path of ["README.md", "Documentation", "missing"]) {
        const expected = (await git(["rev-list", head, "--", path]))
          .split("\n")
          .filter(Boolean);
        await measured(
          `history, path ${path}`,
          logPath,
          { rev: head, limit: 100, path },
          (v) => {
            assert.deepEqual(
              v.commits.map((c) => c.oid),
              expected.slice(0, v.commits.length),
            );
            assert.ok(
              v.commits.length > 0 ||
                v.next_cursor !== null ||
                expected.length === 0,
            );
          },
        );
      }
      for (const [name, base, tip] of [
        ["compare, parent", parent, head],
        ["compare, large tree change", head, changed],
        [
          "compare, real ancestor",
          await git(["rev-parse", `${head}~100`]),
          head,
        ],
      ]) {
        const counts = (
          await git(["rev-list", "--left-right", "--count", `${base}...${tip}`])
        )
          .split(/\s+/)
          .map(Number);
        const mergeBase = await git(["merge-base", base, tip]);
        await measured(
          name,
          `/api/v1/repos/${id}/compare`,
          { base, head: tip, patch: true },
          (v) => {
            assert.equal(v.merge_base, mergeBase);
            assert.equal(v.behind, counts[0]);
            assert.equal(v.ahead, counts[1]);
          },
        );
      }
      // A full-graph query exceeds the deliberately bounded host request
      // budget. It must fail as JSON, without exceeding the Wasm ceiling.
      const oversized = new URL(`/api/v1/repos/${id}/compare`, options.baseUrl);
      oversized.search = new URLSearchParams({
        base: commits.at(-1),
        head,
        patch: "false",
      });
      const start = performance.now();
      const rejected = await fetch(oversized, {
        headers: { Authorization: `Bearer ${options.token}` },
        signal: AbortSignal.any([options.signal, AbortSignal.timeout(90_000)]),
        redirect: "error",
      });
      const error = await rejected.json();
      assert.equal(rejected.status, 422, JSON.stringify(error));
      assert.equal(error.error, "too_large");
      assert.ok(
        [
          "max_storage_requests",
          "deadline_ms",
          "max_metadata_bytes",
          "max_memory_bytes",
          "max_work",
        ].includes(error.limit),
        JSON.stringify(error),
      );
      const wasm = Number(rejected.headers.get("X-Litegit-Read-Wasm-Bytes"));
      assert.ok(
        wasm > 0 && wasm <= 60 * 2 ** 20,
        `Rejected compare Wasm ${wasm}`,
      );
      rows.push({
        operation: "compare, full graph (bounded rejection)",
        status: 422,
        limit: error.limit,
        ms: Math.round(performance.now() - start),
        tracked_mib: null,
        wasm_mib: +(wasm / 2 ** 20).toFixed(2),
        margin_mib: +(64 - wasm / 2 ** 20).toFixed(2),
      });
      console.table(rows);
      const directory = resolve("worker/.wrangler/read-memory");
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, `${target}-${runId}.json`),
        `${JSON.stringify({ target, repo: id, commits: commits.length, objects: all.length, input_bytes: bytes, parts, rows }, null, 2)}\n`,
      );
    },
  );
}
