import { lstat, readFile } from "node:fs/promises";

/** A failure with a stable machine-readable code. Usage errors exit 2. */
export class CliError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly exitCode = 1,
    readonly status?: number,
  ) {
    super(message);
    this.name = "CliError";
  }
}

export const usageError = (message: string) =>
  new CliError("usage", message, 2);

const ADMIN_KEYS = ["LITEGIT_PROD_ADMIN_TOKEN", "LITEGIT_ADMIN_TOKEN"];

/** The Worker origin. HTTPS, or HTTP on loopback for local development. */
export function resolveUrl(flag: string | undefined): URL {
  const value = flag ?? process.env.LITEGIT_URL;
  if (!value)
    throw new CliError(
      "missing_url",
      "Set --url or LITEGIT_URL to the Worker origin",
      2,
    );
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new CliError("invalid_url", "The URL is not valid", 2);
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (
    !(url.protocol === "https:" || (url.protocol === "http:" && loopback)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    throw new CliError(
      "invalid_url",
      "The URL must be an https origin such as https://litegit.example.workers.dev",
      2,
    );
  return url;
}

/** The admin token, from --secrets-file or LITEGIT_ADMIN_TOKEN. Never an argument. */
export async function resolveAdminToken(
  secretsFile: string | undefined,
): Promise<string> {
  if (secretsFile !== undefined) {
    const values = await readSecretsFile(secretsFile);
    for (const key of ADMIN_KEYS) {
      const token = values.get(key);
      if (token) return token;
    }
    throw new CliError(
      "missing_admin_token",
      `The secrets file has no ${ADMIN_KEYS.join(" or ")}`,
      2,
    );
  }
  const token = process.env.LITEGIT_ADMIN_TOKEN;
  if (token) return token;
  throw new CliError(
    "missing_admin_token",
    "Set LITEGIT_ADMIN_TOKEN or pass --secrets-file <dotenv file>",
    2,
  );
}

async function readSecretsFile(path: string): Promise<Map<string, string>> {
  let text: string;
  try {
    const stats = await lstat(path);
    if (!stats.isFile())
      throw new CliError(
        "insecure_secrets_file",
        "The secrets file must be a regular file, not a link",
        2,
      );
    if (stats.mode & 0o077)
      throw new CliError(
        "insecure_secrets_file",
        "The secrets file must have mode 0600 (chmod 600)",
        2,
      );
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(
      "unreadable_secrets_file",
      `Cannot read the secrets file ${path}`,
      2,
    );
  }
  // KEY=value lines; blank lines, comments, `export` and matching quotes allowed.
  const values = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(
      line,
    );
    if (!match?.[1]) continue;
    let value = match[2] ?? "";
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.endsWith(quote))
      value = value.slice(1, -1);
    values.set(match[1], value);
  }
  return values;
}
