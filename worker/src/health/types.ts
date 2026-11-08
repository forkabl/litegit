export type HealthStatus = "ok" | "degraded" | "failing";
export type HealthEnvironment = { MONITOR_TOKEN?: string };
export interface HealthCheck {
  code: string;
  status: HealthStatus;
  repository?: string;
  metrics: Record<string, string | number | boolean | null>;
}
export interface JobHealth {
  state: string;
  created: number;
  until: number | null;
  error: number;
}
export interface RepositoryHealth {
  exists: boolean;
  restoring: boolean;
  version: number;
  mirror: {
    enabled: boolean;
    desired: number;
    mirrored: number | null;
    pendingSince: number | null;
    error: string | null;
    state: string;
  };
  compaction: JobHealth[];
  durability: {
    latest: number;
    created: number | null;
    pendingSince: number | null;
    jobs: {
      kind: string;
      state: string;
      created: number;
      until: number | null;
      error: number;
    }[];
  };
}
export const HEALTH_REGISTRY = "health-registry-v1";
export const HEALTH_FAULTS = [
  "clear",
  "job_failure",
  "mirror_error",
  "mirror_lag",
  "snapshot_stale",
  "do_unreachable",
  "do_timeout",
  "r2_unreachable",
] as const;
export type HealthFault = (typeof HEALTH_FAULTS)[number];
export function registry(env: Env) {
  return env.REPOSITORY_DURABILITY.getByName(HEALTH_REGISTRY);
}
