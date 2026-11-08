import { devHooksEnabled } from "../dev";
import { jsonError } from "../errors";
import { REPO_ID } from "../git/types";
import { S3Client } from "../s3";
import {
  type HealthCheck,
  type HealthFault,
  type HealthStatus,
  type JobHealth,
  type RepositoryHealth,
  registry,
} from "./types";

const MIRROR_ERRORS = new Set([
  "mirror_credential_missing",
  "mirror_auth_failed",
  "mirror_unreachable",
  "mirror_target_unavailable",
  "mirror_protocol_error",
  "mirror_ref_rejected",
  "mirror_unpack_failed",
  "mirror_limit",
  "mirror_storage_error",
  "mirror_timeout",
  "mirror_dispatch_failed",
  "mirror_stale",
]);
class HealthDeadline extends Error {}
const severity = { ok: 0, degraded: 1, failing: 2 };
function setting(value: string, min: number, max: number) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max)
    throw new Error("Invalid health threshold");
  return n;
}
async function deadline<T>(
  promise: Promise<T>,
  ms: number,
  ctx: ExecutionContext,
): Promise<T> {
  ctx.waitUntil(
    promise.then(
      () => {},
      () => {},
    ),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new HealthDeadline()), Math.max(1, ms));
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
async function storage(env: Env): Promise<HealthCheck> {
  const s3 = new S3Client(env);
  const start = performance.now();
  let response: Response | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    response = await s3.request(
      "GET",
      "",
      { "list-type": "2", prefix: "health/", "max-keys": "1" },
      { signal: AbortSignal.timeout(3000) },
    );
    if (!response.ok) throw new Error("R2 read failed");
    reader = response.body?.getReader();
    let bytes = 0,
      text = "";
    if (!reader) throw new Error("R2 body missing");
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > 16384) throw new Error("R2 read bound");
      text += new TextDecoder().decode(next.value);
    }
    if (!text.includes("<ListBucketResult"))
      throw new Error("R2 response invalid");
    return {
      code: "r2_reachable",
      status: "ok",
      metrics: { duration_ms: Math.round(performance.now() - start), bytes },
    };
  } catch {
    return {
      code: "r2_unreachable",
      status: "failing",
      metrics: { duration_ms: Math.round(performance.now() - start) },
    };
  } finally {
    if (reader) {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    } else await response?.body?.cancel().catch(() => {});
  }
}
function jobs(
  kind: string,
  rows: JobHealth[],
  now: number,
  window: number,
  lagLimit: number,
): HealthCheck {
  const recent = rows.filter((row) => row.created >= now - window * 1000);
  const latest = rows[0];
  const failures = recent.filter(
    (r) => r.state === "failed" || (r.state === "pending" && r.error),
  ).length;
  const unresolved =
    !!latest &&
    (latest.state === "failed" || (latest.state === "pending" && latest.error));
  const stalled =
    !!latest &&
    ["queued", "running", "pending"].includes(latest.state) &&
    now - latest.created > lagLimit * 1000;
  return {
    code: stalled
      ? `${kind}_job_stalled`
      : unresolved && recent.includes(latest)
        ? `${kind}_job_failed`
        : `${kind}_jobs_ok`,
    status: stalled
      ? "failing"
      : unresolved && recent.includes(latest)
        ? "degraded"
        : "ok",
    metrics: {
      recent_failures: failures,
      state: latest?.state ?? "none",
      last_error: unresolved ? `${kind}_failed` : null,
    },
  };
}
function repoChecks(
  id: string,
  s: RepositoryHealth,
  created: number,
  now: number,
  limits: { mirror: number; snapshot: number; warn: number; window: number },
  fault: HealthFault | undefined,
): HealthCheck[] {
  if (fault === "mirror_error" || fault === "mirror_lag")
    s.mirror = {
      enabled: true,
      desired: 5,
      mirrored: 4,
      pendingSince:
        now - (fault === "mirror_lag" ? (limits.mirror + 1) * 1000 : 1000),
      error: fault === "mirror_error" ? "mirror_auth_failed" : null,
      state: "retrying",
    };
  if (fault === "job_failure")
    s.durability.jobs.unshift({
      kind: "gc",
      state: "failed",
      created: now,
      until: null,
      error: 1,
    });
  if (fault === "snapshot_stale") {
    s.version = s.durability.latest + 1;
    s.durability.pendingSince = now - (limits.snapshot + 1) * 1000;
  }
  const checks: HealthCheck[] = [
    {
      code: !s.exists
        ? "repository_missing"
        : s.restoring
          ? "repository_restoring"
          : "durable_objects_reachable",
      status: !s.exists || s.restoring ? "failing" : "ok",
      metrics: {},
    },
  ];
  const m = s.mirror;
  const pending = m.enabled && (m.mirrored === null || m.desired > m.mirrored);
  const seconds = pending
    ? Math.max(0, Math.floor((now - (m.pendingSince ?? created)) / 1000))
    : 0;
  const error = m.error
    ? MIRROR_ERRORS.has(m.error)
      ? m.error
      : "mirror_unknown_error"
    : null;
  checks.push({
    code: !m.enabled
      ? "mirror_disabled"
      : error
        ? "mirror_error"
        : pending && seconds > limits.mirror
          ? "mirror_lag_exceeded"
          : pending
            ? "mirror_pending"
            : "mirror_synced",
    status: !m.enabled
      ? "ok"
      : error || (pending && seconds > limits.mirror)
        ? "failing"
        : pending && seconds > limits.warn
          ? "degraded"
          : "ok",
    metrics: {
      enabled: m.enabled,
      state: m.state,
      lag_seconds: seconds,
      ref_versions_behind:
        m.mirrored === null ? null : Math.max(0, m.desired - m.mirrored),
      desired_ref_version: m.desired,
      last_mirrored_ref_version: m.mirrored,
      last_error: m.enabled ? error : null,
    },
  });
  const d = s.durability;
  const behind = s.version > d.latest;
  const snapshotSeconds = behind
    ? Math.max(0, Math.floor((now - (d.pendingSince ?? created)) / 1000))
    : 0;
  checks.push({
    code:
      behind && snapshotSeconds > limits.snapshot
        ? "snapshot_stale"
        : behind
          ? "snapshot_pending"
          : "snapshot_current",
    status:
      behind && snapshotSeconds > limits.snapshot
        ? "failing"
        : behind && snapshotSeconds > limits.warn
          ? "degraded"
          : "ok",
    metrics: {
      snapshot_version: d.latest,
      ref_version: s.version,
      ref_versions_behind: Math.max(0, s.version - d.latest),
      age_seconds:
        d.created === null
          ? null
          : Math.max(0, Math.floor((now - d.created) / 1000)),
      lag_seconds: snapshotSeconds,
    },
  });
  checks.push(
    jobs("compaction", s.compaction, now, limits.window, limits.mirror),
  );
  for (const kind of ["gc", "snapshot"])
    checks.push(
      jobs(
        kind,
        d.jobs.filter((j) => j.kind === kind),
        now,
        limits.window,
        limits.snapshot,
      ),
    );
  return checks.map((check) => ({ ...check, repository: id }));
}
export async function healthReport(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const now = Date.now(),
    end = now + 15000;
  const checks: HealthCheck[] = [];
  const query = new URL(request.url).searchParams;
  const scoped = query.get("repo");
  if (
    [...query.keys()].some((k) => k !== "repo") ||
    (scoped !== null && (!devHooksEnabled(env) || !REPO_ID.test(scoped)))
  )
    return jsonError(400, "invalid_request", "Invalid health query");
  try {
    const limits = {
      mirror: setting(env.HEALTH_MIRROR_LAG_SECONDS, 1, 86400),
      snapshot: setting(env.HEALTH_SNAPSHOT_LAG_SECONDS, 1, 86400),
      warn: setting(env.HEALTH_WARN_LAG_SECONDS, 0, 86400),
      window: setting(env.HEALTH_JOB_WINDOW_SECONDS, 1, 604800),
    };
    const max = setting(env.HEALTH_MAX_REPOS, 1, 500);
    const catalog = registry(env);
    const [catalogResult, faultResult, storageResult] =
      await Promise.allSettled([
        deadline(catalog.healthList(max, scoped ?? undefined), 4000, ctx),
        deadline(catalog.healthFault(), 4000, ctx),
        storage(env),
      ]);
    if (
      catalogResult.status !== "fulfilled" ||
      faultResult.status !== "fulfilled"
    ) {
      if (storageResult.status === "fulfilled")
        checks.push(storageResult.value);
      throw new Error("Health registry unavailable");
    }
    const listing = catalogResult.value,
      fault = faultResult.value;
    const r2 =
      storageResult.status === "fulfilled"
        ? storageResult.value
        : { code: "r2_unreachable", status: "failing" as const, metrics: {} };
    checks.push(
      fault?.scenario === "r2_unreachable"
        ? { code: "r2_unreachable", status: "failing", metrics: {} }
        : r2,
    );
    let repos = listing.repositories;
    if (scoped) repos = repos.filter((r) => r.id === scoped);
    checks.push({
      code: !repos.length
        ? "registry_empty"
        : !scoped && listing.total > max
          ? "registry_limit_exceeded"
          : "registry_reachable",
      status: !repos.length
        ? "degraded"
        : !scoped && listing.total > max
          ? "failing"
          : "ok",
      metrics: { registered: listing.total, checked: repos.length },
    });
    let next = 0,
      stopped = false;
    const reports: HealthCheck[][] = new Array(repos.length);
    await Promise.all(
      Array.from({ length: Math.min(4, repos.length) }, async () => {
        for (;;) {
          if (stopped) break;
          const i = next++,
            repo = repos[i];
          if (!repo) break;
          try {
            if (
              end <= Date.now() ||
              (fault?.repository === repo.id &&
                fault.scenario === "do_unreachable")
            )
              throw end <= Date.now()
                ? new HealthDeadline()
                : new Error("DO unavailable");
            const state = await deadline(
              env.REPOSITORIES.getByName(repo.id).healthState(
                fault?.repository === repo.id &&
                  fault.scenario === "do_timeout",
              ),
              Math.min(4000, end - Date.now()),
              ctx,
            );
            reports[i] = repoChecks(
              repo.id,
              state,
              repo.created,
              now,
              limits,
              fault?.repository === repo.id ? fault.scenario : undefined,
            );
          } catch (error) {
            if (error instanceof HealthDeadline) stopped = true;
            reports[i] = [
              {
                code: "durable_objects_unreachable",
                status: "failing",
                repository: repo.id,
                metrics: {},
              },
            ];
          }
        }
      }),
    );
    for (let i = 0; i < repos.length; i++)
      if (!reports[i])
        reports[i] = [
          {
            code: "health_collection_failed",
            status: "failing",
            repository: repos[i]?.id ?? "",
            metrics: { reason: "deadline" },
          },
        ];
    checks.push(...reports.flat());
  } catch {
    checks.push({
      code: "health_collection_failed",
      status: "failing",
      metrics: {},
    });
  }
  const status = checks.reduce<HealthStatus>(
    (s, c) => (severity[c.status] > severity[s] ? c.status : s),
    "ok",
  );
  return Response.json(
    { status, checked_at: new Date(now).toISOString(), checks },
    {
      status: status === "ok" ? 200 : 503,
      headers: { "Cache-Control": "no-store" },
    },
  );
}
