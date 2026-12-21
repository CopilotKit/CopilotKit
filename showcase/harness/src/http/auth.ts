import crypto from "node:crypto";
import type { MiddlewareHandler } from "hono";
import type { Logger } from "../types/index.js";
import type { MetricsRegistry } from "./metrics.js";

/**
 * Thrown at construction time when no expected token is available.
 *
 * This is intentionally fail-loud: a misconfigured deployment that silently
 * defaulted to "always allow" is the failure mode this gate exists to
 * prevent. Operators must see the error during boot, not after the trigger
 * endpoint starts accepting unauthenticated requests in production.
 */
export class MissingAuthTokenError extends Error {
  /**
   * `source` names the factory that threw, so the message only mentions
   * options that factory has: `bearerAuth` takes an `expectedToken` option,
   * `readBearerAuth` takes the token as its first argument.
   */
  constructor(
    envVar: string,
    source: "bearerAuth" | "readBearerAuth" = "bearerAuth",
  ) {
    super(
      source === "bearerAuth"
        ? `bearerAuth: no expected token configured. Set ${envVar} or pass an explicit expectedToken option.`
        : `readBearerAuth: the expected token is blank. Set ${envVar} to a non-blank value, or leave it unset so every read fails closed with 401.`,
    );
    this.name = "MissingAuthTokenError";
  }
}

/**
 * Constant-time string comparison.
 *
 * Wraps `crypto.timingSafeEqual` with two operator-friendly behaviors that
 * the raw primitive lacks:
 *
 *   1. Length-mismatch returns `false` instead of throwing. The naked
 *      `timingSafeEqual` requires equal-length buffers; throwing on
 *      mismatch leaks length via timing AND surfaces as a 500 to the
 *      caller. We swallow the mismatch and report a plain auth failure.
 *   2. Empty strings always return `false`. An empty token is never a
 *      valid credential — we refuse to even attempt the compare so a
 *      construction bug that produces "" can't masquerade as a valid
 *      match.
 *
 * Exported for direct unit-test coverage; the regex on
 * `crypto.timingSafeEqual` is non-trivial to assert on indirectly.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * True when `value` is non-empty and every character is visible ASCII
 * (0x21-0x7E). This is the one character rule for every bearer token the
 * harness and its clients use (OPS_READ_TOKEN, OPS_TRIGGER_TOKEN).
 *
 * Anything else fails somewhere on the path. Control characters and DEL are
 * refused by fetch/undici when it sends the header, and CR/LF make it throw
 * an error whose message holds the whole value. curl and Prometheus send
 * the header as UTF-8 bytes while Node decodes header bytes as Latin-1, so
 * a token with a character in 0x80-0xFF (é, NBSP, NEL U+0085) never matches
 * on the wire. Inner spaces and TABs are refused too, because shells, YAML
 * and secret stores often change or strip them.
 *
 * The shell-dashboard ops proxy keeps a copy of this predicate (it is a
 * separate package); change both together.
 */
export function isVisibleAsciiToken(value: string): boolean {
  if (value.length === 0) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return true;
}

export interface BearerAuthOptions {
  /**
   * Explicit expected token. When provided, takes priority over the env
   * lookup. Useful for tests and for callers that load the token from a
   * non-env source (e.g. a secrets manager).
   */
  expectedToken?: string;
  /**
   * Name of the env var to read at construction time when `expectedToken`
   * is not provided. Defaults to `OPS_TRIGGER_TOKEN`.
   */
  envVar?: string;
}

const DEFAULT_ENV_VAR = "OPS_TRIGGER_TOKEN";

/**
 * Construct a Hono bearer-auth middleware.
 *
 * Rejects with 401 + `{error: "unauthorized"}` JSON when:
 *   - the Authorization header is absent
 *   - the header is present but does not start with `Bearer ` (case-insensitive scheme per RFC 6750 §2.1)
 *   - the bearer token does not match the expected token (constant-time compare)
 *
 * Calls `next()` on a successful match.
 *
 * Construction is fail-loud: if no `expectedToken` is supplied AND the
 * env var is unset/empty, this function throws `MissingAuthTokenError`
 * during boot. Defaulting to "always reject" or "always allow" would both
 * be footguns — a misconfigured deployment must surface during init, not
 * silently degrade once a trigger endpoint is hit.
 */
export function bearerAuth(opts: BearerAuthOptions = {}): MiddlewareHandler {
  const envVar = opts.envVar ?? DEFAULT_ENV_VAR;
  const rawExpected =
    opts.expectedToken !== undefined ? opts.expectedToken : process.env[envVar];

  // R3-A.4: trim BOTH sides at construction so the comparison is symmetric
  // with the trimmed presented token below. Pre-fix, an OPS_TRIGGER_TOKEN
  // env var copy-pasted with surrounding whitespace would silently 401
  // every well-formed Bearer request — the presented side was trimmed but
  // the expected side held the leading/trailing spaces verbatim. Trim
  // here normalises both sides; an all-whitespace expected token is then
  // caught by the empty-string fail-loud guard below.
  const expectedToken = rawExpected?.trim() ?? "";

  if (!expectedToken) {
    // Fail-loud: empty string, undefined, AND whitespace-only are all
    // treated as misconfig (whitespace-only collapses to "" after trim).
    throw new MissingAuthTokenError(envVar);
  }

  return async (c, next) => {
    if (!presentedTokenMatches(c.req.header("Authorization"), expectedToken)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    await next();
  };
}

/**
 * True when `header` is `Bearer <token>` and the token matches `expected`
 * (constant-time). RFC 6750 §2.1: the auth-scheme is case-insensitive, so
 * "Bearer "/"bearer " etc. are all accepted. The token portion is trimmed of
 * surrounding whitespace (the expected side is trimmed at construction too),
 * then compared exactly: case and inner characters must match.
 */
function presentedTokenMatches(
  header: string | undefined,
  expected: string,
): boolean {
  return checkPresentedToken(header, expected) === "ok";
}

/**
 * Why a presented `Authorization` header passes or fails. Used as the
 * `reason` label of `read_auth_rejections` and in the rejection log, so it
 * must never carry any part of the header value.
 */
type PresentedTokenCheck = "ok" | "missing" | "malformed" | "mismatch";

function checkPresentedToken(
  header: string | undefined,
  expected: string,
): PresentedTokenCheck {
  if (header === undefined || header === "") return "missing";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) return "malformed";
  return constantTimeEqual(match[1].trim(), expected) ? "ok" : "mismatch";
}

const READ_TOKEN_ENV_VAR = "OPS_READ_TOKEN";

/**
 * Minimum gap between two `http.read-auth-rejected` log lines from one
 * middleware instance. Every rejection still increments
 * `read_auth_rejections`; the log only samples, so a scanner or a stale
 * client cannot flood the logs.
 */
export const READ_AUTH_REJECT_LOG_INTERVAL_MS = 60_000;

export interface ReadBearerAuthOptions {
  /** When supplied, every rejected read increments `read_auth_rejections{reason}`. */
  metrics?: MetricsRegistry;
  /** Clock for the log rate limit. Defaults to `Date.now`. Injectable for tests. */
  now?: () => number;
}

/**
 * Bearer auth for the read surface (GET/HEAD on `/api/*` and `/metrics`).
 *
 * Other methods pass through untouched: the mutating routes keep their own
 * gates (trigger bearer token, HMAC), so this middleware never changes who
 * can write.
 *
 * `expectedToken` has three handled states:
 *   - a non-blank string: reads need `Bearer <token>`. The token is trimmed,
 *     the same as `bearerAuth` trims its expected token.
 *   - `undefined` (the orchestrator passes this when OPS_READ_TOKEN is
 *     unset): fails closed. Every read gets the same 401 as a wrong token,
 *     so the client cannot tell the two cases apart. The first rejected read
 *     logs `http.read-auth-unconfigured` once per middleware instance (one
 *     per process in production), so operators can. The service still boots
 *     and `/health` stays public.
 *   - a blank or whitespace-only string: throws `MissingAuthTokenError` at
 *     construction, the same as `bearerAuth`. (The orchestrator already
 *     refuses to boot on a set-but-blank OPS_READ_TOKEN.)
 *
 * Any other runtime type (a number, a boxed `String`, null) is outside the
 * declared type and throws a `TypeError` at construction.
 *
 * Every rejected read increments `read_auth_rejections{reason}` when
 * `opts.metrics` is supplied. With a configured token, a rejected read also
 * logs `http.read-auth-rejected` (warn), at most once per
 * `READ_AUTH_REJECT_LOG_INTERVAL_MS` per middleware instance; the line
 * carries `suppressed`, the number of rejections not logged since the last
 * line. Neither the counter nor the log carries the presented header.
 */
export function readBearerAuth(
  expectedToken: string | undefined,
  logger: Logger,
  opts: ReadBearerAuthOptions = {},
): MiddlewareHandler {
  const { metrics } = opts;
  const now = opts.now ?? Date.now;
  const rawToken: unknown = expectedToken;
  if (rawToken !== undefined && typeof rawToken !== "string") {
    throw new TypeError(
      `readBearerAuth: expected token must be a string or undefined, got ${Object.prototype.toString.call(rawToken)}`,
    );
  }
  if (rawToken === undefined) {
    let unconfiguredLogged = false;
    return async (c, next) => {
      if (!isReadMethod(c.req.method)) {
        await next();
        return;
      }
      metrics?.inc("read_auth_rejections", { reason: "unconfigured" });
      if (!unconfiguredLogged) {
        unconfiguredLogged = true;
        // No `msg` key in meta: the logger spreads meta after `msg`, so a
        // `msg` here would overwrite the event name.
        logger.error("http.read-auth-unconfigured", {
          detail: `${READ_TOKEN_ENV_VAR} unset — every /api/* and /metrics read returns 401`,
          method: c.req.method,
          path: c.req.path,
        });
      }
      return c.json({ error: "unauthorized" }, 401);
    };
  }
  const expected = rawToken.trim();
  if (!expected) {
    throw new MissingAuthTokenError(READ_TOKEN_ENV_VAR, "readBearerAuth");
  }
  // Rate-limit state for `http.read-auth-rejected`. `lastLoggedAt` starts
  // as null so the first rejection always logs.
  let lastLoggedAt: number | null = null;
  let suppressed = 0;
  return async (c, next) => {
    if (!isReadMethod(c.req.method)) {
      await next();
      return;
    }
    const check = checkPresentedToken(c.req.header("Authorization"), expected);
    if (check !== "ok") {
      metrics?.inc("read_auth_rejections", { reason: check });
      const at = now();
      if (
        lastLoggedAt === null ||
        at - lastLoggedAt >= READ_AUTH_REJECT_LOG_INTERVAL_MS
      ) {
        lastLoggedAt = at;
        // No `msg` key in meta (see the unconfigured branch above), and
        // never the presented header: only the reason class.
        logger.warn("http.read-auth-rejected", {
          reason: check,
          method: c.req.method,
          path: c.req.path,
          suppressed,
        });
        suppressed = 0;
      } else {
        suppressed += 1;
      }
      return c.json({ error: "unauthorized" }, 401);
    }
    await next();
  };
}

function isReadMethod(method: string): boolean {
  const upper = method.toUpperCase();
  return upper === "GET" || upper === "HEAD";
}
