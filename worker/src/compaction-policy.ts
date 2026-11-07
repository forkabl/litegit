import type { PackMeta } from "./git/types";
export const PACK_THRESHOLD = 8;
export const MAX_MERGED_BYTES = 2 ** 31 - 1;
export type StoredPack = Omit<PackMeta, "state">;
export type CompactMode = "geometric" | "all";
export interface CompactJob {
  id: string;
  repoId: string;
  mode: CompactMode;
  state: "queued" | "running" | "applied" | "abandoned" | "failed" | "noop";
  phase: string;
  sources: StoredPack[];
  tips: string[];
  refVersion: number;
  until: number;
  attempt: number;
  dispatches: number;
  fence: string;
  createdAt: number;
  generation: number;
  result?: Record<string, string | number | boolean | null>;
  error?: string;
}
export interface CompactRow {
  oid: string;
  offset: number;
  endOffset: number;
}
/** Smallest adjacent violating pair; execution retains registration order. */
export function selectPacks(
  packs: StoredPack[],
  mode: CompactMode,
): StoredPack[] {
  if (packs.length < 2) return [];
  let selected: StoredPack[];
  if (mode === "all") selected = packs;
  else {
    const sorted = [...packs].sort(
      (a, b) => a.size - b.size || a.id.localeCompare(b.id),
    );
    let pair: StoredPack[] = [];
    for (let i = 0; i + 1 < sorted.length; i++) {
      const a = sorted[i],
        b = sorted[i + 1];
      if (a && b && b.size < 2 * a.size) {
        pair = [a, b];
        break;
      }
    }
    const ids = new Set(pair.map((p) => p.id));
    selected = packs.filter((p) => ids.has(p.id));
  }
  if (selected.length > 64)
    throw new Error("At most 64 packs may be compacted per job");
  if (selected.reduce((n, p) => n + p.size, 0) > MAX_MERGED_BYTES)
    throw new Error("Selected packs exceed the 2 GiB merger bound");
  return selected;
}
