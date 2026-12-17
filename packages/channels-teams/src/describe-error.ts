/**
 * A log-safe description of a thrown value: only `name`, `message` and a
 * numeric `status`. Logging the error object itself can throw (a Node 24
 * `util.inspect` of a `ZodError` does) and can carry request headers or
 * tokens. Never throws.
 */
export function describeError(err: unknown): string {
  try {
    if (typeof err !== "object" || err === null) return String(err);
    const e = err as { name?: unknown; message?: unknown; status?: unknown };
    const name = typeof e.name === "string" ? e.name : "Error";
    const message = typeof e.message === "string" ? e.message : "";
    const status = typeof e.status === "number" ? ` (status ${e.status})` : "";
    return `${name}: ${message}${status}`;
  } catch {
    return "unprintable error";
  }
}
