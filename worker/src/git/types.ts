export const ZERO_OID = "0".repeat(40);
export const MAX_REF_UPDATES = 1024;
export const MAX_NEGOTIATION_IDS = 16384;
export const REPO_ID = /^[a-z0-9-]{1,64}$/;
export const OID = /^[0-9a-f]{40}$/;

export type ObjectType = "commit" | "tree" | "blob" | "tag";
export interface ObjectRow {
  oid: string;
  // Entry start and end, as byte offsets from the pack start.
  offset: number;
  endOffset: number;
  type: ObjectType;
  // Object named by an annotated tag, when known from the pack.
  tagTarget?: string;
}
export interface StoredObject extends ObjectRow {
  packId: string;
  // Final non-tag object of an annotated tag chain, computed by the repository.
  peeledOid?: string;
}
export interface PackMeta {
  id: string;
  key: string;
  idxKey: string;
  objectCount: number;
  size: number;
  state: "live";
}
export interface RefUpdate {
  name: string;
  oldOid: string;
  newOid: string;
}
export interface RefResult {
  name: string;
  ok: boolean;
  message?: string;
}
export interface RepositoryRefs {
  head: string;
  refs: { name: string; oid: string; peeledOid?: string }[];
}

export function validRefName(name: string): boolean {
  return (
    name.startsWith("refs/") &&
    new TextEncoder().encode(name).length <= 1024 &&
    !name.endsWith(".") &&
    !name.includes("..") &&
    !name.includes("@{") &&
    !Array.from(name).some(
      (c) =>
        c.charCodeAt(0) <= 32 ||
        c.charCodeAt(0) === 127 ||
        "~^:?*[\\".includes(c),
    ) &&
    name
      .split("/")
      .every(
        (part) =>
          part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock"),
      )
  );
}

export class GitProtocolError extends Error {}
export class PackGenerationError extends Error {}

export interface ObjectLocation
  extends Pick<
    StoredObject,
    "oid" | "packId" | "offset" | "endOffset" | "type"
  > {
  packSize: number;
}
