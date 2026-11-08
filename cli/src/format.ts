/** Aligned columns separated by two spaces; the last column is not padded. */
export function table(rows: readonly (readonly string[])[]): string {
  const widths: number[] = [];
  for (const row of rows)
    row.forEach((cell, i) => {
      widths[i] = Math.max(widths[i] ?? 0, cell.length);
    });
  return rows
    .map((row) =>
      row
        .map((cell, i) =>
          i === row.length - 1 ? cell : cell.padEnd(widths[i] ?? 0),
        )
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}

export function ago(time: string | number | null | undefined): string {
  if (time === null || time === undefined) return "never";
  const ms = typeof time === "number" ? time : Date.parse(time);
  if (!Number.isFinite(ms)) return "unknown";
  const delta = Date.now() - ms;
  const future = delta < 0;
  const seconds = Math.round(Math.abs(delta) / 1000);
  const text =
    seconds < 60
      ? `${seconds}s`
      : seconds < 3600
        ? `${Math.round(seconds / 60)}m`
        : seconds < 86400
          ? `${Math.round(seconds / 3600)}h`
          : `${Math.round(seconds / 86400)}d`;
  return future ? `in ${text}` : `${text} ago`;
}

export function bytes(count: number): string {
  if (count < 1024) return `${count} B`;
  if (count < 1024 * 1024) return `${(count / 1024).toFixed(1)} KiB`;
  if (count < 1024 ** 3) return `${(count / 1024 ** 2).toFixed(1)} MiB`;
  return `${(count / 1024 ** 3).toFixed(2)} GiB`;
}

export const number = (value: number) => value.toLocaleString("en-US");
export const count = (value: number, noun: string, plural = `${noun}s`) =>
  `${number(value)} ${value === 1 ? noun : plural}`;
export const short = (oid: string | null | undefined) =>
  oid ? oid.slice(0, 12) : "-";

/** "key: value" pairs for a flat result object, in insertion order. */
export function fields(record: Record<string, unknown>): string {
  return table(
    Object.entries(record)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [
        `${key}:`,
        value === null
          ? "-"
          : typeof value === "object"
            ? JSON.stringify(value)
            : String(value),
      ]),
  );
}
