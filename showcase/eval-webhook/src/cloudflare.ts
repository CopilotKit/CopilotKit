import { createHash, timingSafeEqual } from "node:crypto";
import type { MiddlewareHandler } from "hono";

/**
 * The origin lock for eval-webhook behind Cloudflare. Railway answers anyone
 * who connects to the service directly, so the service itself refuses
 * requests that did not come through Cloudflare: Cloudflare adds
 * X-Origin-Auth (a shared secret, set by a request header transform rule) to
 * every request it forwards.
 *
 *   SHOWCASE_CLOUDFLARE unset, empty or 0: off, exactly as without it
 *   SHOWCASE_CLOUDFLARE=1: enforce. A request without the right X-Origin-Auth gets 403
 *   SHOWCASE_CLOUDFLARE=log: watch only. Such a request is served, and logged as it
 *     would be refused (would_block)
 *
 * Any other value, or 1 or log without SHOWCASE_CLOUDFLARE_SECRET, stops the
 * service at start: it never runs unprotected by mistake. /health and
 * /api/health are exempt (Railway's health checks and the verify-deploy probe
 * do not pass through Cloudflare).
 */

export const CLOUDFLARE_ENV = "SHOWCASE_CLOUDFLARE";
export const CLOUDFLARE_SECRET_ENV = "SHOWCASE_CLOUDFLARE_SECRET";
export const ORIGIN_HEADER = "x-origin-auth";
/** Matched against the raw request path: no decoding, no case folding. */
export const ORIGIN_EXEMPT_PATHS: ReadonlySet<string> = new Set([
  "/health",
  "/api/health",
]);

export type CloudflareMode = "enforce" | "log";
export interface CloudflareLock {
  mode: CloudflareMode;
  secret: string;
}

/** The origin lock SHOWCASE_CLOUDFLARE asks for, or null when it is off. Throws when it cannot be honored. */
export function cloudflareLock(
  env: Record<string, string | undefined>,
): CloudflareLock | null {
  const flag = (env[CLOUDFLARE_ENV] ?? "").trim();
  if (flag === "" || flag === "0") return null;
  if (flag !== "1" && flag !== "log") {
    throw new Error(
      `${CLOUDFLARE_ENV} must be 0, 1 or log (got "${flag.slice(0, 20)}")`,
    );
  }
  const secret = (env[CLOUDFLARE_SECRET_ENV] ?? "").trim();
  if (!secret) {
    throw new Error(
      `${CLOUDFLARE_SECRET_ENV} is not set: ${CLOUDFLARE_ENV}=${flag} needs it (the X-Origin-Auth value Cloudflare sends). Refusing to start unprotected`,
    );
  }
  return { mode: flag === "1" ? "enforce" : "log", secret };
}

const sha = (s: string) => createHash("sha256").update(s).digest();

/** Is `header` exactly the secret? Both sides are hashed first, so the comparison takes the same time whatever the input. */
export function originAuthMatches(
  header: string | undefined,
  secret: string,
): boolean {
  return timingSafeEqual(sha(header ?? ""), sha(secret)) && secret.length > 0;
}

/**
 * Hono middleware: every request but /health and /api/health must carry the
 * right X-Origin-Auth, else 403 (enforce) or served and logged (log).
 */
export function originLock(lock: CloudflareLock): MiddlewareHandler {
  return async (c, next) => {
    // The raw path, before Hono decodes it: /%68ealth is not /health here.
    const path = new URL(c.req.url).pathname;
    if (ORIGIN_EXEMPT_PATHS.has(path)) return next();
    const header = c.req.header(ORIGIN_HEADER);
    if (originAuthMatches(header, lock.secret)) return next();
    const ua = c.req.header("user-agent");
    console.log(
      JSON.stringify({
        event: "origin_refused",
        mode: lock.mode,
        would_block: true,
        reason: header == null ? "no_header" : "wrong_header",
        method: c.req.method,
        path: path.slice(0, 200),
        user_agent: ua ? ua.slice(0, 200) : null,
      }),
    );
    if (lock.mode === "log") return next();
    // The body is never read: close the connection so it is not taken for the next request.
    return c.text("forbidden\n", 403, { Connection: "close" });
  };
}
