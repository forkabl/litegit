#!/usr/bin/env node
import { parseArgs } from "node:util";
import { Litegit, LitegitError } from "@litegit/sdk";
import { type Command, commands, type Options } from "./commands.js";
import {
  CliError,
  resolveAdminToken,
  resolveUrl,
  usageError,
} from "./config.js";

const GLOBAL_OPTIONS = ["url", "secrets-file", "json", "help"];

const secrets = new Set<string>();
const redact = (text: string) => {
  let result = text;
  for (const secret of secrets)
    result = result.replaceAll(secret, "[redacted]");
  return result;
};
const stdout = (text: string) => process.stdout.write(redact(text));
const stderr = (text: string) => process.stderr.write(redact(text));

function help(): string {
  return `Usage: litegit [--url <origin>] [--secrets-file <dotenv>] [--json] <command>

Admin CLI for a Litegit deployment. The origin comes from --url or LITEGIT_URL.
The admin token comes from LITEGIT_ADMIN_TOKEN, or from --secrets-file (key
LITEGIT_PROD_ADMIN_TOKEN or LITEGIT_ADMIN_TOKEN, mode 0600). It is never an
argument and never printed.

Commands:
${Object.entries(commands)
  .map(
    ([name, command]) =>
      `  ${[name, ...command.args.map((a) => `<${a}>`), command.flags]
        .filter(Boolean)
        .join(" ")}\n      ${command.summary}`,
  )
  .join("\n")}

--json prints machine-readable output. Errors go to stderr with a stable code.
Exit codes: 0 success, 1 request or job failure, 2 usage or configuration error.
`;
}

async function main(argv: string[]) {
  if (argv.some((arg) => /^--(?:admin-)?token(?:=|$)/.test(arg)))
    throw usageError(
      "Tokens are never accepted as arguments; set LITEGIT_ADMIN_TOKEN or use --secrets-file",
    );
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv);
  } catch (error) {
    throw usageError((error as Error).message);
  }
  const { values, positionals } = parsed;
  if (values.help) {
    process.stdout.write(help());
    return;
  }
  if (positionals.length === 0) {
    process.stderr.write(help());
    process.exitCode = 2;
    return;
  }
  const json = values.json === true;
  const pair = positionals.slice(0, 2).join(" ");
  const [name, command]: [string, Command | undefined] = commands[pair]
    ? [pair, commands[pair]]
    : [positionals[0] ?? "", commands[positionals[0] ?? ""]];
  if (!command) throw usageError(`Unknown command: ${pair}`);
  const args = positionals.slice(name.split(" ").length);
  if (args.length !== command.args.length)
    throw usageError(
      `Usage: litegit ${name} ${command.args.map((a) => `<${a}>`).join(" ")}`,
    );
  for (const option of Object.keys(values))
    if (
      !GLOBAL_OPTIONS.includes(option) &&
      !(command.options as string[]).includes(option)
    )
      throw usageError(`--${option} does not apply to ${name}`);

  const url = resolveUrl(values.url);
  const token = await resolveAdminToken(values["secrets-file"]);
  secrets.add(token);
  const result = await command.run({
    client: new Litegit({ baseUrl: url.origin, token }),
    url,
    json,
    args,
    options: values as Options,
    secret: (value) => secrets.add(value),
    reveal: (text) => process.stdout.write(text),
    stderr,
  });
  if (result)
    stdout(
      json
        ? `${JSON.stringify(result.data, null, 2)}\n`
        : `${result.text.trimEnd()}\n`,
    );
}

function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      url: { type: "string" },
      "secrets-file": { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      access: { type: "string" },
      "ref-prefix": { type: "string", multiple: true },
      expires: { type: "string" },
      keychain: { type: "boolean" },
      refs: { type: "string" },
      mode: { type: "string" },
      wait: { type: "boolean" },
      timeout: { type: "string" },
      yes: { type: "boolean" },
    },
  });
}

function describe(error: unknown): CliError {
  if (error instanceof CliError) return error;
  if (error instanceof LitegitError) {
    const body = error.body as { message?: unknown } | undefined;
    return new CliError(
      error.code ?? `http_${error.status}`,
      typeof body?.message === "string" ? body.message : `HTTP ${error.status}`,
      1,
      error.status,
    );
  }
  if (error instanceof TypeError && error.message === "fetch failed")
    return new CliError(
      "network_error",
      `Cannot reach the Worker: ${(error.cause as Error | undefined)?.message ?? "network error"}`,
    );
  return new CliError("internal_error", (error as Error)?.message ?? "Error");
}

const argv = process.argv.slice(2);
try {
  await main(argv);
} catch (error) {
  const failure = describe(error);
  if (argv.includes("--json"))
    stderr(
      `${JSON.stringify({
        error: failure.code,
        message: failure.message,
        ...(failure.status ? { status: failure.status } : {}),
      })}\n`,
    );
  else
    stderr(
      `litegit: ${failure.message} [${failure.code}]${failure.exitCode === 2 ? "\nRun litegit --help for usage." : ""}\n`,
    );
  process.exitCode = failure.exitCode;
}
