// JSON error bodies: {"error": "<snake_case_code>", "message": "..."}.
export function jsonError(
  status: number,
  error: string,
  message: string,
  headers?: HeadersInit,
): Response {
  return Response.json(
    { error, message },
    headers ? { status, headers } : { status },
  );
}

export function methodNotAllowed(allow: string): Response {
  return jsonError(405, "method_not_allowed", "Method not allowed", {
    Allow: allow,
  });
}

/** Converts a PascalCase code, such as one from the Rust core, to snake_case. */
export function snakeCase(code: string): string {
  return code.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}
