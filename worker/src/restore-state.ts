export class RestoreInProgress extends Error {
  constructor() {
    super("restore_in_progress");
  }
}
export function isRestoreInProgress(error: unknown): boolean {
  return (
    error instanceof Error && /\brestore_in_progress\b/.test(error.message)
  );
}
export function authFor(env: Env, repoId: string) {
  // The Repository object ID survives PITR even when its name row does not.
  return env.REPOSITORY_AUTH.getByName(
    env.REPOSITORIES.idFromName(repoId).toString(),
  );
}
export type RestorePhase =
  | "fencing"
  | "preparing"
  | "restarting"
  | "verifying"
  | "releasing"
  | "complete";
export interface RestoreOperation {
  operation_id: string;
  key: string;
  at: number;
  generation: number;
  phase: RestorePhase;
  before_session?: string;
  session?: string;
  bookmark?: string;
  undo_bookmark?: string;
  error?:
    | "restore_unavailable"
    | "restart_unconfirmed"
    | "verification_failed"
    | "restore_failed";
  refs?: { name: string; oid: string }[];
  test?: boolean;
}
export type RestoreSnapshot = Record<
  string,
  Record<string, string | number | null>[]
>;
