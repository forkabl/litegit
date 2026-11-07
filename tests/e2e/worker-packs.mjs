import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { deflateSync } from "node:zlib";

const artifacts = "core/target/e2e-core/run";
export async function preparePacks(command) {
  await command(process.execPath, [
    "tests/e2e/core.mjs",
    "--prepare-only",
    "--large",
  ]);
  const corpus = JSON.parse(await readFile(`${artifacts}/corpus.json`, "utf8"));
  assert.ok(corpus.some((item) => item.name === "git-v2.35.0..v2.52.0"));
  return corpus;
}
function typeSize(type, size) {
  const bytes = [];
  let first = (type << 4) | (size & 15);
  size = Math.floor(size / 16);
  while (size) {
    bytes.push(first | 128);
    first = size & 127;
    size = Math.floor(size / 128);
  }
  return Buffer.from([...bytes, first]);
}
function packed(entry) {
  const header = Buffer.from("5041434b0000000200000001", "hex");
  const body = Buffer.concat([header, entry]);
  return Buffer.concat([body, createHash("sha1").update(body).digest()]);
}

export async function packChecks({
  command,
  request,
  directS3,
  check,
  prefix,
  scratch,
  waitFor,
  s3Xml,
  xmlValues,
  corpus,
  target,
}) {
  const rows = [];
  for (const { name } of corpus) {
    await check(`Packs: ${name}`, async () => {
      const pack = `${artifacts}/${name}.pack`;
      const expected = `${scratch}/${name}.expected.idx`;
      await command("git", [
        "index-pack",
        "--index-version=2",
        "-o",
        expected,
        pack,
      ]);
      const reference = await readFile(expected);
      const start = performance.now();
      const response = await request(`/_diag/packs/${prefix}packs/${name}`, {
        method: "POST",
        body: createReadStream(pack),
        duplex: "half",
        headers: { "Content-Type": "application/x-git-packed-objects" },
      });
      const value = await response.json();
      assert.equal(response.status, 200, `${name}: ${JSON.stringify(value)}`);
      assert.equal(value.objects, reference.readUInt32BE(1028));
      assert.equal(
        value.packChecksum,
        reference.subarray(-40, -20).toString("hex"),
      );
      assert.equal(value.packBytes, (await stat(pack)).size);
      assert.ok(value.packKey.startsWith(`${prefix}packs/${name}/`));
      assert.equal(value.idxKey, `${value.packKey.slice(0, -5)}.idx`);
      assert.ok(value.s3Requests > 0 && value.s3Requests <= 8000);
      assert.ok(
        value.rangeBytes <= 2 * value.packBytes,
        "pass 2 reads at most twice the pack size",
      );
      if (value.packBytes >= 80 * 2 ** 20)
        assert.ok(value.s3Requests <= 200, "large corpus uses coalesced reads");
      assert.ok(
        value.peakTrackedMemory > 0 && value.peakTrackedMemory <= 56 * 2 ** 20,
      );
      assert.ok(
        value.wasmLinearMemory > 0 && value.wasmLinearMemory < 64 * 2 ** 20,
      );
      const downloaded = `${scratch}/${name}.pack`;
      const index = `${scratch}/${name}.idx`;
      await directS3("GET", value.packKey, downloaded, {}, 180);
      await directS3("GET", value.idxKey, index, {}, 180);
      assert.equal(
        (await command("shasum", ["-a", "256", downloaded])).split(" ")[0],
        (await command("shasum", ["-a", "256", pack])).split(" ")[0],
      );
      assert.deepEqual(await readFile(index), reference);
      await command("git", ["verify-pack", "-v", index]);
      rows.push({
        corpus: name,
        objects: value.objects,
        packMiB: +(value.packBytes / 2 ** 20).toFixed(2),
        workerWallMs: value.timings.totalMs,
        uploadMs: value.timings.uploadMs,
        pass1Ms: value.timings.pass1Ms,
        pass2Ms: value.timings.pass2Ms,
        pass2WaitMs: value.timings.pass2ReadWaitMs,
        s3Requests: value.s3Requests,
        trackedMiB: +(value.peakTrackedMemory / 2 ** 20).toFixed(2),
        wasmMiB: +(value.wasmLinearMemory / 2 ** 20).toFixed(2),
        endToEndMs: Math.round(performance.now() - start),
        ...{ measurements: value },
      });
    });
  }
  const incomplete = `${scratch}/truncated.pack`;
  const original = await readFile(`${artifacts}/incompressible.pack`);
  await writeFile(incomplete, original.subarray(0, -7));
  const bomb = packed(
    Buffer.concat([typeSize(3, 9 << 20), deflateSync(Buffer.alloc(9 << 20))]),
  );
  const missing = packed(
    Buffer.concat([
      typeSize(7, 4),
      Buffer.alloc(20, 0x11),
      deflateSync(Buffer.from([1, 1, 1, 97])),
    ]),
  );
  for (const [name, body, code] of [
    ["truncated", incomplete, "truncated"],
    ["zlib-bomb", bomb, "object_too_large"],
    ["missing-ref", missing, "missing_base"],
  ]) {
    await check(`Packs: ${name} rejects and cleans up`, async () => {
      const failedPrefix = `${prefix}packs/hostile-${name}/`;
      const response = await request(
        `/_diag/packs/${failedPrefix.slice(0, -1)}`,
        {
          method: "POST",
          body: typeof body === "string" ? createReadStream(body) : body,
          duplex: "half",
          headers: { "Content-Type": "application/x-git-packed-objects" },
        },
      );
      assert.ok(
        response.status >= 400 && response.status < 500,
        `expected 4xx, got ${response.status}`,
      );
      assert.match(response.headers.get("content-type"), /application\/json/);
      assert.equal((await response.json()).error, code);
      await waitFor(`Pack cleanup ${name}`, async () => {
        const objects = await s3Xml({ "list-type": "2", prefix: failedPrefix });
        const uploads = await s3Xml({ uploads: "", prefix: failedPrefix });
        return (
          xmlValues(objects, "Key").length === 0 &&
          xmlValues(uploads, "UploadId").length === 0
        );
      });
    });
  }
  console.table(rows.map(({ measurements: _measurements, ...row }) => row));
  await writeFile(
    `core/target/worker-packs-${target}.json`,
    JSON.stringify({ target, corpus, rows }, null, 2),
  );
  return rows;
}
