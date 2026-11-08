import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
export async function deploymentChecks(check) {
  await check(
    "Deploy: profiles preserve namespaces, bootstrap order and secret isolation",
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "litegit-plan-e2e-"));
      const file = join(directory, "secrets.json");
      const values = {
        ADMIN_TOKEN: randomBytes(32).toString("hex"),
        MONITOR_TOKEN: randomBytes(32).toString("hex"),
        S3_ENDPOINT: "https://s3.invalid",
        S3_REGION: "auto",
        S3_ACCESS_KEY_ID: "test-only-id",
        S3_SECRET_ACCESS_KEY: randomBytes(32).toString("hex"),
        GITHUB_MIRROR_TOKEN: randomBytes(32).toString("hex"),
      };
      try {
        await writeFile(file, JSON.stringify(values), { mode: 0o600 });
        for (const profile of ["dev", "prod"]) {
          const { stdout } = await exec(process.execPath, [
            "worker/scripts/deploy.mjs",
            "--profile",
            profile,
            "--secrets-file",
            file,
            "--bootstrap",
            "--plan",
          ]);
          for (const secret of Object.values(values))
            assert.ok(!stdout.includes(secret), "Plan exposed a secret value");
          const plan = JSON.parse(stdout);
          const main = profile === "prod" ? "litegit" : "litegit-dev";
          const privateName = `${main}-compaction`;
          assert.equal(plan.environment, "production");
          for (const name of [main, privateName]) {
            assert.equal(plan.observability[name].enabled, true);
            assert.equal(plan.observability[name].traces.enabled, true);
          }
          assert.equal(
            plan.bucket,
            profile === "prod" ? "litegit-prod" : "litegit-dev",
          );
          assert.deepEqual(plan.steps, ["bootstrap", "compaction", "main"]);
          assert.equal(
            plan.bindings[`${main} COMPACTION_WORKER`],
            `${privateName} (CompactionWorker)`,
          );
          assert.equal(
            plan.bindings[`${privateName} REPOSITORIES`],
            `Repository in ${main}`,
          );
          assert.equal(
            plan.bindings[`${privateName} REPOSITORY_DURABILITY`],
            `RepositoryDurability in ${main}`,
          );
          assert.deepEqual(
            plan.migrations.flatMap((m) => m.new_sqlite_classes),
            ["Repository", "RepositoryAuth", "RepositoryDurability"],
          );
          assert.ok(plan.secrets[privateName].includes("GITHUB_MIRROR_TOKEN"));
          assert.ok(!plan.secrets[main].includes("GITHUB_MIRROR_TOKEN"));
          assert.ok(!plan.secrets[privateName].includes("ADMIN_TOKEN"));
          assert.ok(plan.secrets[main].includes("MONITOR_TOKEN"));
          assert.ok(!plan.secrets[privateName].includes("MONITOR_TOKEN"));
        }
        for (const invalid of ["", "short", 123, values.ADMIN_TOKEN]) {
          await writeFile(
            file,
            JSON.stringify({ ...values, MONITOR_TOKEN: invalid }),
            { mode: 0o600 },
          );
          await assert.rejects(
            exec(process.execPath, [
              "worker/scripts/deploy.mjs",
              "--profile",
              "prod",
              "--secrets-file",
              file,
              "--plan",
            ]),
          );
        }
        const optional = { ...values };
        delete optional.MONITOR_TOKEN;
        await writeFile(file, JSON.stringify(optional), { mode: 0o600 });
        await exec(process.execPath, [
          "worker/scripts/deploy.mjs",
          "--profile",
          "prod",
          "--secrets-file",
          file,
          "--plan",
        ]);
        await writeFile(file, JSON.stringify(values), { mode: 0o600 });
        await assert.rejects(
          exec(process.execPath, [
            "worker/scripts/deploy.mjs",
            "--profile",
            "prod",
            "--environment",
            "dev",
            "--secrets-file",
            file,
            "--plan",
          ]),
        );
        await assert.rejects(
          exec(process.execPath, [
            "worker/scripts/deploy.mjs",
            "--profile",
            "prod",
            "--mirror-test-url",
            "https://fixture.invalid/target.git",
            "--secrets-file",
            file,
            "--plan",
          ]),
        );
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
}
