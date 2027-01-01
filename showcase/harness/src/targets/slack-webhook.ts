import type {
  Logger,
  RenderedMessage,
  Target,
  TargetConfig,
} from "../types/index.js";

export interface SlackWebhookOptions {
  logger: Logger;
  env?: Readonly<Record<string, string | undefined>>;
  fetchImpl?: typeof fetch;
  /**
   * Total number of attempts before giving up. `maxRetries = 3` means up
   * to 3 *attempts* (NOT 1 + 3). Named for backwards compatibility with
   * earlier callers; consider reading as "max attempts".
   */
  maxRetries?: number;
  /** Override the backoff sleep; useful for tests. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Cap exponential backoff so a long-running upstream outage doesn't stall
 * the alert pipeline for minutes at a time. 30s matches the cap applied
 * to Retry-After parsing below.
 */
const MAX_BACKOFF_MS = 30_000;

/**
 * Floor applied when a caller-provided Retry-After parses to a value
 * below this threshold (including `Retry-After: 0`, which is legal per
 * RFC 7231 and means "retry immediately"). Without the floor, `sleep(0)`
 * returns on the next microtask and the retry loop spins at CPU speed,
 * burning through `maxAttempts` in milliseconds and defeating the
 * backoff contract. Mirrors the same floor in `storage/pb-client.ts`.
 */
const MIN_RETRY_AFTER_MS = 100;

function exponentialBackoffMs(attempt: number): number {
  return Math.min(2 ** attempt * 100, MAX_BACKOFF_MS);
}

/**
 * Parse an RFC 7231 `Retry-After` seconds value. Date form is NOT
 * supported — Slack's incoming webhooks always return seconds, and a
 * date-form value from a misbehaving proxy would otherwise parse as NaN
 * and fall through to exponential backoff (acceptable).
 *
 * Returned value is clamped to `[MIN_RETRY_AFTER_MS, MAX_BACKOFF_MS]`:
 * the lower floor prevents a `Retry-After: 0` directive from spinning
 * the retry loop at CPU speed; the upper cap prevents a misbehaving
 * upstream from stalling the alert pipeline for minutes.
 */
function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  const parsed = Math.min(Math.floor(seconds * 1000), MAX_BACKOFF_MS);
  return Math.max(MIN_RETRY_AFTER_MS, parsed);
}

/**
 * Valid alias pattern. Aliases appear in YAML `webhook:` fields and are
 * normalized into env var names. We accept the common `kebab-case` /
 * `snake_case` / alphanumeric shapes and reject anything else — a typo
 * like `oss_alerts!` or `oss alerts` would otherwise produce a garbage
 * env var name that Railway silently rejects.
 */
const ALIAS_RE = /^[A-Za-z0-9_-]+$/;

/**
 * Normalize a webhook alias into an env var name. Dashes are normalized
 * to underscores BEFORE upper-casing because `SLACK_WEBHOOK_OSS-ALERTS`
 * is rejected by Railway's env UI (and most POSIX shells). After
 * normalization, `oss-alerts`, `oss_alerts`, and `OSS_ALERTS` all map to
 * `SLACK_WEBHOOK_OSS_ALERTS`.
 */
export function aliasToEnvVar(alias: string): string {
  return `SLACK_WEBHOOK_${alias.replace(/-/g, "_").toUpperCase()}`;
}

export function createSlackWebhookTarget(opts: SlackWebhookOptions): Target {
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  // Clamp to at least 1 attempt so a caller passing `maxRetries: 0`
  // doesn't silently bypass the retry loop — which would return
  // `undefined` and make the dispatcher treat a non-delivery as a
  // successful send (dedupe poisoning). The post-loop throw below is
  // defense-in-depth for the same concern.
  const maxAttempts = Math.max(1, opts.maxRetries ?? 3);
  const sleep =
    opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  // Warn-once-per-alias on first resolution so operators can spot a
  // mismatch between their YAML `webhook:` alias and the Railway env
  // var name at runtime. Normalization (dash → underscore) is a common
  // source of silent misconfigs.
  const warnedAliases = new Set<string>();

  function resolveWebhook(alias: string | undefined): string | undefined {
    if (!alias) return undefined;
    if (!ALIAS_RE.test(alias)) {
      opts.logger.warn("slack-webhook.invalid-alias-shape", {
        reason: "alias-shape",
        webhook: alias,
        expected: ALIAS_RE.source,
      });
      return undefined;
    }
    const varName = aliasToEnvVar(alias);
    if (!warnedAliases.has(alias)) {
      warnedAliases.add(alias);
      opts.logger.info("slack-webhook.alias-resolved", {
        webhook: alias,
        envVar: varName,
      });
    }
    return env[varName];
  }

  return {
    kind: "slack_webhook",
    /**
     * Delivery contract (consumed by alert-engine):
     *   - Successful delivery: resolves with `void`.
     *   - Missing webhook env var: THROWS. Previously this returned
     *     `void` (silent no-op) which caused the engine's
     *     `sendToTargets` helper to treat the call as a successful
     *     delivery — it then recorded a dedupe entry, poisoning the
     *     dedupe table. A real alert for the same rule during the
     *     rate-limit window would be suppressed even though nothing
     *     ever reached Slack. A misconfigured env var, a webhook
     *     rotation rename, or a typoed `webhook:` alias would all
     *     silently swallow alerts. Now we throw so the engine treats
     *     this as a target failure and does NOT record dedupe.
     *   - Any other failure (network exhausted, 4xx, 429-exhausted,
     *     5xx-exhausted): throws. The engine's `sendToTargets` uses
     *     these throws to decide whether to record dedupe state —
     *     success implies at-least-one delivery, throw implies none.
     */
    async send(rendered: RenderedMessage, config: TargetConfig): Promise<void> {
      const webhookUrl = resolveWebhook(config.webhook);
      if (!webhookUrl) {
        const alias = config.webhook ?? "(unset)";
        opts.logger.error("slack-webhook.env-unset", {
          reason: "webhook-env-unset",
          webhook: alias,
          envVar:
            config.webhook && ALIAS_RE.test(config.webhook)
              ? aliasToEnvVar(config.webhook)
              : null,
        });
        throw new Error(
          `slack-webhook env var for alias "${alias}" is not set — alert not delivered`,
        );
      }

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        let res: Response;
        try {
          res = await fetchImpl(webhookUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(rendered.payload),
          });
        } catch (err) {
          // Network-level failures (TypeError: fetch failed, AbortError,
          // DNS fail) are transient — treat them exactly like a 5xx.
          opts.logger.warn("slack-webhook.network-error", {
            attempt,
            err: String(err),
          });
          if (attempt < maxAttempts) {
            await sleep(exponentialBackoffMs(attempt));
            continue;
          }
          opts.logger.error("slack-webhook.network-exhausted", {
            attempts: attempt,
            err: String(err),
          });
          // Throw so the alert engine records target-failed (not a
          // silent no-op that looks like a successful send).
          throw err;
        }

        if (res.ok) return;

        // 3xx: Slack incoming webhooks don't redirect in practice, but if
        // a proxy in front emits a 3xx the default fetch behavior already
        // follows it (so we'd normally see the final status here). A raw
        // 3xx reaching this branch means redirect=manual or a broken
        // proxy — treat as a permanent failure and throw so the engine
        // records target-failed instead of silently dropping the alert
        // (prior behavior: loop exhausted with no branch, returned
        // undefined, engine recorded a successful delivery → dedupe
        // poisoning).
        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get("location");
          opts.logger.error("slack-webhook.unexpected-redirect", {
            status: res.status,
            location,
          });
          throw new Error(
            `slack-webhook received unexpected ${res.status} redirect (location=${location ?? "(none)"}) — not delivered`,
          );
        }

        if (res.status === 429) {
          // Respect Retry-After when present; otherwise fall back to
          // the same exponential backoff we use for 5xx.
          const retryAfterMs =
            parseRetryAfterMs(res.headers.get("retry-after")) ??
            exponentialBackoffMs(attempt);
          opts.logger.warn("slack-webhook.rate-limited", {
            attempt,
            retryAfterMs,
          });
          if (attempt < maxAttempts) {
            // Drain the body before sleeping so undici can return the
            // socket to the pool. Without this, a sustained 429 burst
            // leaves sockets in a CLOSE_WAIT-like state until GC and can
            // exhaust the connection pool. Mirrors pb-client's drain.
            await res.text().catch(() => "");
            await sleep(retryAfterMs);
            continue;
          }
          opts.logger.error("slack-webhook.429-exhausted", {
            attempts: attempt,
          });
          throw new Error(
            `slack-webhook rate-limited (429) after ${attempt} attempts`,
          );
        }

        if (res.status >= 400 && res.status < 500) {
          // 404/403/other 4xx = permanent. Log and throw so the engine
          // records a target-failed outcome and does not mark the alert
          // as delivered.
          const text = await res.text().catch(() => "");
          // Slice by code point, not UTF-16 code unit: an astral character
          // (e.g. an emoji echoed from the rejected payload) landing on the
          // 200-unit boundary would otherwise log a lone surrogate.
          const chars = Array.from(text);
          opts.logger.warn("slack-webhook.4xx", {
            status: res.status,
            body:
              chars.length > 200 ? chars.slice(0, 200).join("") + "…" : text,
          });
          throw new Error(
            `slack-webhook rejected with ${res.status} (non-retryable)`,
          );
        }

        // 5xx: retry with bounded exponential backoff (cap 30s).
        if (attempt < maxAttempts) {
          // Drain the body before sleeping so undici can return the
          // socket to the pool — same CLOSE_WAIT leak concern as the 429
          // branch above.
          await res.text().catch(() => "");
          await sleep(exponentialBackoffMs(attempt));
          continue;
        }
        opts.logger.error("slack-webhook.5xx-exhausted", {
          status: res.status,
          attempts: attempt,
        });
        // Throw so the alert engine sees target-failed and we don't
        // update dedupe state as if the alert was delivered.
        throw new Error(
          `slack-webhook failed with ${res.status} after ${attempt} attempts`,
        );
      }

      // Defense-in-depth: every branch inside the loop either `return`s
      // on success or `throw`s on exhaustion, so we should never reach
      // this point. The `Math.max(1, ...)` clamp on maxAttempts above
      // also guarantees the loop executes at least once. Throw rather
      // than falling through — a silent `return undefined` would make
      // the dispatcher treat this as a successful send (dedupe
      // poisoning).
      throw new Error(
        "slack-webhook: unreachable — retry loop exited without sending (maxAttempts clamp violated?)",
      );
    },
  };
}
