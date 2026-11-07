import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export async function verifyObjectAccess({
  root,
  artifacts,
  command,
  git,
  text,
  stored,
  prepared,
  author,
}) {
  let checks = 0;
  const rows = [];
  const native = join(root, "core/target/release/read-objects");
  const jsonLines = (output) =>
    output
      .trim()
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map(JSON.parse);
  async function run(runtime, args) {
    return runtime === "native"
      ? command(native, args, { allowFailure: true })
      : command(
          process.execPath,
          ["tests/e2e/read-objects-host.mjs", ...args],
          { allowFailure: true },
        );
  }
  async function objects(name, source, directory, oids) {
    const expected = [];
    for (const [i, oid] of oids.entries()) {
      const type = await text(source, ["cat-file", "-t", oid]);
      const file = join(artifacts, `${name}.expected-${i}.bin`);
      await git(source, ["cat-file", type, oid], { output: file });
      expected.push({ oid, type, bytes: await readFile(file) });
    }
    for (const runtime of ["native", "wasm"]) {
      const output = join(artifacts, `${name}.${runtime}.objects`);
      const result = await run(runtime, [
        "objects",
        directory,
        output,
        JSON.stringify(oids),
      ]);
      assert.equal(result.code, 0, `${name}/${runtime}: ${result.stderr}`);
      const events = jsonLines(result.stdout);
      const found = events.filter((event) => event.kind === "object");
      assert.equal(found.length, oids.length);
      for (const [i, object] of found.entries()) {
        assert.equal(object.oid, expected[i].oid);
        assert.equal(object.type, expected[i].type);
        assert.equal(object.size, expected[i].bytes.length);
        assert.deepEqual(
          await readFile(join(output, `${i}.bin`)),
          expected[i].bytes,
          `${name}/${runtime}/${object.oid}: bytes differ from cat-file`,
        );
      }
      const summary = events.at(-1).summary;
      assert.equal(summary.objects, oids.length);
      assert.ok(summary.peak_tracked_memory <= 56 * 1024 * 1024);
      if (runtime === "wasm")
        assert.ok(summary.peak_wasm_memory <= 64 * 1024 * 1024);
      rows.push({ name, runtime, objects: found.length, ...summary });
      checks++;
    }
    console.log(`PASS ObjectReader ${name}: native + Wasm match git cat-file`);
  }
  async function paths(name, source, directory, commit, names) {
    for (const [i, path] of names.entries()) {
      const reference = (
        await git(source, [
          "--literal-pathspecs",
          "ls-tree",
          "-z",
          commit,
          "--",
          path,
        ])
      ).stdout;
      const [mode, type, oid] = reference.split("\t")[0].split(" ");
      assert.equal(type, "blob");
      for (const runtime of ["native", "wasm"]) {
        const result = await run(runtime, ["path", directory, commit, path]);
        assert.equal(
          result.code,
          0,
          `${name}/${runtime}/${path}: ${result.stderr}`,
        );
        const value = jsonLines(result.stdout).at(-1);
        assert.equal(value.oid, oid);
        assert.equal(value.mode, mode);
        assert.equal(
          value.summary.blob_inflations,
          0,
          "Path lookup must not inflate the leaf blob",
        );
        assert.ok(value.summary.peak_tracked_memory <= 56 * 1024 * 1024);
        checks++;
        rows.push({ name: `${name}-path-${i}`, runtime, ...value.summary });
      }
    }
    console.log(
      `PASS PathLookup ${name}: ${names.length} paths match git ls-tree in native + Wasm`,
    );
  }
  for (const corpus of prepared) {
    const table = JSON.parse(
      await readFile(join(corpus.directory, "objects.json"), "utf8"),
    );
    const selected = new Set();
    for (const type of ["commit", "tree", "blob", "tag"]) {
      for (const [oid] of Object.entries(table)
        .filter(([, entry]) => entry.type === type)
        .slice(0, 2))
        selected.add(oid);
    }
    for (const filename of await readdir(corpus.directory)) {
      if (!filename.endsWith(".idx")) continue;
      const listing = await command("git", [
        "verify-pack",
        "-v",
        join(corpus.directory, filename),
      ]);
      for (const type of ["blob", "tree", "commit"]) {
        const line = listing.stdout.split("\n").find((line) => {
          const fields = line.trim().split(/\s+/);
          return (
            /^[0-9a-f]{40}$/.test(fields[0]) &&
            fields[1] === type &&
            fields.length === 7
          );
        });
        if (line) selected.add(line.split(" ")[0]);
      }
    }
    const oids = [...selected];
    if (oids.length) oids.push(oids[0]); // Repeated requests must retain request order.
    await objects(corpus.name, corpus.repo, corpus.directory, oids);
    const commit = await text(corpus.repo, [
      "rev-parse",
      `${corpus.sourceRefs.find((r) => r.name.startsWith("refs/heads/"))?.oid ?? corpus.sourceRefs[0].oid}^{commit}`,
    ]);
    const tree = (
      await git(corpus.repo, ["ls-tree", "-r", "-z", commit])
    ).stdout
      .split("\0")
      .filter(Boolean);
    const files = tree
      .filter((line) => line.split("\t")[0].includes(" blob "))
      .map((line) => line.slice(line.indexOf("\t") + 1));
    const chosen = [
      ...new Set(
        [
          files[0],
          files.find((file) => file.includes("/")),
          files.at(-1),
        ].filter(Boolean),
      ),
    ];
    await paths(corpus.name, corpus.repo, corpus.directory, commit, chosen);
  }
  await objects("empty-request", prepared[0].repo, prepared[0].directory, []);
  for (const name of ["ofs-chain", "forward-ref"]) {
    const directory = join(artifacts, `${name}-store`);
    const table = JSON.parse(
      await readFile(join(directory, "objects.json"), "utf8"),
    );
    await objects(
      name,
      join(artifacts, `${name}-source.git`),
      directory,
      Object.keys(table),
    );
  }
  const fixture = join(artifacts, "path-fixture.git");
  await command("git", ["init", "--bare", "-q", fixture]);
  const blob = (
    await git(fixture, ["hash-object", "-w", "--stdin"], {
      input: "file payload\n",
    })
  ).stdout.trim();
  const link = (
    await git(fixture, ["hash-object", "-w", "--stdin"], {
      input: "dir/run.sh",
    })
  ).stdout.trim();
  const nested = (
    await git(fixture, ["mktree"], {
      input: `100755 blob ${blob}\trun.sh\n100644 blob ${blob}\tspace and é.txt\n`,
    })
  ).stdout.trim();
  const tree = (
    await git(fixture, ["mktree", "--missing"], {
      input: `040000 tree ${nested}\tdir\n120000 blob ${link}\tlink\n160000 commit ${"f".repeat(40)}\tsubmodule\n`,
    })
  ).stdout.trim();
  const commit = (
    await git(fixture, ["-c", "commit.gpgSign=false", "commit-tree", tree], {
      input: "Path lookup fixture\n",
      env: author,
    })
  ).stdout.trim();
  await git(fixture, ["update-ref", "refs/heads/main", commit]);
  const directory = await stored("path-fixture", fixture, [commit]);
  await paths("path-fixture", fixture, directory, commit, [
    "dir/run.sh",
    "dir/space and é.txt",
    "link",
  ]);
  for (const [path, error] of [
    ["missing", "PathNotFound"],
    ["link/child", "PathNotFound"],
    ["dir", "NotBlob"],
    ["submodule", "NotBlob"],
    ["../file", "InvalidPath"],
    ["/dir/run.sh", "InvalidPath"],
  ]) {
    for (const runtime of ["native", "wasm"]) {
      const result = await run(runtime, ["path", directory, commit, path]);
      assert.equal(result.code, 1);
      assert.equal(jsonLines(result.stderr).at(-1).code, error);
      checks++;
    }
  }
  for (const runtime of ["native", "wasm"]) {
    const limited = await run(runtime, [
      "path",
      directory,
      commit,
      "link",
      JSON.stringify({ max_objects: 2 }),
    ]);
    assert.equal(limited.code, 1);
    assert.equal(jsonLines(limited.stderr).at(-1).code, "ObjectCountLimit");
    for (const wrongRoot of [blob, tree]) {
      const wrong = await run(runtime, ["path", directory, wrongRoot, "link"]);
      assert.equal(wrong.code, 1);
      assert.equal(jsonLines(wrong.stderr).at(-1).code, "InvalidObject");
      checks++;
    }
    checks++;
  }
  for (const [fault, code] of [
    ["missing", "MissingObject"],
    ["short", "HostRange"],
  ]) {
    for (const runtime of ["native", "wasm"]) {
      const result = await run(runtime, [
        "objects",
        directory,
        join(artifacts, `${fault}.${runtime}.objects`),
        JSON.stringify([commit]),
        "{}",
        fault,
      ]);
      assert.equal(result.code, 1);
      assert.equal(jsonLines(result.stderr).at(-1).code, code);
      checks++;
    }
  }
  console.log(`PASS ${checks} object/path E2E checks`);
  return { checks, rows };
}
