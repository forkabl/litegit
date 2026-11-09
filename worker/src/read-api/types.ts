export interface CommitIdentity {
  name: string;
  email: string;
  time: number;
  tz: string;
}
export interface ReadCommit {
  oid: string;
  tree: string;
  parents: string[];
  author: CommitIdentity;
  committer: CommitIdentity;
  message: string;
  message_encoding?: string;
}
export interface LogPage {
  resolved: string;
  commits: ReadCommit[];
  next_cursor: string | null;
}
export interface TreeEntry {
  name: string;
  path: string;
  type: "blob" | "tree" | "commit" | "symlink";
  mode: string;
  oid: string;
  size?: number;
}
export interface ReadTree {
  resolved: string;
  path: string;
  entries: TreeEntry[];
  truncated: boolean;
}
export interface DiffFile {
  status: "added" | "modified" | "deleted" | "renamed" | "type_changed";
  path: string;
  old_path?: string;
  old_oid: string | null;
  new_oid: string | null;
  old_mode: string | null;
  new_mode: string | null;
  binary: boolean;
  additions: number;
  deletions: number;
  patch?: string;
}
export const DIFF_LIMITS = {
  files: 300,
  listed_files: 3000,
  changed_lines: 20000,
  patch_bytes: 1024 * 1024,
  file_patch_bytes: 500 * 1024,
} as const;
export interface Comparison {
  base: string;
  head: string;
  merge_base: string | null;
  ahead: number;
  behind: number;
  files: DiffFile[];
  truncated: boolean;
  limits: Record<string, number>;
}
export interface MergeBase {
  a: string;
  b: string;
  merge_base: string | null;
}
