/**
 * Eval baseline management — pull from the production harness, capture from
 * local eval runs, and persist/load from disk.
 *
 * The baseline is a snapshot of probe results that serves as the "expected"
 * state for regression detection. Two sources:
 *
 *   1. **harness-prod** — pulled from the live showcase-harness /api/probes
 *      endpoint via `pullBaseline`.
 *   2. **local-capture** — copied from the most recent local eval result
 *      file via `captureBaseline`.
 *
 * Results are keyed by integration slug (e.g. "mastra", "langgraph-python")
 * with a `_status` sub-key, matching the format produced by `collectResults`
 * in matrix.ts so that `computeRegressions` can compare them correctly.
 */

import fs from "node:fs";
import path from "node:path";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface EvalBaseline {
  version: number;
  timestamp: string;
  source: "harness-prod" | "local-capture";
  branch: string;
  base: string;
  level: string;
  results: Record<
    string,
    Record<
      string,
      { status: string; total?: number; passed?: number; failed?: number }
    >
  >;
  summary: { total: number; pass: number; fail: number; skip: number };
}

interface HarnessServiceEntry {
  slug: string; // e.g. "e2e-deep:showcase-mastra"
  result: string; // "green" or "red"
  state: string; // "completed"
}

interface HarnessProbeEntry {
  id: string;
  kind: string;
  lastRun: {
    startedAt: string;
    finishedAt: string;
    durationMs: number;
    state: string;
    summary: {
      total: number;
      passed: number;
      failed: number;
      services?: HarnessServiceEntry[];
    } | null;
  } | null;
}

export interface HarnessProbesResponse {
  probes: HarnessProbeEntry[];
}

// ---------------------------------------------------------------------------
// Pure transform
// ---------------------------------------------------------------------------

/**
 * Convert a harness /api/probes response into an EvalBaseline.
 *
 * Iterates each probe's `summary.services[]` to produce slug-keyed results
 * that match the format produced by `collectResults` in matrix.ts. Each
 * service slug has the format `<probeId>:showcase-<integrationSlug>` —
 * we extract the integration slug via `split(":showcase-")[1]`.
 *
 * When the same integration slug appears in multiple probes, the worst
 * status wins (if any probe shows red, the slug is "fail").
 *
 * Probes without `lastRun`, without `summary`, or without `services[]`
 * are skipped gracefully.
 */
export function transformHarnessResponse(
  response: HarnessProbesResponse,
): EvalBaseline {
  const results: EvalBaseline["results"] = {};
  let pass = 0;
  let fail = 0;

  for (const probe of response.probes) {
    if (!probe.lastRun) continue;
    if (!probe.lastRun.summary) continue;
    if (!probe.lastRun.summary.services) continue;

    for (const service of probe.lastRun.summary.services) {
      const integrationSlug = service.slug.split(":showcase-")[1];
      if (!integrationSlug) continue;

      const status = service.result === "green" ? "pass" : "fail";

      if (!results[integrationSlug]) {
        results[integrationSlug] = {
          _status: { status },
        };
        if (status === "pass") pass++;
        else fail++;
      }
      // If same slug appears in multiple probes, keep the worst status
      else if (
        status === "fail" &&
        results[integrationSlug]._status.status !== "fail"
      ) {
        results[integrationSlug]._status.status = "fail";
        pass--;
        fail++;
      }
    }
  }

  return {
    version: 1,
    timestamp: new Date().toISOString(),
    source: "harness-prod",
    branch: "",
    base: "",
    level: "deep",
    results,
    summary: { total: pass + fail, pass, fail, skip: 0 },
  };
}

// ---------------------------------------------------------------------------
// Network pull
// ---------------------------------------------------------------------------

// `||`, not `??`: an empty or blank SHOWCASE_HARNESS_URL means "use the
// default", not "fetch the relative path /api/probes". Read at call time.
function defaultHarnessUrl(): string {
  return (
    process.env["SHOWCASE_HARNESS_URL"]?.trim() ||
    "https://showcase-harness-production.up.railway.app"
  );
}

/**
 * Thrown when the baseline pull fails for an auth or credential-safety
 * reason: the harness answered 401/403, or the read token would go over
 * plain http:// to a non-loopback host. Callers must treat this as fatal,
 * not as a transient "no baseline" condition — swallowing it makes evals
 * run with no baseline while reporting as if all is well.
 */
export class BaselineAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BaselineAuthError";
  }
}

/**
 * Thrown when the baseline pull cannot start because of bad local
 * configuration: SHOWCASE_HARNESS_URL is not a valid http(s) URL, or
 * OPS_READ_TOKEN holds characters that are not valid in an HTTP header.
 * Fatal, like `BaselineAuthError`. The message names the variable and never
 * includes the token value.
 */
export class BaselineConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BaselineConfigError";
  }
}

/**
 * Thrown when the harness answered, but not with a usable baseline: a 4xx
 * other than 401/403 (404, 429, ...), a 200 body that is not JSON or not the
 * /api/probes shape, or a 200 with no probe results. Fatal: comparing
 * against an empty or wrong baseline would hide every regression.
 */
export class BaselineResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BaselineResponseError";
  }
}

/**
 * Thrown when a baseline file cannot be read, parsed, validated or written.
 * The message names the file. Fatal.
 */
export class BaselineFileError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "BaselineFileError";
  }
}

/**
 * Thrown when the harness could not be reached (network error, timeout) or
 * answered 5xx. This is the only pull failure that is not fatal: the eval
 * goes on, and it must say that no baseline was compared.
 */
export class BaselineUnreachableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "BaselineUnreachableError";
  }
}

/**
 * Decide whether a baseline load/pull failure stops the eval. Fatal by
 * default: only `BaselineUnreachableError` (network, timeout, 5xx) is
 * transient. Any other error, including ones this module never names,
 * is fatal, so a new failure kind can never fall through to a warning.
 */
export function classifyPullFailure(err: unknown): "fatal" | "transient" {
  return err instanceof BaselineUnreachableError ? "transient" : "fatal";
}

// ---------------------------------------------------------------------------
// Shape validation (no bare casts of untrusted JSON)
// ---------------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Validate a parsed /api/probes body. Returns a description of the first
 * problem, or null when the body has the expected shape.
 */
function probesShapeProblem(body: unknown): string | null {
  if (!isRecord(body)) return "the body is not a JSON object";
  if (!Array.isArray(body["probes"])) return "the body has no probes array";
  for (const [i, probe] of body["probes"].entries()) {
    if (!isRecord(probe)) return `probes[${i}] is not an object`;
    if (typeof probe["id"] !== "string")
      return `probes[${i}].id is not a string`;
    const lastRun = probe["lastRun"];
    if (lastRun === null || lastRun === undefined) continue;
    if (!isRecord(lastRun)) return `probes[${i}].lastRun is not an object`;
    const summary = lastRun["summary"];
    if (summary === null || summary === undefined) continue;
    if (!isRecord(summary))
      return `probes[${i}].lastRun.summary is not an object`;
    const services = summary["services"];
    if (services === undefined) continue;
    if (!Array.isArray(services))
      return `probes[${i}].lastRun.summary.services is not an array`;
    for (const [j, svc] of services.entries()) {
      if (
        !isRecord(svc) ||
        typeof svc["slug"] !== "string" ||
        typeof svc["result"] !== "string"
      ) {
        return `probes[${i}].lastRun.summary.services[${j}] has no string slug/result`;
      }
    }
  }
  return null;
}

function isHarnessProbesResponse(body: unknown): body is HarnessProbesResponse {
  return probesShapeProblem(body) === null;
}

/**
 * Validate a parsed baseline file. Returns a description of the first
 * problem, or null when it has the fields the comparison reads.
 */
function baselineShapeProblem(data: unknown): string | null {
  if (!isRecord(data)) return "it is not a JSON object";
  if (typeof data["version"] !== "number") return "version is not a number";
  if (typeof data["timestamp"] !== "string") return "timestamp is not a string";
  for (const key of ["branch", "base", "level"]) {
    if (typeof data[key] !== "string") return `${key} is not a string`;
  }
  const results = data["results"];
  if (!isRecord(results)) return "results is not an object";
  for (const [slug, tests] of Object.entries(results)) {
    if (!isRecord(tests)) return `results.${slug} is not an object`;
    for (const [test, entry] of Object.entries(tests)) {
      if (!isRecord(entry) || typeof entry["status"] !== "string") {
        return `results.${slug}.${test} has no string status`;
      }
    }
  }
  const summary = data["summary"];
  if (!isRecord(summary)) return "summary is not an object";
  for (const key of ["total", "pass", "fail", "skip"]) {
    if (typeof summary[key] !== "number")
      return `summary.${key} is not a number`;
  }
  return null;
}

function isEvalBaseline(data: unknown): data is EvalBaseline {
  return baselineShapeProblem(data) === null;
}

/**
 * Parse and validate baseline JSON read from `filePath`. Throws
 * `BaselineFileError` naming the file when it is not a valid baseline.
 */
function parseBaselineFile(raw: string, filePath: string): EvalBaseline {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new BaselineFileError(
      `Baseline file ${filePath} is not valid JSON (${err instanceof Error ? err.message : String(err)}). ` +
        "Delete it to pull a fresh baseline, or re-capture it.",
      { cause: err },
    );
  }
  if (!isEvalBaseline(data)) {
    throw new BaselineFileError(
      `Baseline file ${filePath} is not a valid eval baseline: ${baselineShapeProblem(data)}. ` +
        "Delete it to pull a fresh baseline, or re-capture it.",
    );
  }
  return data;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

// A bearer token goes into an HTTP header verbatim, so allow only printable
// ASCII with no spaces. Anything else makes fetch throw a TypeError.
const VALID_TOKEN = /^[\x21-\x7e]+$/;

/**
 * Pull the current probe state from a live harness instance, transform it
 * into an EvalBaseline, and save to disk.
 *
 * The harness read surface requires `Authorization: Bearer $OPS_READ_TOKEN`.
 * The token is attached only over https://, or over http:// to a loopback
 * host. A 401/403 throws `BaselineAuthError` naming OPS_READ_TOKEN. A bad
 * SHOWCASE_HARNESS_URL or token value throws `BaselineConfigError`. Another
 * 4xx, a bad 200 body or a 200 with no probe results throws
 * `BaselineResponseError`; a save failure throws `BaselineFileError`. Only
 * a network error, timeout or 5xx throws `BaselineUnreachableError`. Use
 * `classifyPullFailure` to decide what is fatal.
 */
export async function pullBaseline(
  harnessUrl: string = defaultHarnessUrl(),
  outputPath: string,
): Promise<EvalBaseline> {
  const url = `${harnessUrl.replace(/\/+$/, "")}/api/probes`;
  let parsed: URL | null = null;
  try {
    parsed = new URL(url);
  } catch {
    // Reported as BaselineConfigError just below.
  }
  if (
    !parsed ||
    (parsed.protocol !== "https:" && parsed.protocol !== "http:")
  ) {
    throw new BaselineConfigError(
      `SHOWCASE_HARNESS_URL is not a valid http(s) URL (${JSON.stringify(harnessUrl)}). ` +
        "Set it to the harness base URL, e.g. https://showcase-harness-production.up.railway.app, or unset it to use that default.",
    );
  }
  // "/api/probes" is appended to the base URL as text, so a query or a
  // fragment would swallow it, and fetch refuses a URL with user:pass@.
  // The message does not echo the URL, which may hold credentials.
  if (parsed.username !== "" || parsed.password !== "") {
    throw new BaselineConfigError(
      "SHOWCASE_HARNESS_URL must not contain user:password@ credentials (the URL is not shown). " +
        "Remove them; the harness read token goes in OPS_READ_TOKEN.",
    );
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new BaselineConfigError(
      "SHOWCASE_HARNESS_URL must be a base URL with no ?query or #fragment (the URL is not shown). " +
        "Set it to the harness base URL, e.g. https://showcase-harness-production.up.railway.app.",
    );
  }
  const rawToken = process.env["OPS_READ_TOKEN"];
  const readToken = rawToken?.trim();
  if (readToken && !VALID_TOKEN.test(readToken)) {
    throw new BaselineConfigError(
      "OPS_READ_TOKEN contains characters that are not valid in an HTTP header " +
        "(only printable ASCII with no spaces is allowed). Its value is not shown. " +
        "Re-copy the harness read token into OPS_READ_TOKEN.",
    );
  }
  if (readToken) {
    const { protocol, hostname } = parsed;
    if (protocol !== "https:" && !LOOPBACK_HOSTS.has(hostname)) {
      throw new BaselineAuthError(
        `Refusing to send OPS_READ_TOKEN over ${protocol}// to non-loopback host ${hostname} (${url}). ` +
          "Use an https:// SHOWCASE_HARNESS_URL, or a loopback host (localhost, 127.0.0.1, ::1).",
      );
    }
  }
  let res: Response;
  try {
    res = await fetch(url, {
      signal: AbortSignal.timeout(10_000),
      ...(readToken
        ? { headers: { Authorization: `Bearer ${readToken}` } }
        : {}),
    });
  } catch (err) {
    // The URL and token were validated above, so a throw here is a
    // network failure or the 10 s timeout.
    throw new BaselineUnreachableError(
      `Harness unreachable (${url}): ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  if (res.status === 401 || res.status === 403) {
    throw new BaselineAuthError(
      `Harness baseline pull got ${res.status} ${res.statusText} (${url}): ` +
        (readToken
          ? "OPS_READ_TOKEN was rejected by the harness. Check it matches the harness's OPS_READ_TOKEN."
          : rawToken !== undefined && rawToken !== ""
            ? "OPS_READ_TOKEN is set but holds only whitespace, so no token was sent. Export the harness read token as OPS_READ_TOKEN."
            : "OPS_READ_TOKEN is not set. Export the harness read token as OPS_READ_TOKEN."),
    );
  }
  if (res.status >= 500) {
    throw new BaselineUnreachableError(
      `Harness fetch failed: ${res.status} ${res.statusText} (${url})`,
    );
  }
  if (!res.ok) {
    throw new BaselineResponseError(
      `Harness fetch failed: ${res.status} ${res.statusText} (${url}). ` +
        "Check SHOWCASE_HARNESS_URL points at the harness base URL.",
    );
  }
  let text: string;
  try {
    text = await res.text();
  } catch (err) {
    throw new BaselineUnreachableError(
      `Harness response body could not be read (${url}): ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new BaselineResponseError(
      `Harness answered ${res.status} with a body that is not JSON (${url}). ` +
        "Check SHOWCASE_HARNESS_URL points at the harness, not another service.",
    );
  }
  if (!isHarnessProbesResponse(body)) {
    throw new BaselineResponseError(
      `Harness answered ${res.status} with a body that is not an /api/probes response (${url}): ${probesShapeProblem(body)}. ` +
        "Check SHOWCASE_HARNESS_URL points at the harness, not another service.",
    );
  }
  const baseline = transformHarnessResponse(body);
  // An empty baseline would make every comparison pass, so refuse to save it.
  if (baseline.summary.total === 0) {
    throw new BaselineResponseError(
      `Harness answered ${res.status} but returned no probe results (${body.probes.length} probes, 0 services) (${url}). ` +
        "No baseline was saved.",
    );
  }
  try {
    saveBaseline(baseline, outputPath);
  } catch (err) {
    throw new BaselineFileError(
      `Could not save the pulled baseline to ${outputPath}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  return baseline;
}

// ---------------------------------------------------------------------------
// Disk I/O
// ---------------------------------------------------------------------------

/**
 * Load a baseline from disk. Returns null when the file doesn't exist.
 * Throws `BaselineFileError` naming the file when it cannot be read or is
 * not a valid baseline.
 */
export function loadBaseline(filePath: string): EvalBaseline | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf-8");
  } catch (err) {
    if (
      err instanceof Error &&
      "code" in err &&
      (err as NodeJS.ErrnoException).code === "ENOENT"
    ) {
      return null;
    }
    throw new BaselineFileError(
      `Could not read baseline file ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  return parseBaselineFile(raw, filePath);
}

/**
 * Write a baseline to disk as pretty-printed JSON.
 */
export function saveBaseline(baseline: EvalBaseline, filePath: string): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(filePath, JSON.stringify(baseline, null, 2) + "\n");
}

// ---------------------------------------------------------------------------
// Local capture
// ---------------------------------------------------------------------------

/**
 * Find the most recently modified .json file in `evalResultsDir`, read it
 * as an EvalBaseline, override `source` to "local-capture", and write it
 * to `baselinePath`.
 */
export function captureBaseline(
  evalResultsDir: string,
  baselinePath: string,
): void {
  const files = fs
    .readdirSync(evalResultsDir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => {
      const full = path.join(evalResultsDir, f);
      return { path: full, mtime: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);

  if (files.length === 0) {
    throw new Error(
      `No .json files found in eval results dir: ${evalResultsDir}`,
    );
  }

  const raw = fs.readFileSync(files[0].path, "utf-8");
  const data = parseBaselineFile(raw, files[0].path);
  data.source = "local-capture";

  saveBaseline(data, baselinePath);
}
