import type { PackMeta, RepositoryRefs } from "../git/types";
export const DAY = 86400000;
export const RETENTION = 31 * DAY;
export const SNAPSHOT_DELAY = 5000;
export const MAX_PACKS = 1024;
export type StoredPack = Omit<PackMeta, "state">;
export interface BucketSnapshot {
  format: 1;
  repository: string;
  ref_version: number;
  generation: number;
  created_at: string;
  head: string;
  refs: RepositoryRefs["refs"];
  packs: StoredPack[];
}
export interface DurabilityJob {
  id: string;
  repository: string;
  kind: "gc" | "snapshot" | "recover";
  state: "queued" | "running" | "pending" | "complete" | "failed";
  created: number;
  owner: string;
  generation: number;
  until?: number;
  now: number;
  result?: Record<string, number | string | boolean | null>;
  error?: string;
}
export interface ListedObject {
  key: string;
  modified: number;
  size: number;
}
export interface DeleteCandidate {
  id: string;
  modified: number;
}
export interface MutationStamp {
  version: number;
  previous: number;
  fresh: boolean;
  pack: string | null;
}
export function packId(id: string) {
  return /^[a-z0-9-]{1,64}$/.test(id);
}
export function snapshotKey(id: string, version: number) {
  return `repos/${id}/snapshots/${version}.json`;
}

export interface RecoveryReceipt {
  snapshotVersion: number;
  packs: number;
  objects: number;
}
