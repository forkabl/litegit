const token = process.env.MONITOR_TOKEN;
if (!token || Buffer.byteLength(token) < 32) {
  console.error("Litegit health: monitor secret is missing or too short");
  process.exitCode = 1;
} else {
  try {
    const response = await fetch(
      process.env.LITEGIT_HEALTH_URL ??
        "https://litegit.arhmjn.workers.dev/api/v1/health",
      {
        headers: { Authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(25000),
      },
    );
    const text = await response.text();
    if (text.length > 1024 * 1024) throw new Error("Invalid report");
    const value = JSON.parse(text);
    if (
      !["ok", "degraded", "failing"].includes(value.status) ||
      !Array.isArray(value.checks)
    )
      throw new Error("Invalid report");
    console.log(
      `Litegit health: ${value.status} (${value.checks.length} checks, HTTP ${response.status})`,
    );
    for (const check of value.checks) {
      if (check.status === "ok") continue;
      const code = /^[a-z_]{1,64}$/.test(check.code)
        ? check.code
        : "unknown_check";
      const repo = /^[a-z0-9-]{1,64}$/.test(check.repository)
        ? ` [${check.repository}]`
        : "";
      console.log(
        `  ${check.status === "failing" ? "FAIL" : "WARN"} ${code}${repo}`,
      );
    }
    if (
      value.status !== "ok" ||
      !response.ok ||
      value.checks.some((c) => c.status !== "ok")
    )
      process.exitCode = 1;
  } catch {
    console.error("Litegit health: probe failed or returned an invalid report");
    process.exitCode = 1;
  }
}
