import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import type {
  CompactionJob,
  DurabilityJob,
  JobSummary,
  Litegit,
  MirrorStatus,
} from "@litegit/sdk";
import { LitegitError } from "@litegit/sdk";
import { CliError, usageError } from "./config.js";
import { ago, bytes, count, fields, number, short, table } from "./format.js";

export interface Options {
  access?: string;
  "ref-prefix"?: string[];
  expires?: string;
  keychain?: boolean;
  refs?: string;
  mode?: string;
  wait?: boolean;
  timeout?: string;
  yes?: boolean;
}

export interface Context {
  client: Litegit;
  url: URL;
  json: boolean;
  args: string[];
  options: Options;
  /** Adds a value to the redaction set for all later output. */
  secret(value: string): void;
  /** Writes a newly created secret to stdout once, unredacted. */
  reveal(text: string): void;
  stderr(text: string): void;
}

/** What a command prints: `data` with --json, otherwise `text`. */
export type Result = { data: unknown; text: string } | undefined;

export interface Command {
  args: string[];
  options: (keyof Options)[];
  /** Options as shown in --help. */
  flags?: string;
  summary: string;
  run(ctx: Context): Promise<Result>;
}

const JOB_OPTIONS: (keyof Options)[] = ["wait", "timeout"];
const CREDENTIAL_USERNAME = "litegit";

export const commands: Record<string, Command> = {
  "repo create": {
    args: ["repo"],
    options: [],
    summary: "Create a repository",
    async run({ client, args: [id = ""] }) {
      const repo = await client.createRepo(id);
      return {
        data: repo,
        text: table([
          ["Created", repo.id],
          ["Remote", repo.remote_url],
        ]),
      };
    },
  },

  "repo show": {
    args: ["repo"],
    options: [],
    summary: "Show the remote URL, HEAD, and refs",
    async run({ client, args: [id = ""] }) {
      const [repo, refs] = await Promise.all([
        client.getRepo(id),
        client.refs(id),
      ]);
      const head = refs.refs.find((ref) => ref.name === refs.head)?.oid;
      return {
        data: { ...repo, head: refs.head, refs: refs.refs },
        text: [
          table([
            ["Repository", repo.id],
            ["Remote", repo.remote_url],
            ["HEAD", `${refs.head} ${head ? short(head) : "(unborn)"}`],
            ["Refs", number(refs.refs.length)],
          ]),
          ...(refs.refs.length
            ? ["", table(refs.refs.map((ref) => [short(ref.oid), ref.name]))]
            : []),
        ].join("\n"),
      };
    },
  },

  "token create": {
    args: ["repo"],
    options: ["access", "ref-prefix", "expires", "keychain"],
    flags:
      "--access read|write [--ref-prefix <prefix>]... [--expires 90d|<RFC 3339>] [--keychain]",
    summary:
      "Create a token. Prints it once, or with --keychain stores it with Git's credential helper",
    async run(ctx) {
      const { client, options, args } = ctx;
      const id = args[0] ?? "";
      if (options.access !== "read" && options.access !== "write")
        throw usageError("--access must be read or write");
      const expiresAt =
        options.expires === undefined
          ? undefined
          : parseExpiry(options.expires);
      const created = await client.createToken(id, {
        access: options.access,
        ...(options["ref-prefix"]
          ? { refPrefixes: options["ref-prefix"] }
          : {}),
        ...(expiresAt ? { expiresAt } : {}),
      });
      const { token, ...details } = created;
      ctx.secret(token);
      const summary = `${details.access} token ${details.id} for ${id}, ${
        details.expires_at ? `expires ${details.expires_at}` : "no expiry"
      }`;
      if (options.keychain) {
        try {
          await storeCredential(ctx.url, token);
        } catch (error) {
          // An unstored token can never be shown again, so it must not stay valid.
          await client.revokeToken(id, details.id).catch(() => {});
          throw error;
        }
        const credential = {
          protocol: ctx.url.protocol.slice(0, -1),
          host: ctx.url.host,
          username: CREDENTIAL_USERNAME,
        };
        return {
          data: { ...details, credential },
          text: `Created ${summary}.\nStored in Git's credential helper for ${ctx.url.origin} (username ${CREDENTIAL_USERNAME}).`,
        };
      }
      if (ctx.json) ctx.reveal(`${JSON.stringify(created, null, 2)}\n`);
      else {
        ctx.stderr(`Created ${summary}. It is shown once:\n`);
        ctx.reveal(`${token}\n`);
      }
      return undefined;
    },
  },

  "token list": {
    args: ["repo"],
    options: [],
    summary: "List tokens, without secrets",
    async run({ client, args: [id = ""] }) {
      const tokens = await client.listTokens(id);
      const now = Date.now();
      return {
        data: { tokens },
        text: tokens.length
          ? table([
              ["ID", "ACCESS", "EXPIRES", "CREATED", "REF PREFIXES"],
              ...tokens.map((t) => [
                t.id,
                t.access,
                t.expires_at
                  ? `${t.expires_at}${Date.parse(t.expires_at) <= now ? " (expired)" : ""}`
                  : "never",
                t.created_at,
                t.ref_prefixes?.join(", ") ?? "all",
              ]),
            ])
          : "No tokens.",
      };
    },
  },

  "token revoke": {
    args: ["repo", "token-id"],
    options: [],
    summary: "Revoke a token immediately",
    async run({ client, args: [id = "", tokenId = ""] }) {
      await client.revokeToken(id, tokenId);
      return {
        data: { id: tokenId, revoked: true },
        text: `Revoked token ${tokenId}.`,
      };
    },
  },

  "mirror set": {
    args: ["repo", "github-url"],
    options: ["refs"],
    flags: "[--refs heads,tags]",
    summary: "Mirror heads and/or tags to a GitHub .git URL",
    async run({ client, options, args: [id = "", url = ""] }) {
      const scopes = (options.refs ?? "heads,tags").split(",").map((s) => {
        const scope = s.trim();
        if (scope !== "heads" && scope !== "tags")
          throw usageError("--refs takes heads, tags, or heads,tags");
        return `refs/${scope}/*` as const;
      });
      const status = await client.configureMirror(id, {
        url,
        refs: [...new Set(scopes)],
      });
      return { data: status, text: mirrorText(status) };
    },
  },

  "mirror status": {
    args: ["repo"],
    options: [],
    summary: "Show mirror configuration, delivery state, and lag",
    async run({ client, args: [id = ""] }) {
      const status = await client.mirror(id);
      return { data: status, text: mirrorText(status) };
    },
  },

  "mirror disable": {
    args: ["repo"],
    options: [],
    summary: "Stop mirroring; GitHub refs stay as they are",
    async run({ client, args: [id = ""] }) {
      await client.deleteMirror(id);
      return {
        data: { enabled: false },
        text: `Mirror disabled for ${id}. GitHub refs are unchanged.`,
      };
    },
  },

  compact: {
    args: ["repo"],
    options: ["mode", ...JOB_OPTIONS],
    flags: "[--mode all|geometric] [--wait [--timeout <seconds>]]",
    summary: "Schedule compaction of the live packs",
    async run(ctx) {
      const { client, options, args } = ctx;
      const id = args[0] ?? "";
      const mode = options.mode ?? "all";
      if (mode !== "all" && mode !== "geometric")
        throw usageError("--mode must be all or geometric");
      let job: CompactionJob = await client.compact(id, mode);
      if (options.wait)
        job = await waitFor(
          ctx,
          async () => (await client.compaction(id, job.id)).job ?? job,
          ["applied", "noop", "abandoned", "failed"],
        );
      if (job.state === "failed" || job.state === "abandoned")
        throw jobFailed("compact", job);
      return { data: { job }, text: jobText("compact", job) };
    },
  },

  gc: maintenance(
    "gc",
    "Delete unpinned pack files past the 31-day grace period",
  ),
  snapshot: maintenance(
    "snapshot",
    "Export a ref and pack-set snapshot to the bucket now",
  ),
  recover: {
    ...maintenance(
      "recover",
      "Replace repository metadata with the latest verified bucket snapshot",
    ),
    options: ["yes", ...JOB_OPTIONS],
    flags: "--yes [--wait [--timeout <seconds>]]",
  },

  "rebuild-objects": {
    args: ["repo"],
    options: [],
    summary: "Re-index every live pack and replace the object table",
    async run({ client, args: [id = ""] }) {
      const result = await client.rebuildObjects(id);
      return {
        data: result,
        text: `Rebuilt the object table: ${count(result.objects, "object")} in ${count(result.packs, "pack")}, ${count(result.refs, "ref")} verified.`,
      };
    },
  },

  "restore status": {
    args: ["repo", "operation-key"],
    options: [],
    summary: "Inspect a point-in-time restore by its Idempotency-Key",
    async run({ client, args: [id = "", key = ""] }) {
      const op = await client.restoreStatus(id, key);
      const { refs, ...rest } = op as typeof op & { refs?: unknown[] };
      return {
        data: op,
        text: fields({
          ...rest,
          ...(refs ? { refs: refs.length } : {}),
        }),
      };
    },
  },

  status: {
    args: ["repo"],
    options: [],
    summary: "One screen: refs, packs, snapshot, mirror, and latest jobs",
    async run({ client, args: [id = ""] }) {
      const s = await client.status(id);
      const m = s.mirror;
      const jobs = Object.entries(s.jobs) as [string, JobSummary | null][];
      return {
        data: s,
        text: [
          table([
            ["Repository", `${s.id}  ${s.remote_url}`],
            [
              "HEAD",
              `${s.head} ${s.head_oid ? short(s.head_oid) : "(unborn)"}`,
            ],
            [
              "Refs",
              `${number(s.refs.total)} (${count(s.refs.branches, "branch", "branches")}, ${count(s.refs.tags, "tag")})`,
            ],
            [
              "Packs",
              `${s.packs.live} live, ${s.packs.retired} retired, ${count(s.packs.objects, "object")}, ${bytes(s.packs.bytes)}, ${s.packs.clone_ready ? "clone pack ready" : "no clone pack"}`,
            ],
            [
              "Snapshot",
              s.latest_snapshot === null ? "none" : `v${s.latest_snapshot}`,
            ],
            [
              "Mirror",
              m.enabled
                ? `${m.state}, lag ${m.lag ?? "unknown"}, last attempt ${ago(m.last_attempt_at)}${m.last_error ? `, ${m.last_error}, next retry ${ago(m.next_retry_at)}` : ""}`
                : "disabled",
            ],
            ...(m.enabled ? [["", `${m.url} (${m.refs.join(", ")})`]] : []),
          ]),
          "",
          table([
            ["JOB", "STATE", "STARTED", "DETAIL"],
            ...jobs.map(([kind, job]) =>
              job
                ? [
                    kind,
                    job.state,
                    ago(job.created_at),
                    job.error ??
                      (job.result
                        ? Object.entries(job.result)
                            .map(([k, v]) => `${k}=${v}`)
                            .join(" ")
                        : ""),
                  ]
                : [kind, "none", "", ""],
            ),
          ]),
        ].join("\n"),
      };
    },
  },
};

function maintenance(
  kind: "gc" | "snapshot" | "recover",
  summary: string,
): Command {
  return {
    args: ["repo"],
    options: JOB_OPTIONS,
    flags: "[--wait [--timeout <seconds>]]",
    summary,
    async run(ctx) {
      const { client, options, args } = ctx;
      const id = args[0] ?? "";
      if (kind === "recover" && !options.yes)
        throw usageError(
          "recover replaces repository metadata with the latest bucket snapshot; confirm with --yes",
        );
      const deadline = options.wait ? waitDeadline(ctx) : undefined;
      const completedBlockers = new Set<string>();
      let job: DurabilityJob;
      for (;;) {
        if (deadline !== undefined && Date.now() >= deadline)
          throw new CliError(
            "wait_timeout",
            "Maintenance is still busy; check with litegit status",
          );
        try {
          job = await client.maintain(id, kind);
          break;
        } catch (error) {
          if (
            deadline === undefined ||
            !(error instanceof LitegitError) ||
            error.status !== 409 ||
            error.code !== "maintenance_unavailable"
          )
            throw error;
          // A snapshot can be scheduled automatically just as the preceding
          // job completes. Only retry a confirmed foreign job, never an
          // unknown repository or another scheduling error.
          const other = (await client.maintenance(id, undefined, kind)).job;
          if (!other || other.kind === kind || completedBlockers.has(other.id))
            throw error;
          ctx.stderr(
            `Waiting for ${other.kind} job ${other.id} before ${kind}\n`,
          );
          await waitFor(
            ctx,
            async () =>
              (await client.maintenance(id, other.id, kind)).job ?? other,
            ["complete", "failed"],
            deadline,
          );
          completedBlockers.add(other.id);
        }
      }
      if (options.wait) {
        let warned = false;
        job = await waitFor(
          ctx,
          async () => {
            // Recovery fences the repository; poll through its own route.
            const current =
              (await client.maintenance(id, job.id, kind)).job ?? job;
            if (current.state === "pending" && !warned) {
              warned = true;
              ctx.stderr(
                `${kind} job ${job.id} hit an error and will retry: ${current.error ?? "unknown"}\n`,
              );
            }
            return current;
          },
          ["complete", "failed"],
          deadline,
        );
      }
      if (job.state === "failed") throw jobFailed(kind, job);
      return { data: { job }, text: jobText(kind, job) };
    },
  };
}

function waitDeadline(ctx: Context) {
  const seconds = Number(ctx.options.timeout ?? "600");
  if (!Number.isFinite(seconds) || seconds <= 0)
    throw usageError("--timeout must be a positive number of seconds");
  return Date.now() + seconds * 1000;
}

async function waitFor<T extends { state: string }>(
  ctx: Context,
  poll: () => Promise<T>,
  terminal: string[],
  deadline = waitDeadline(ctx),
): Promise<T> {
  const seconds = Number(ctx.options.timeout ?? "600");
  for (;;) {
    const job = await poll();
    if (terminal.includes(job.state)) return job;
    if (Date.now() > deadline)
      throw new CliError(
        "wait_timeout",
        `The job is still ${job.state} after ${seconds}s; check with litegit status`,
      );
    await delay(1000);
  }
}

function jobFailed(
  kind: string,
  job: { id: string; state: string; error?: string },
) {
  return new CliError(
    "job_failed",
    `${kind} job ${job.id} ${job.state}${job.error ? `: ${job.error}` : ""}`,
  );
}

function jobText(
  kind: string,
  job: {
    id: string;
    state: string;
    error?: string;
    result?: Record<string, unknown>;
  },
) {
  const lines = [`${kind} job ${job.id}: ${job.state}`];
  if (job.state === "queued" || job.state === "running")
    lines.push("Add --wait to follow it, or check with litegit status.");
  if (job.state === "pending")
    lines.push(`Retrying after: ${job.error ?? "unknown error"}`);
  if (job.result) lines.push(fields(job.result));
  return lines.join("\n");
}

function mirrorText(m: MirrorStatus) {
  if (!m.enabled) return "Mirror disabled.";
  const rejected = m.ref_results.filter((r) => !r.ok).map((r) => r.name);
  return table([
    ["State", m.state],
    ["URL", m.url ?? "-"],
    ["Refs", m.refs.join(", ")],
    [
      "Lag",
      `${m.lag ?? "unknown"} (desired v${m.desired_ref_version}, mirrored ${
        m.last_mirrored_ref_version === null
          ? "never"
          : `v${m.last_mirrored_ref_version}`
      })`,
    ],
    ["Last attempt", ago(m.last_attempt_at)],
    ["Next retry", m.next_retry_at ? ago(m.next_retry_at) : "-"],
    ["Last error", m.last_error ?? "-"],
    ...(rejected.length ? [["Rejected", rejected.join(", ")]] : []),
  ]);
}

const RFC3339 =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/i;

/** `90d`, `12h`, or an RFC 3339 timestamp in the future. */
export function parseExpiry(value: string): Date {
  const relative = /^(\d{1,5})([dh])$/.exec(value);
  const date = relative
    ? new Date(
        Date.now() +
          Number(relative[1]) * (relative[2] === "d" ? 86_400_000 : 3_600_000),
      )
    : RFC3339.test(value)
      ? new Date(value)
      : undefined;
  if (!date || !Number.isFinite(date.getTime()) || date.getTime() <= Date.now())
    throw usageError(
      "--expires must be a future RFC 3339 timestamp or a duration such as 90d or 12h",
    );
  return date;
}

/** Stores the token with Git's configured credential helper, then reads it
 * back so a missing helper fails instead of silently dropping the token. */
async function storeCredential(url: URL, token: string) {
  const identity = `protocol=${url.protocol.slice(0, -1)}\nhost=${url.host}\nusername=${CREDENTIAL_USERNAME}\n`;
  const failed = () =>
    new CliError(
      "keychain_failed",
      "No Git credential helper stored the token (configure one, for example `git config --global credential.helper osxkeychain`). The token was revoked.",
    );
  try {
    await git(["credential", "approve"], `${identity}password=${token}\n\n`);
    const filled = await git(["credential", "fill"], `${identity}\n`);
    const stored = filled
      .split("\n")
      .find((line) => line.startsWith("password="))
      ?.slice("password=".length);
    if (stored !== token) throw failed();
  } catch {
    throw failed();
  }
}

function git(args: string[], input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      // Never prompt: a helper either has the credential or the check fails.
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "false",
        SSH_ASKPASS: "false",
      },
      stdio: ["pipe", "pipe", "ignore"],
    });
    const output: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0
        ? resolve(Buffer.concat(output).toString())
        : reject(new Error(`git ${args.join(" ")} exited ${code}`)),
    );
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}
