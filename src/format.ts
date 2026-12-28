// Python-flavoured value formatting for samples and the judges'
// record: the code on trial is Python, so values read the way Python
// prints them — True / False / None, single-quoted strings, ", "
// separators — not as JSON (which would show `true` for a boolean).

export function formatPy(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") {
    return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => formatPy(v)).join(", ")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    return `{${entries
      .map(([k, v]) => `${formatPy(k)}: ${formatPy(v)}`)
      .join(", ")}}`;
  }
  return String(value);
}

/** Format a stored JSON value string (a run's raw return value). */
export function formatPyJson(json: string | null): string {
  if (json === null) return "—";
  try {
    return formatPy(JSON.parse(json) as unknown);
  } catch {
    return json;
  }
}
