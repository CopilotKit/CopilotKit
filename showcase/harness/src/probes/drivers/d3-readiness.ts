import { requireBrowserGuest } from "../../browser-policy.js";
import { promises as fs } from "node:fs";
import { z } from "zod";
import { truncateUtf8 } from "../../render/filters.js";
import { showcaseShapeSchema } from "../discovery/railway-services.js";
import type { ProbeDriver } from "../types.js";
import type { Logger, ProbeContext, ProbeResult } from "../../types/index.js";
import type { BrowserPool } from "../helpers/browser-pool.js";
import { clearRemoteThreads } from "../helpers/clear-remote-threads.js";

/**
 * Phase 4B.1 — e2e-demos driver.
 *
 * Fans out across every declared demo of a showcase service and emits one
 * `e2e:<slug>/<featureId>` side row per demo, plus an aggregate primary
 * `e2e-demos:<slug>` result. Unlike `e2e-smoke` (which runs a focused L3/L4
 * chat round-trip against two specific demos), this driver visits EVERY
 * `/demos/<featureId>` route declared in the registry and asserts that the
 * page reaches a structural "ready" state (the CopilotKit chat input
 * rendering). The dashboard's per-cell `e2e:<slug>/<featureId>` lookup
 * (see `shell-dashboard/src/lib/live-status.ts#resolveCell` /
 * `keyFor("e2e", slug, featureId)`) consumes each side row.
 *
 * Why a second driver instead of extending e2e-smoke:
 *   - e2e-smoke is expensive (chat round-trip, LLM inference per demo) and
 *     targeted at the two canonical demos. Running it on every demo would
 *     multiply infra cost by ~20x per service.
 *   - e2e-demos is cheap (goto + structural selector) and is the right
 *     granularity for per-cell green/red dots on the dashboard matrix.
 *
 * Structural signal:
 *   - Prefer `[data-testid="copilot-chat-input"]` (the canonical testid the
 *     CopilotKit React packages emit).
 *   - Fallback to `input[placeholder="Type a message"]` for showcases that
 *     haven't yet added the testid.
 *   - Final fallback: navigation succeeding (no thrown page.goto) is
 *     considered structurally green — better than false-red for services
 *     whose chat UI uses a different DOM shape but still loads cleanly.
 *
 * Empty demos list short-circuits without touching chromium.
 *
 * Pluggable launcher: production default dynamically imports `playwright`;
 * unit tests inject a fake launcher + fake page so no real browser is
 * required. Mirrors the e2e-smoke pattern for consistency.
 */

const inputSchema = z
  .object({
    key: z.string().min(1),
    backendUrl: z.string().url().optional(),
    publicUrl: z.string().url().optional(),
    name: z.string().optional(),
    demos: z.array(z.string()).optional(),
    shape: showcaseShapeSchema.optional(),
    // Optional outer-cap (ms) conveyed by the fleet enumerator so the worker's
    // pooled demos driver reads the YAML `timeout_ms` from the payload (the
    // worker never sets the legacy `E2E_DEMOS_TIMEOUT_MS` env). See the
    // `TIMEOUT_ENV_VAR` resolution-order block.
    timeout_ms: z.number().int().positive().optional(),
  })
  .passthrough()
  .refine((v) => !!(v.backendUrl ?? v.publicUrl), {
    message: "backendUrl or publicUrl is required",
    path: ["backendUrl"],
  });

type E2eDemosDriverInput = z.infer<typeof inputSchema>;

/**
 * Aggregate signal carried on the primary `e2e-demos:<slug>` ProbeResult.
 *
 *   - `shape: "package"` — normal fan-out. `failed` lists the demo ids
 *     that flipped red. `errorDesc` may be set on aggregate-level failures
 *     (e.g. chromium launch failure) where no per-demo rows were produced.
 */
export interface E2eDemosAggregateSignal {
  shape: "package";
  slug: string;
  backendUrl: string;
  total: number;
  passed: number;
  failed: string[];
  note?: string;
  /**
   * Present only on aggregate-level failures that prevented per-demo
   * checks from running (e.g. `"launcher-error"` when chromium itself
   * failed to launch). Keyed vocabulary so alert rules / dashboards can
   * branch on a stable discriminator instead of parsing prose.
   */
  errorDesc?: string;
  /** Free-form failure detail for aggregate-level failures. */
  failureSummary?: string;
}

/** Per-demo side-emit signal carried on each `e2e:<slug>/<featureId>` row. */
export interface E2eDemosFeatureSignal {
  slug: string;
  featureId: string;
  backendUrl: string;
  /**
   * Canonical URL the probe navigated to. Absent for informational cells
   * (demos without a `route:` field in the registry — e.g. `cli-start`,
   * which is a command-cell with a `command:` field and no UI route).
   * Those rows short-circuit green without a goto, so `url` is omitted
   * rather than synthesised against a non-existent path.
   */
  url?: string;
  /**
   * Free-form note describing why a green row was emitted without a goto
   * (e.g. `"informational cell, skipped goto"`). Absent on rows that
   * actually exercised a navigation.
   */
  note?: string;
  /**
   * Human-readable failure message on red rows. Carries the underlying
   * error text (e.g. `"net::ERR_CONNECTION_REFUSED"`, playwright timeout
   * message, selector-not-found) truncated to the Slack-safe budget. The
   * dashboard and alert templates render this as the failure reason;
   * keyed taxonomy (goto vs selector vs abort) lives on `errorClass`.
   */
  errorDesc?: string;
  /** Keyed failure class: `"goto-error"`, `"selector-error"`, `"abort"`. */
  errorClass?: string;
}

/**
 * Minimal Page surface the driver relies on. Mirrors e2e-smoke's E2ePage
 * but trimmed to the two calls this driver actually makes (goto +
 * waitForSelector). Separate name so the two drivers' type tree stays
 * independent — a future change to e2e-smoke's surface won't leak here.
 */
export interface E2eDemosPage {
  goto(
    url: string,
    opts?: { waitUntil?: "networkidle" | "domcontentloaded"; timeout?: number },
  ): Promise<unknown>;
  waitForSelector(
    selector: string,
    opts?: { timeout?: number; state?: "visible" },
  ): Promise<unknown>;
  close(): Promise<void>;
}

export interface E2eDemosBrowserContext {
  newPage(): Promise<E2eDemosPage>;
  close(): Promise<void>;
}

export interface E2eDemosBrowser {
  newContext(): Promise<E2eDemosBrowserContext>;
  close(): Promise<void>;
}

export type E2eDemosBrowserLauncher = (
  abortSignal?: AbortSignal,
) => Promise<E2eDemosBrowser>;

/**
 * Per-demo metadata surfaced by the resolver. `route` is the path segment
 * the driver navigates to (e.g. `/demos/agentic-chat`); absence means the
 * demo is an informational cell (e.g. `cli-start` — a command-cell with
 * a `command:` field and no UI route) and must be short-circuited green
 * without a goto. Keep this intentionally narrow: adding new fields here
 * widens the resolver contract and would force all callers (including the
 * in-band `input.demos` path) to change.
 */
export interface E2eDemoEntry {
  id: string;
  /** Route path (e.g. `/demos/agentic-chat`). Absent → informational cell. */
  route?: string;
}

/**
 * Resolver that maps a service slug to its declared demos (registry
 * lookup). Returns the richer `E2eDemoEntry` shape so the driver can
 * distinguish demos that should be navigated to from informational cells
 * that have no UI route.
 */
export type E2eDemosResolver = (slug: string) => Promise<E2eDemoEntry[]>;

export interface E2eDemosDriverDeps {
  launcher?: E2eDemosBrowserLauncher;
  pageTimeoutMs?: number;
  timeoutMs?: number;
  demosResolver?: E2eDemosResolver;
}

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_PAGE_TIMEOUT_MS = 30 * 1000;

/**
 * Env-var override for the driver's internal hard-cap. Read PER `run()`
 * call against `ctx.env` so the orchestrator can thread the per-probe
 * `cfg.timeout_ms` from `e2e-demos.yml` into the singleton driver
 * registration without rebuilding the driver.
 *
 * Why this knob exists: drivers are registered as singletons at
 * orchestrator boot (BEFORE probe configs are loaded), so we can't pass
 * `cfg.timeout_ms` straight into `createE2eDemosDriver({ timeoutMs: ... })`
 * — by the time the loader knows the YAML's `timeout_ms`, the singleton
 * is already wired into the registry. Reading from `ctx.env` per-call
 * lets the orchestrator set `process.env.E2E_DEMOS_TIMEOUT_MS` from the
 * loaded probe config so the driver's internal cap aligns with the
 * invoker's outer race (1_200_000ms in production today).
 *
 * Resolution order (highest precedence first):
 *   1. `ctx.env.E2E_DEMOS_TIMEOUT_MS` — orchestrator-threaded YAML value
 *      (legacy in-process path).
 *   2. `input.timeout_ms` — per-job cap conveyed by the fleet enumerator
 *      (`createE2eDemosServiceEnumerator`), since the fleet worker never sets
 *      the env var.
 *   3. `deps.timeoutMs` — explicit per-driver override (used by tests).
 *   4. `DEFAULT_TIMEOUT_MS` — fallback (5 min).
 *
 * Env values that don't parse as positive integers fall through to the
 * dep / default — a typo'd env var must NOT silently disable the cap.
 */
const TIMEOUT_ENV_VAR = "E2E_DEMOS_TIMEOUT_MS";

/**
 * Structural-ready selectors. A demo is considered green if ANY one of these
 * resolves within the page timeout — they are combined into a single compound
 * CSS selector (`READY_SELECTOR_COMPOUND`) and matched simultaneously by one
 * `waitForSelector` call, so there is no per-selector ordering at match time.
 * Kept as a const array so the production config and the unit tests agree on
 * the exact set — a refactor that adds/removes an entry surfaces as a test
 * diff. The list-order rationale below is for human readability only.
 *
 * Selector rationale (kept in lockstep with `conversation-runner.ts`'s
 * CHAT_INPUT_SELECTORS — this driver only checks visibility so the
 * div-wrapper testid wouldn't actually break it, but matching the set
 * keeps a single mental model for both probes):
 *   1. CopilotKit V2 canonical textarea testid — the actual `<textarea>`
 *      inside the V2 chat input. Strictest, fillable signal.
 *   2. Scoped descendant — any `<textarea>` nested under the V2 wrapper
 *      `[data-testid="copilot-chat-input"]`, for V2 UIs whose textarea
 *      doesn't carry its own testid.
 *   3. V2 chat-toggle testid — the launcher button for popup/sidebar UIs
 *      whose composer mounts only after the panel opens.
 *   4. Bare `textarea` — covers V1 CopilotKit and generic chat UIs whose
 *      composer is a plain `<textarea>` without a testid.
 *   5. Default placeholder — input-element composers whose UI uses
 *      `<input placeholder="Type a message">` instead of a textarea.
 *   6-7. Generic chat-affordance fallbacks (`input[type="text"]`,
 *      `[role="textbox"]`). Custom-composer demos (e.g. `headless-simple`,
 *      `headless-complete`) build their own UI on top of `useAgent`, so they
 *      lack both the testid and the default placeholder but still render a
 *      text input / ARIA textbox.
 *   8. Auth sign-in card — `/demos/auth` renders a sign-in surface BEFORE the
 *      chat input mounts; the testid signals "demo route booted" pre-auth.
 *      A match on any of these is enough structural evidence that the demo
 *      route booted.
 */
const READY_SELECTORS = [
  '[data-testid="copilot-chat-textarea"]',
  '[data-testid="copilot-chat-input"] textarea',
  '[data-testid="copilot-chat-toggle"]',
  "textarea",
  'input[placeholder="Type a message"]',
  'input[type="text"]',
  '[role="textbox"]',
  // /demos/auth (and any future demo using the same pattern) renders a
  // sign-in card BEFORE mounting the chat surface — the chat-input
  // testids only appear post-authentication. Treat the SignInCard as a
  // valid "demo mounted" signal so the readiness probe doesn't time
  // out on the auth landing state. Per-demo end-to-end auth flow is
  // covered by auth.spec.ts (e2e-demos), not this readiness probe.
  '[data-testid="auth-sign-in-card"]',
] as const;

/** Compound CSS selector: Playwright matches ANY of the comma-separated
 *  selectors simultaneously, so a single `waitForSelector` call replaces
 *  the old sequential loop (which gave each selector the full remaining
 *  budget, starving subsequent selectors of time). */
const READY_SELECTOR_COMPOUND = READY_SELECTORS.join(", ");

const defaultLauncher: E2eDemosBrowserLauncher = async (
  _abortSignal?: AbortSignal,
): Promise<E2eDemosBrowser> => {
  // _abortSignal is ignored here: the default launcher dedicates a
  // chromium per call and lets the driver's finally block close it. The
  // pooled launcher (createPooledE2eDemosLauncher) is the path that
  // actually needs prompt release on abort.
  const mod = (await import("playwright")) as typeof import("playwright");
  const browser = await mod.chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  return {
    async newContext(): Promise<E2eDemosBrowserContext> {
      const ctx = await browser.newContext({
        extraHTTPHeaders: { "X-AIMock-Strict": "true" },
      });
      return {
        async newPage(): Promise<E2eDemosPage> {
          const page = await ctx.newPage();
          return {
            goto: (url, opts) => page.goto(url, opts),
            waitForSelector: (sel, opts) => page.waitForSelector(sel, opts),
            close: () => page.close(),
          };
        },
        close: () => ctx.close(),
      };
    },
    close: () => browser.close(),
  };
};

export function createPooledE2eDemosLauncher(
  pool: BrowserPool,
  logger?: { warn(event: string, meta?: Record<string, unknown>): void },
): E2eDemosBrowserLauncher {
  return async (abortSignal?: AbortSignal): Promise<E2eDemosBrowser> => {
    // CONTEXT-POOLED model: each newContext() checks out a pooled
    // BrowserContext (X-AIMock-Strict centralized in the pool) and the
    // wrapper's close() releases it. The abort closure re-targets onto the
    // open contexts: on abort it closes each one (each close() releases its
    // pooled context). There is no Browser held to release. This still solves
    // the pool-starvation race — Promise.race in the invoker abandons the
    // driver promise while the driver continues iterating demos with pooled
    // contexts held; without this listener those contexts stay in-use across
    // probe ticks and the cap stays saturated.
    let aborted = false;
    const openContexts = new Set<{ close(): Promise<void> }>();

    const closeAllOpenContexts = (): void => {
      if (aborted) return;
      aborted = true;
      const ctxCount = openContexts.size;
      const stats = pool.stats();
      logger?.warn("probe.e2e-demos.pool-abort-release", {
        openContexts: ctxCount,
        poolAvailable: stats.available,
        poolInUse: stats.inUse,
        poolSize: stats.size,
      });
      const contextClosePromises = Array.from(openContexts).map((ctx) =>
        ctx.close().catch(() => {}),
      );
      void Promise.allSettled(contextClosePromises).then(() => {
        logger?.warn("probe.e2e-demos.pool-abort-released", {
          closedContexts: ctxCount,
          poolAvailable: pool.stats().available,
        });
      });
    };

    // Capture the listener so launcher-level close() can detach it: without
    // removeEventListener a post-completion abort would fire the handler after
    // the run returned, leaking the listener for the signal's lifetime.
    let detachAbort: (() => void) | undefined;
    if (abortSignal) {
      if (abortSignal.aborted) {
        aborted = true;
        logger?.warn("probe.e2e-demos.pool-pre-aborted-release");
      } else {
        abortSignal.addEventListener("abort", closeAllOpenContexts, {
          once: true,
        });
        detachAbort = () =>
          abortSignal.removeEventListener("abort", closeAllOpenContexts);
      }
    }

    return {
      async newContext(): Promise<E2eDemosBrowserContext> {
        const ctx = await pool.acquire();
        // If the signal was already aborted at launcher construction (the
        // pre-aborted branch never attached the live abort listener), a context
        // opened now would never be closed by the abort path. Release it
        // immediately and refuse so it cannot leak into a torn-down run.
        if (aborted) {
          await pool.release(ctx).catch(() => {});
          throw new Error("e2e-demos launcher aborted");
        }
        const ctxHandle = { close: () => pool.release(ctx) };
        openContexts.add(ctxHandle);
        return {
          async newPage(): Promise<E2eDemosPage> {
            const page = await ctx.newPage();
            return {
              goto: (url, opts) => page.goto(url, opts),
              waitForSelector: (sel, opts) => page.waitForSelector(sel, opts),
              close: () => page.close(),
            };
          },
          close: async () => {
            openContexts.delete(ctxHandle);
            await pool.release(ctx);
          },
        };
      },
      // Launcher-level close releases nothing itself (each context releases
      // itself) but detaches the abort listener so a post-completion abort
      // can't fire the handler after the run returned.
      close: async () => {
        detachAbort?.();
      },
    };
  };
}

/**
 * Default demos resolver. Reads `registry.json` once (memoised in-closure)
 * and extracts `integrations[].slug → demos[].id`. Production runtime gets
 * the file from `/app/data/registry.json` (copied in by the Dockerfile);
 * tests override via `REGISTRY_JSON_PATH` on ctx.env.
 *
 * Logging taxonomy (mirrors `loadDemosMap` in railway-services.ts so a
 * grep across the orchestrator surfaces both call paths):
 *   - `probe.e2e-demos.registry-read-failed` — fs.readFile threw. Logged
 *     at `info` for ENOENT (steady-state in dev where the registry isn't
 *     mounted yet) and `warn` for everything else (permission denied,
 *     IO error, AbortError). Returns demos: [] for every slug.
 *   - `probe.e2e-demos.registry-parse-failed` — JSON.parse threw on the
 *     bytes we read. Always `warn` (a corrupt registry is never expected
 *     steady-state). Returns demos: [].
 *   - `probe.e2e-demos.registry-shape-invalid` — root parse value isn't
 *     a plain object (null / array / scalar). Always `warn`. Returns
 *     demos: [].
 *
 * Cache lifetime: the closure-level Map is allocated per
 * `createDefaultDemosResolver()` call. The driver builds a FRESH resolver
 * inside `run()` (`deps.demosResolver ?? createDefaultDemosResolver(...)`)
 * each invocation, so within a single tick the cache short-circuits
 * subsequent same-slug lookups but across ticks the cache is discarded
 * and the registry is re-read — intentional, so a registry update
 * mid-tick takes effect on the next tick without a driver restart.
 * Hoisting the cache to module scope would make the registry stale
 * forever after first read, so we keep it per-`run()`.
 */
function createDefaultDemosResolver(
  env: Readonly<Record<string, string | undefined>>,
  logger: Logger,
): E2eDemosResolver {
  let cache: Map<string, E2eDemoEntry[]> | null = null;
  return async (slug: string): Promise<E2eDemoEntry[]> => {
    if (cache === null) {
      const override = env.REGISTRY_JSON_PATH;
      // Production fallback path. Previously wrapped in `path.resolve()`,
      // which is a no-op for an absolute path; dropped the wrap to keep
      // the constant greppable and to mirror railway-services.ts.
      const fallback = "/app/data/registry.json";
      const registryPath = override ?? fallback;
      let raw: string;
      try {
        raw = await fs.readFile(registryPath, "utf-8");
      } catch (err) {
        // Bucket: ENOENT is steady-state in local dev where the
        // registry isn't mounted. Downgrade to `info` so the alert
        // stream isn't pulsed every tick. Permission/IO/abort errors
        // stay at `warn`. Mirrors railway-services.ts:loadDemosMap.
        const code =
          err && typeof err === "object" && "code" in err
            ? (err as { code?: unknown }).code
            : undefined;
        const meta = {
          slug,
          path: registryPath,
          err: err instanceof Error ? err.message : String(err),
        };
        if (code === "ENOENT") {
          logger.info("probe.e2e-demos.registry-read-failed", meta);
        } else {
          logger.warn("probe.e2e-demos.registry-read-failed", meta);
        }
        cache = new Map();
        return cache.get(slug) ?? [];
      }
      let parsedUnknown: unknown;
      try {
        parsedUnknown = JSON.parse(raw);
      } catch (err) {
        // Distinct log key from read-failure so operators can tell
        // "file is corrupt" from "file isn't there" without parsing
        // error strings.
        logger.warn("probe.e2e-demos.registry-parse-failed", {
          slug,
          path: registryPath,
          err: err instanceof Error ? err.message : String(err),
        });
        cache = new Map();
        return cache.get(slug) ?? [];
      }
      // Shape guard: `JSON.parse("null")` returns null, `JSON.parse("42")`
      // returns 42, `JSON.parse("[]")` returns an array. Any of these
      // would crash the `for (const it of parsed.integrations ?? [])`
      // loop below with a TypeError on property access. Reject anything
      // that isn't a plain object root.
      if (
        parsedUnknown === null ||
        typeof parsedUnknown !== "object" ||
        Array.isArray(parsedUnknown)
      ) {
        logger.warn("probe.e2e-demos.registry-shape-invalid", {
          slug,
          path: registryPath,
          rootType: parsedUnknown === null ? "null" : typeof parsedUnknown,
          isArray: Array.isArray(parsedUnknown),
        });
        cache = new Map();
        return cache.get(slug) ?? [];
      }
      const parsed = parsedUnknown as {
        integrations?: Array<{
          slug?: string;
          demos?: Array<{ id?: string; route?: string }>;
        }>;
      };
      const map = new Map<string, E2eDemoEntry[]>();
      for (const it of parsed.integrations ?? []) {
        if (!it.slug) continue;
        const entries: E2eDemoEntry[] = [];
        for (const d of it.demos ?? []) {
          if (typeof d.id !== "string") continue;
          entries.push({
            id: d.id,
            route: typeof d.route === "string" ? d.route : undefined,
          });
        }
        map.set(it.slug, entries);
      }
      cache = map;
    }
    return cache.get(slug) ?? [];
  };
}

export function createE2eDemosDriver(
  deps: E2eDemosDriverDeps = {},
): ProbeDriver<E2eDemosDriverInput, E2eDemosAggregateSignal> {
  const launcher = deps.launcher ?? defaultLauncher;
  const depTimeoutMs = deps.timeoutMs;
  const pageTimeoutMs = deps.pageTimeoutMs ?? DEFAULT_PAGE_TIMEOUT_MS;

  return {
    kind: "e2e_demos",
    inputSchema,
    async run(
      ctx: ProbeContext,
      input: E2eDemosDriverInput,
    ): Promise<ProbeResult<E2eDemosAggregateSignal>> {
      if (!deps.launcher) requireBrowserGuest();
      const observedAt = ctx.now().toISOString();
      const backendUrl = (input.backendUrl ?? input.publicUrl)!;
      const slug = deriveSlug(input.key, input.name);

      // Resolve the internal cap per `run()` against env first so a
      // singleton-driver registration can still align with the per-probe
      // `cfg.timeout_ms` in `e2e-demos.yml`. See `TIMEOUT_ENV_VAR` block
      // for the resolution-order rationale.
      const envRaw = ctx.env[TIMEOUT_ENV_VAR];
      const envParsed =
        typeof envRaw === "string" && /^\d+$/.test(envRaw.trim())
          ? Number.parseInt(envRaw.trim(), 10)
          : NaN;
      // Fleet path: the enumerator conveys the YAML cap in `input.timeout_ms`
      // (the worker never sets `E2E_DEMOS_TIMEOUT_MS`). Validated by the schema
      // (positive int), but guard defensively here too so a bad value falls
      // through to the dep/default rather than silently disabling the cap.
      const inputTimeoutMs =
        typeof input.timeout_ms === "number" &&
        Number.isFinite(input.timeout_ms) &&
        input.timeout_ms > 0
          ? input.timeout_ms
          : NaN;
      const timeoutMs =
        Number.isFinite(envParsed) && envParsed > 0
          ? envParsed
          : Number.isFinite(inputTimeoutMs)
            ? inputTimeoutMs
            : (depTimeoutMs ?? DEFAULT_TIMEOUT_MS);

      // Per-run side-emit closure. Captures ctx + a warnedNoWriter flag
      // so the writer-missing warn fires once per run instead of per
      // row (C10).
      const sideEmit = makeSideEmit(ctx);

      // Lazy resolver — build the default only if we actually need one, so
      // tests that inject `demos: [...]` in-band never touch the
      // filesystem. Logger is threaded so the resolver's read/parse/shape
      // errors emit through the same logger as the rest of the driver.
      const demosResolver =
        deps.demosResolver ?? createDefaultDemosResolver(ctx.env, ctx.logger);

      // Demos resolution: always use the registry resolver as the primary
      // source of truth — it carries accurate `route:` fields so IDs like
      // "hitl" correctly map to "/demos/hitl-in-chat" and informational
      // cells (no route) are distinguished from navigable demos. Fall back
      // to in-band `input.demos` synthesis ONLY when the resolver returns
      // an empty list AND the caller provided demos (test injection path).
      let demos: E2eDemoEntry[];
      try {
        demos = await demosResolver(slug);
      } catch (err) {
        // C12: a custom resolver throw (or default-resolver bug not
        // already caught at the read/parse/shape layer) used to fall
        // through to demos: [] which masquerades as a green aggregate
        // — operators saw "all green" while the resolver was wedged.
        // Surface a synthetic `__resolver` side row keyed
        // `e2e:<slug>/__resolver` with errorClass="resolver-error" so
        // the dashboard renders a red dot for the configuration
        // mistake distinctly from an empty registry.
        const errName = err instanceof Error ? err.name : "Error";
        const msg = err instanceof Error ? err.message : String(err);
        const stack = err instanceof Error ? err.stack : undefined;
        ctx.logger.warn("probe.e2e-demos.demos-resolve-failed", {
          slug,
          errName,
          err: msg,
          stack,
        });
        await sideEmit({
          key: `e2e:${slug}/__resolver`,
          state: "red",
          signal: {
            slug,
            featureId: "__resolver",
            backendUrl,
            errorClass: "resolver-error",
            errorDesc: truncateUtf8(msg, 1200),
          },
          observedAt: ctx.now().toISOString(),
        });
        demos = [];
      }
      // Fall back to in-band demos ONLY when the registry has no entries
      // for this slug (test injection path). Production always goes through
      // the registry which carries accurate route info.
      if (demos.length === 0 && Array.isArray(input.demos)) {
        demos = input.demos.map((id) => ({ id, route: `/demos/${id}` }));
      }

      // Empty demos set → nothing to check, aggregate green, chromium NOT
      // launched. Brand-new packages still
      // being scaffolded land here.
      if (demos.length === 0) {
        return {
          key: input.key,
          state: "green",
          signal: {
            shape: "package",
            slug,
            backendUrl,
            total: 0,
            passed: 0,
            failed: [],
            note: "no demos declared",
          },
          observedAt,
        };
      }

      // Arm the driver's own hard-timeout plus the invoker-supplied abort
      // signal so page.close() / browser.close() get a prompt shutdown
      // signal when the tick runs long. Mirrors e2e-smoke's plumbing.
      const abort = new AbortController();
      let timedOut = false;
      const timeoutHandle = setTimeout(() => {
        timedOut = true;
        abort.abort();
      }, timeoutMs);
      const externalAbort = ctx.abortSignal;
      const onExternalAbort = (): void => {
        abort.abort();
      };
      if (externalAbort) {
        if (externalAbort.aborted) abort.abort();
        else
          externalAbort.addEventListener("abort", onExternalAbort, {
            once: true,
          });
      }

      let browser: E2eDemosBrowser | undefined;
      try {
        try {
          // Pass abort.signal so a pooled launcher can release the slot
          // immediately when the outer-timeout (or external abort) fires,
          // instead of holding the browser until this run() drains all
          // remaining demos. The default (per-call chromium) launcher
          // ignores the signal; only the pooled path needs this.
          browser = await launcher(abort.signal);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          ctx.logger.warn("probe.e2e-demos.launcher-error", { slug, err: msg });
          return {
            key: input.key,
            state: "red",
            signal: {
              shape: "package",
              slug,
              backendUrl,
              total: demos.length,
              passed: 0,
              failed: [],
              errorDesc: "launcher-error",
              failureSummary: truncateUtf8(msg, 1200),
            },
            observedAt,
          };
        }

        const failed: string[] = [];
        let passed = 0;
        for (const demo of demos) {
          const featureId = demo.id;
          const sideKey = `e2e:${slug}/${featureId}`;

          // C8: empty-string `route` is a config mistake (registry
          // entries with `route: ""` would silently land on the
          // informational-cell path and emit a misleading green dot).
          // Surface it as a red row with errorClass="config-invalid"
          // so operators see the broken entry on the dashboard
          // instead of a false-green.
          if (typeof demo.route === "string" && demo.route.length === 0) {
            ctx.logger.warn("probe.e2e-demos.route-empty-string", {
              slug,
              featureId,
            });
            failed.push(featureId);
            await sideEmit({
              key: sideKey,
              state: "red",
              signal: {
                slug,
                featureId,
                backendUrl,
                errorClass: "config-invalid",
                errorDesc: "route is empty string",
              },
              observedAt: ctx.now().toISOString(),
            });
            continue;
          }

          // Informational cells (no `route:` in the registry — e.g.
          // `cli-start`, a command-cell with a `command:` field and no
          // UI route) short-circuit green without a goto. Navigating
          // `/demos/cli-start` would hit the shell's 404 route and
          // selector-timeout red every tick. The side row still emits so
          // the dashboard shows a green dot per cell rather than gray,
          // and carries a `note` so operators can tell at a glance why
          // the probe didn't exercise the page.
          if (!demo.route) {
            passed++;
            await sideEmit({
              key: sideKey,
              state: "green",
              signal: {
                slug,
                featureId,
                backendUrl,
                note: "informational cell, skipped goto",
              },
              observedAt: ctx.now().toISOString(),
            });
            continue;
          }

          const url = `${backendUrl}${demo.route}`;

          if (abort.signal.aborted) {
            // Timeout / external abort fired mid-fan-out. Mark each
            // remaining demo red and continue iterating so all
            // unprocessed demos get an `errorClass: "abort"` side row —
            // the dashboard relies on per-demo dots, so silently skipping
            // would leave half the cells gray rather than red.
            //
            // C9: fire-and-forget the side-emit (`void sideEmit(...)`).
            // Awaiting on the abort branch defeats the prompt-shutdown
            // contract: a slow / hung writer would block the loop from
            // draining the remaining demos. The writer-failure path is
            // already swallowed inside sideEmit, so a dropped row is
            // worst case "this one cell stays at its prior state" — the
            // aggregate primary still goes red on `failed.length > 0`.
            failed.push(featureId);
            void sideEmit({
              key: sideKey,
              state: "red",
              signal: {
                slug,
                featureId,
                backendUrl,
                url,
                errorClass: "abort",
                errorDesc: timedOut
                  ? `timeout after ${timeoutMs}ms`
                  : "aborted",
              },
              observedAt: ctx.now().toISOString(),
            });
            continue;
          }

          const demoResult = await runDemo({
            browser,
            url,
            pageTimeoutMs,
            abortSignal: abort.signal,
            logger: ctx.logger,
          });

          if (demoResult.ok) {
            passed++;
            await sideEmit({
              key: sideKey,
              state: "green",
              signal: { slug, featureId, backendUrl, url },
              observedAt: ctx.now().toISOString(),
            });
          } else {
            failed.push(featureId);
            // When the inner cancellation surfaced as `abort`, normalise
            // the errorDesc to the same shape the outer pre-iteration
            // branch uses ("timeout after Xms" vs "aborted") so dashboard
            // tooltips render a consistent message regardless of which
            // layer detected the cancel.
            const normalisedDesc =
              demoResult.errorClass === "abort"
                ? timedOut
                  ? `timeout after ${timeoutMs}ms`
                  : "aborted"
                : demoResult.errorDesc;
            await sideEmit({
              key: sideKey,
              state: "red",
              signal: {
                slug,
                featureId,
                backendUrl,
                url,
                errorDesc: normalisedDesc,
                errorClass: demoResult.errorClass,
              },
              observedAt: ctx.now().toISOString(),
            });
          }
        }

        const aggregateGreen = failed.length === 0;
        return {
          key: input.key,
          state: aggregateGreen ? "green" : "red",
          signal: {
            shape: "package",
            slug,
            backendUrl,
            total: demos.length,
            passed,
            failed,
          },
          observedAt,
        };
      } finally {
        clearTimeout(timeoutHandle);
        if (externalAbort) {
          externalAbort.removeEventListener("abort", onExternalAbort);
        }
        if (browser) {
          try {
            await browser.close();
          } catch (err) {
            ctx.logger.warn("probe.e2e-demos.browser-close-failed", {
              slug,
              err: err instanceof Error ? err.message : String(err),
            });
          }
        }
        // Fresh probe UUIDs otherwise accumulate forever in the default
        // runner's process-wide store. The voice catch-all is intentional:
        // it is the ungated route that accepts the service-wide clear path.
        await clearRemoteThreads(backendUrl, slug, ctx.logger);
      }
    },
  };
}

/**
 * Per-demo check: open a fresh context/page, navigate, wait for any one of
 * the structural selectors. Fresh context per demo so cookies/localStorage
 * from one demo don't contaminate the next — matches e2e-smoke's per-level
 * isolation. Context is closed in the finally block even on assertion
 * failure, so a hanging demo doesn't orphan a context that would block
 * the next demo.
 *
 * Wall-clock budget: a per-demo deadline is computed from `pageTimeoutMs`
 * at entry. The goto receives the full remaining budget; each subsequent
 * selector wait receives only what's left. Once the deadline is reached
 * the loop bails out as a `selector-timeout` red row instead of running
 * the worst-case `1 goto + 5*selector ≈ 6*pageTimeoutMs` (C11).
 */
async function runDemo(opts: {
  browser: E2eDemosBrowser;
  url: string;
  pageTimeoutMs: number;
  abortSignal: AbortSignal;
  logger: Logger;
}): Promise<
  { ok: true } | { ok: false; errorClass: string; errorDesc: string }
> {
  const { browser, url, pageTimeoutMs, abortSignal, logger } = opts;
  if (abortSignal.aborted) {
    return {
      ok: false,
      errorClass: "abort",
      errorDesc: "aborted before start",
    };
  }

  // C11: bound the per-demo wall-clock to a single `pageTimeoutMs`
  // budget shared across goto + all selector waits, instead of letting
  // each step consume `pageTimeoutMs` independently (worst case 6x).
  const deadline = Date.now() + pageTimeoutMs;
  const remaining = (): number => Math.max(0, deadline - Date.now());

  let context: E2eDemosBrowserContext | undefined;
  let page: E2eDemosPage | undefined;
  try {
    context = await browser.newContext();
    page = await context.newPage();
    // Pre-goto budget check: `remaining() === 0` means the per-demo
    // deadline is already exhausted (e.g. pool.acquire() blocked on a
    // waiter for the whole budget). Playwright treats `timeout: 0` as
    // WAIT FOREVER, so issuing the goto with a zero timeout would hang
    // indefinitely and defeat the deadline. Bail to the same
    // selector-timeout result the post-wait path emits instead.
    if (remaining() <= 0) {
      return {
        ok: false,
        errorClass: "selector-timeout",
        errorDesc: truncateUtf8(
          `per-demo deadline exceeded after ${pageTimeoutMs}ms`,
          1200,
        ),
      };
    }
    try {
      await page.goto(url, {
        waitUntil: "domcontentloaded",
        timeout: remaining(),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        errorClass: "goto-error",
        errorDesc: truncateUtf8(msg, 1200),
      };
    }

    // Try ALL structural selectors simultaneously via a compound CSS
    // selector. Playwright's comma-separated selector returns as soon as
    // ANY one matches. This replaces the old sequential loop that gave
    // each selector the full remaining budget — starving later selectors
    // when the first didn't match.
    if (abortSignal.aborted) {
      throw new DOMException("aborted", "AbortError");
    }
    // Pre-selector budget check: same `timeout: 0` === wait-forever hazard
    // as the goto above. If the goto consumed the entire budget, bail to a
    // selector-timeout result rather than issuing a forever-wait selector
    // call.
    if (remaining() <= 0) {
      return {
        ok: false,
        errorClass: "selector-timeout",
        errorDesc: truncateUtf8(
          `per-demo deadline exceeded after ${pageTimeoutMs}ms`,
          1200,
        ),
      };
    }
    try {
      await page.waitForSelector(READY_SELECTOR_COMPOUND, {
        state: "visible",
        timeout: remaining(),
      });
      return { ok: true };
    } catch (err) {
      const left = remaining();
      if (left <= 0) {
        return {
          ok: false,
          errorClass: "selector-timeout",
          errorDesc: truncateUtf8(
            `per-demo deadline exceeded after ${pageTimeoutMs}ms`,
            1200,
          ),
        };
      }
      return {
        ok: false,
        errorClass: "selector-error",
        errorDesc: truncateUtf8(
          err instanceof Error ? err.message : "ready selectors not found",
          1200,
        ),
      };
    }
  } catch (err) {
    // C5: classify via `err.name === "AbortError"` directly. The prior
    // implementation read `abortSignal.aborted` after the catch settled
    // — concurrent abort could flip the flag mid-throw and misclassify
    // a real driver error (TypeError, TargetClosedError) as "abort".
    const isAbort = err instanceof Error && err.name === "AbortError";
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      errorClass: isAbort ? "abort" : "driver-error",
      errorDesc: truncateUtf8(msg, 1200),
    };
  } finally {
    // C6: log teardown failures at debug instead of swallowing silently.
    // A page/context that won't close usually signals a launcher bug or
    // resource leak we want visibility on. Stable log keys so operators
    // can distinguish the two cases without parsing prose.
    if (page) {
      try {
        await page.close();
      } catch (err) {
        logger.debug("probe.e2e-demos.page-close-failed", {
          url,
          errName: err instanceof Error ? err.name : "Error",
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (context) {
      try {
        await context.close();
      } catch (err) {
        logger.debug("probe.e2e-demos.context-close-failed", {
          url,
          errName: err instanceof Error ? err.name : "Error",
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}

/**
 * Build a per-`run()` side-emit function. The closure captures the ctx
 * plus a `warnedNoWriter` flag so the writer-missing warn fires AT MOST
 * ONCE per invocation (C10) instead of per-row (which produced N warns
 * for an N-demo service when the orchestrator forgot to wire a writer).
 *
 * Writer throws stay swallowed at error-level — a side-emit hiccup
 * must not take the aggregate tick down with it.
 */
type SideEmit = (result: ProbeResult<E2eDemosFeatureSignal>) => Promise<void>;

function makeSideEmit(ctx: ProbeContext): SideEmit {
  let warnedNoWriter = false;
  return async (result) => {
    if (!ctx.writer) {
      if (!warnedNoWriter) {
        warnedNoWriter = true;
        ctx.logger.warn("probe.e2e-demos.writer-missing", {
          key: result.key,
        });
      }
      return;
    }
    try {
      await ctx.writer.write(result);
    } catch (err) {
      ctx.logger.error("probe.e2e-demos.side-emit-writer-failed", {
        key: result.key,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

/**
 * Derive the service slug for side-emit keys and registry lookup.
 * Preference:
 *   1. Everything after `:` in `input.key` (matches YAML dedupe key).
 *   2. `input.name` with `showcase-` prefix stripped.
 *   3. Whole key as fallback.
 * Mirrors e2e-smoke's deriveSlug so operators get one consistent mental
 * model across drivers.
 */
function deriveSlug(key: string, name?: string): string {
  const parts = key.split(":");
  let raw: string;
  if (parts.length >= 2 && parts[1]!.length > 0) {
    raw = parts.slice(1).join(":");
  } else if (name) {
    raw = name;
  } else {
    raw = key;
  }
  return raw.startsWith("showcase-") ? raw.slice("showcase-".length) : raw;
}

/** Default driver instance — registered by the orchestrator at boot. */
export const e2eReadinessDriver = createE2eDemosDriver();
