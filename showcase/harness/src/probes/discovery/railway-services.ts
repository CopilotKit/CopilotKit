import { promises as fs } from "node:fs";
import { z } from "zod";
import { fileURLToPath } from "node:url";
import {
  classifyRailwayInventory,
  parseRailwayLifecyclePolicy,
} from "../../shared/railway-lifecycle.js";
import type { ObservedRailwayService } from "../../shared/railway-lifecycle.js";
import { readRailwayLifecycleEvidence } from "../../shared/railway-lifecycle-records.js";
import type { DiscoveryContext, DiscoverySource } from "../types.js";
import {
  DiscoverySourceAuthError,
  DiscoverySourceBackendError,
  DiscoverySourceSchemaError,
  DiscoverySourceTransportError,
} from "./errors.js";

/**
 * DiscoverySource enumerating Railway services in the orchestrator's
 * project + environment. Extracted from the ad-hoc Railway adapter in
 * `orchestrator.ts` / `drivers/aimock-wiring.ts` so every future probe
 * that fans out across Railway services (image-drift, redirect decom,
 * e2e-smoke, ...) can share the same enumeration path and the same
 * typed-error taxonomy.
 *
 * Contract:
 *   - Reads `RAILWAY_TOKEN`, `RAILWAY_PROJECT_ID`, `RAILWAY_ENVIRONMENT_ID`
 *     from `ctx.env` (NOT `process.env`) — tests stub via the env snapshot.
 *   - Uses `ctx.fetchImpl` for every round-trip — no global `fetch`
 *     reference, no monkey-patching required.
 *   - Throws `DiscoverySourceAuthError` on 401/403 or missing credentials,
 *     `DiscoverySourceBackendError` on any other non-2xx,
 *     `DiscoverySourceTransportError` when the fetch itself rejects,
 *     `DiscoverySourceSchemaError` when the body doesn't match the
 *     expected GraphQL shape (missing `project.services`, non-JSON body,
 *     etc.). The invoker converts all four into a single keyed synthetic
 *     `state:"error"` ProbeResult.
 *   - Per-service env fetch failures do NOT abort the whole tick — a
 *     missing/throwing variables call degrades that one service's `env`
 *     to an empty object, on the principle that one flaky service must
 *     not blind us to drift on every other service. If the project-level
 *     query fails, however, we have no services to return and DO throw.
 *
 * Sealed variables: Railway masks secret variable values as the literal
 * string "*****". We map those to the sentinel "__SEALED__" so probes
 * can distinguish "sealed, value unknown" from "unset". Matches the
 * behaviour of the legacy adapter in `orchestrator.ts`.
 */

/**
 * Service shape — identifies the deployment archetype for `showcase-*`
 * services on Railway. Drivers branch on this field to pick the right
 * probe contract (see `drivers/d2-liveness.ts` and `drivers/e2e-chat-tools.ts`).
 *
 *   - `package`  Shell-based showcases (`showcase-ag2`, `showcase-mastra`,
 *                ...). They expose `/smoke`, `/health`, `/demos/*`, and
 *                `/api/copilotkit/` as distinct routes.
 *
 * Single-source literal: the driver schemas import `showcaseShapeSchema`
 * below so every consumer of `shape` shares the exact type — adding a new
 * archetype (e.g. `static`) is a one-line edit here plus a matching
 * classifier branch, not a cross-file ripple.
 */
export const showcaseShapeSchema = z.literal("package");
export type ShowcaseServiceShape = z.infer<typeof showcaseShapeSchema>;

export interface RailwayServiceInfo {
  name: string;
  imageRef: string;
  publicUrl: string;
  env: Record<string, string>;
  /**
   * Deployment archetype, classified from the service name. Drivers
   * that probe per-service URLs branch on this field to pick the right
   * contract (package: `/smoke` + `/health` + `/demos/*`).
   */
  shape: ShowcaseServiceShape;
  /**
   * Digest of the image running in the latest deployment, sourced from
   * Railway's `latestDeployment.meta.imageDigest`. Railway stores
   * tag-only refs in `source.image` (e.g. `ghcr.io/org/name:latest`),
   * so the `imageRef` field never contains a digest for tag-deployed
   * services. The image-drift driver uses this field as the "currently
   * deployed" digest instead of parsing from the (digest-less) imageRef.
   *
   * Empty string when no deployment exists or the field is absent.
   */
  deployedDigest: string;
  /**
   * Demo IDs declared for this service in `registry.json`, joined by
   * slug at enumerate-time. Empty when the slug is missing from the
   * registry, when the registry is unreadable, or when the service has
   * no `demos[]` declared. The `e2e_demos` probe-invoker reads this
   * field to sort services shortest-first BEFORE the worker pool picks
   * them up — see `loader/probe-invoker.ts:demoCount`. Other consumers
   * that don't care about demos can simply ignore the field.
   */
  demos: readonly string[];
  /**
   * Features the integration's framework architecturally cannot support
   * (`not_supported_features` from `registry.json`/manifest). Empty when
   * the slug is missing from the registry, the registry is unreadable,
   * or the manifest omits `not_supported_features`. The D6 driver reads
   * this to reclassify probe failures on those features as
   * `skipped-incapable` rather than counting them as red.
   */
  notSupportedFeatures: readonly string[];
  /**
   * ISO-8601 timestamp of the latest deployment's creation, sourced from
   * Railway's `latestDeployment.createdAt`. Downstream drivers (e2e-deep)
   * use this to skip services that deployed very recently (deploy-churn
   * grace window) so a rolling deploy doesn't produce false-red probe
   * ticks.
   *
   * Empty string when no deployment exists or the field is absent.
   */
  deployedAt: string;
}

/**
 * Minimal logger surface used by shape helpers. A structural subset of
 * the orchestrator's `Logger` — kept local so `classifyShape` /
 * `resolveShape` can accept ad-hoc test loggers without importing the
 * full `Logger` type tree.
 */
interface ShapeLogger {
  warn?: (msg: string, meta?: Record<string, unknown>) => void;
  debug?: (msg: string, meta?: Record<string, unknown>) => void;
}

/**
 * True iff the thrown value is (or wraps) a real `AbortError`. The
 * gql() helper wraps fetch rejections in `DiscoverySourceTransportError`,
 * so a fetch-level abort surfaces as a TransportError whose `cause` is
 * the original AbortError. Walking up to two cause links keeps the
 * check honest without unbounded recursion. Anything that isn't an
 * AbortError (transport flakes, schema violations, backend 5xxs) falls
 * through to the per-service degradation path.
 */
function isAbortError(err: unknown): boolean {
  let cur: unknown = err;
  for (let depth = 0; depth < 3 && cur instanceof Error; depth++) {
    if (cur.name === "AbortError") return true;
    cur = (cur as Error & { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Classify a Railway service name into a `ShowcaseServiceShape`. Exported
 * so tests can exercise the classifier directly and downstream drivers
 * can reclassify from a bare name when the discovery record wasn't
 * threaded through (static-YAML callers). The rule set:
 *   - `showcase-<slug>` where `<slug>` is lowercase-alphanumeric plus
 *     hyphens (multi-segment names like `showcase-langgraph-python`,
 *     `showcase-claude-sdk-typescript`, `showcase-ms-agent-dotnet`) →
 *     `"package"`.
 *   - Any other name — mixed case, or unrelated workloads
 *     (`copilotkit-cloud`, `my-random-service`) — still returns
 *     `"package"` as a safe default but emits an audit warn via
 *     `opts.logger?.warn`. That preserves the fall-through behaviour
 *     while alerting operators on drift (renamed service, unrelated
 *     workload picked up by discovery) on the first tick.
 */
export function classifyShape(
  name: string,
  opts: { logger?: ShapeLogger } = {},
): ShowcaseServiceShape {
  // Package regex: starts with `showcase-`, then lowercase-alnum
  // plus hyphens. Accepts `showcase-ag2`, `showcase-langgraph-python`,
  // `showcase-claude-sdk-typescript`, etc. without firing a warn.
  if (/^showcase-[a-z0-9][a-z0-9-]*$/.test(name)) {
    return "package";
  }
  // Everything else — a `showcase-*` typo, a mixed-case variant, or a
  // name that doesn't start with `showcase-` at all — gets a warn. The
  // return value stays `"package"` so downstream drivers keep
  // operating; the warn is the audit trail.
  opts.logger?.warn?.("discovery.railway-services.name-shape-unknown", {
    name,
  });
  return "package";
}

/**
 * Resolve the deployment shape for a driver invocation. Classifier wins
 * when `name` is present — silent defaulting at the driver boundary
 * inverts the fix this contract exists to make, so we throw on any
 * explicit-vs-classifier disagreement rather than pick one. When `name`
 * is absent, honour the caller-supplied `shape` verbatim. When neither
 * is present, fall back to `package` and log a debug entry so the
 * assumption is greppable if it ever breaks.
 */
export function resolveShape(
  input: { name?: string; shape?: ShowcaseServiceShape },
  opts: { logger?: ShapeLogger } = {},
): ShowcaseServiceShape {
  if (input.name) {
    const classified = classifyShape(input.name, { logger: opts.logger });
    if (input.shape && input.shape !== classified) {
      throw new Error(
        `Shape mismatch: classifier="${classified}" input="${input.shape}" — check discovery wiring`,
      );
    }
    return classified;
  }
  if (input.shape) return input.shape;
  opts.logger?.debug?.("discovery.railway-services.resolve-shape-fallback", {
    reason: "no-name-or-shape",
  });
  return "package";
}

/**
 * Filter block accepted from YAML's `discovery.filter` — the
 * probe-invoker (`loader/probe-invoker.ts`) calls
 * `source.enumerate(ctx, cfg.discovery.filter ?? {})`, passing the
 * FILTER CONTENTS DIRECTLY (not wrapped in an outer `{filter: ...}`
 * object). This schema is therefore the source's full config contract,
 * not a nested field inside one. An earlier version wrapped the block
 * in an outer `{filter: FilterSchema}` ConfigSchema; the wrapper never
 * matched the invoker's call shape, so `cfg.filter` was always
 * undefined, `namePrefix` + `nameExcludes` silently defaulted to
 * undefined, and all 7 infra services declared in smoke.yml's
 * `nameExcludes` produced smoke:/health:/agent: rows every tick.
 *
 * `.passthrough()` preserves the previous lenient behaviour — tests
 * and callers that pass extra keys still parse cleanly rather than
 * trigger a strict-mode rejection.
 */
const ConfigSchema = z
  .object({
    labels: z.record(z.string()).optional(),
    namePrefix: z.string().optional(),
    /**
     * Exact-match name exclusion list. Applied AFTER `namePrefix` so
     * operators can say "all `showcase-*` services EXCEPT infra/shell
     * services" in one filter block rather than having to post-filter
     * inside every driver. Empty/undefined ⇒ no exclusions. Matches
     * are exact-string (not prefix or regex) to keep the YAML shape
     * auditable — `["showcase-harness","showcase-aimock"]` means exactly
     * those two names and nothing else.
     */
    nameExcludes: z.array(z.string().min(1)).optional(),
  })
  .passthrough();

const ENDPOINT = "https://backboard.railway.app/graphql/v2";

// Zod shapes for the GraphQL responses. Kept in-file (not exported) so the
// schema errors carry consistent paths in their messages.
const ProjectServicesSchema = z.object({
  project: z.object({
    services: z.object({
      edges: z.array(
        z.object({
          node: z.object({
            id: z.string(),
            name: z.string(),
            serviceInstances: z.object({
              edges: z.array(
                z.object({
                  node: z.object({
                    environmentId: z.string(),
                    source: z
                      .object({
                        image: z.string().nullable(),
                      })
                      .nullable(),
                    domains: z
                      .object({
                        serviceDomains: z
                          .array(z.object({ domain: z.string() }))
                          .optional(),
                      })
                      .optional(),
                    latestDeployment: z
                      .object({
                        // Railway's `DeploymentMeta` is a GraphQL scalar
                        // (untyped JSON object) — not a typed object with
                        // sub-fields. The query fetches `meta` without
                        // sub-selection; we parse it as a record and
                        // extract `imageDigest` in the service-building
                        // loop below.
                        meta: z.record(z.unknown()).nullable().optional(),
                        // ISO-8601 timestamp of when the deployment was
                        // created. Used by downstream drivers (e2e-deep)
                        // to implement deploy-churn grace windows.
                        createdAt: z.string().optional(),
                      })
                      .nullable()
                      .optional(),
                  }),
                }),
              ),
            }),
          }),
        }),
      ),
    }),
  }),
});

const VariablesSchema = z.object({
  variables: z.record(z.string()).nullable().optional(),
});

/**
 * Per-integration discovery data sourced from `registry.json`.
 *
 * `demos` are the demo IDs (filtered to those with a route); consumed
 * by the invoker's pre-dispatch sort and downstream drivers.
 * `notSupportedFeatures` is the integration's manifest
 * `not_supported_features` set; consumed by the D6 driver to
 * reclassify probe failures on those features as `skipped-incapable`
 * rather than red.
 */
interface RegistryIntegrationInfo {
  demos: string[];
  notSupportedFeatures: string[];
}

/**
 * Read `registry.json` and build a `slug -> {demos, notSupportedFeatures}`
 * map. Mirrors the parsing logic in `drivers/d3-readiness.ts`'s
 * `defaultDemosResolver` so behaviour stays consistent across the two
 * readers — the discovery source feeds the invoker's pre-dispatch sort
 * + downstream NSF reclassification, while the driver's resolver feeds
 * the per-service fan-out at execute time.
 *
 * Path resolution: honours `env.REGISTRY_JSON_PATH` for tests/dev,
 * falling back to the production runtime path `/app/data/registry.json`
 * (mirrors the driver's default). Read failures are non-fatal: we log
 * `discovery.railway-services.registry-read-failed` once and return an
 * empty Map so every service emits with `demos: []` /
 * `notSupportedFeatures: []`. A missing registry must NEVER abort the
 * tick — sibling probes (smoke, image-drift, ...) still need their
 * service list even when the registry isn't mounted.
 */
async function loadDemosMap(
  ctx: DiscoveryContext,
): Promise<Map<string, RegistryIntegrationInfo>> {
  const override = ctx.env.REGISTRY_JSON_PATH;
  // Production fallback path. Previously wrapped in `path.resolve()`,
  // which is a no-op for an absolute path; dropped the wrap to keep
  // the constant greppable.
  const fallback = "/app/data/registry.json";
  const registryPath = override ?? fallback;
  let raw: string;
  try {
    // Honour the discovery-level abort signal so a stalled fs.readFile
    // (e.g. an unresponsive volume mount) doesn't orphan past the
    // probe's `timeout_ms`. AbortError lands in the same catch as
    // other fs failures and degrades to an empty map — sibling probes
    // and downstream consumers still get a service list, just without
    // demo enrichment. A missing/aborted registry must NEVER abort
    // the tick.
    raw = await fs.readFile(registryPath, {
      encoding: "utf-8",
      signal: ctx.abortSignal,
    });
  } catch (err) {
    // Bucket: ENOENT is the steady-state for non-demos consumers
    // (image-drift, smoke, aimock-wiring) — they don't mount the
    // registry. In dev/test treating that as `warn` pulses the alert
    // stream every tick, so we downgrade ENOENT specifically to
    // `info`. In production a missing registry is genuinely an
    // operational concern — the volume mount may have failed, or the
    // image was built without the registry — so we promote ENOENT
    // back to `warn` only when `NODE_ENV === "production"`. Other
    // read errors (EACCES, EIO, AbortError) always log at `warn`
    // regardless of environment because they signal an active fault,
    // not steady-state.
    const code =
      err && typeof err === "object" && "code" in err
        ? (err as { code?: unknown }).code
        : undefined;
    const meta = {
      path: registryPath,
      err: err instanceof Error ? err.message : String(err),
    };
    if (code === "ENOENT" && process.env.NODE_ENV !== "production") {
      ctx.logger.info("discovery.railway-services.registry-read-failed", meta);
    } else {
      ctx.logger.warn("discovery.railway-services.registry-read-failed", meta);
    }
    return new Map();
  }
  let parsedUnknown: unknown;
  try {
    parsedUnknown = JSON.parse(raw);
  } catch (err) {
    // Distinct log key from read failure so operators can tell
    // "file is corrupt" from "file isn't there" without parsing
    // error strings. Stays at `warn` — a corrupt registry is never
    // expected steady-state.
    ctx.logger.warn("discovery.railway-services.registry-parse-failed", {
      path: registryPath,
      err: err instanceof Error ? err.message : String(err),
    });
    return new Map();
  }
  // Shape guard: `JSON.parse("null")` returns null, `JSON.parse("42")`
  // returns 42, `JSON.parse("[]")` returns an array. Any of these
  // would crash the `for (const it of parsed.integrations ?? [])`
  // loop with a TypeError on property access (`null.integrations`).
  // Reject anything that isn't a plain object root and degrade to an
  // empty map with a structurally-distinct log key.
  if (
    parsedUnknown === null ||
    typeof parsedUnknown !== "object" ||
    Array.isArray(parsedUnknown)
  ) {
    ctx.logger.warn("discovery.railway-services.registry-shape-invalid", {
      path: registryPath,
      rootType: parsedUnknown === null ? "null" : typeof parsedUnknown,
      isArray: Array.isArray(parsedUnknown),
    });
    return new Map();
  }
  const parsed = parsedUnknown as {
    integrations?: Array<{
      slug?: string;
      demos?: Array<{ id?: string; route?: string }>;
      not_supported_features?: unknown;
    }>;
  };
  const map = new Map<string, RegistryIntegrationInfo>();
  for (const it of parsed.integrations ?? []) {
    if (!it.slug) continue;
    const demos: string[] = [];
    for (const d of it.demos ?? []) {
      if (typeof d.id === "string" && typeof d.route === "string")
        demos.push(d.id);
    }
    const nsf: string[] = [];
    if (Array.isArray(it.not_supported_features)) {
      for (const f of it.not_supported_features) {
        if (typeof f === "string") nsf.push(f);
      }
    }
    map.set(it.slug, { demos, notSupportedFeatures: nsf });
  }
  return map;
}

/**
 * Strip the `showcase-` prefix from a Railway service name to derive
 * the slug used in `registry.json`'s `integrations[].slug` field.
 * Mirrors the driver's `deriveSlug` for consistency. Names without the
 * prefix pass through unchanged so unrelated workloads simply don't
 * match a registry slug and end up with `demos: []`.
 */
function deriveSlugFromServiceName(name: string): string {
  return name.startsWith("showcase-") ? name.slice("showcase-".length) : name;
}

/** Preserve corroborating names so an unknown row cannot inherit another row's exclusion. */
function serviceIdentityKey(serviceId: string, name: string): string {
  return JSON.stringify([serviceId, name]);
}

/**
 * Load committed policy only when durable evidence is configured. The container
 * packages this JSON separately; source runs read the same generated artifact.
 * Configured read/validation failures abort discovery instead of granting exemptions.
 */
async function ownedDisposableServiceKeys(
  ctx: DiscoveryContext,
  services: readonly ObservedRailwayService[],
): Promise<ReadonlySet<string>> {
  const recordsPath = ctx.env.SHOWCASE_DISPOSABLE_RUN_RECORDS_FILE;
  if (recordsPath === undefined) return new Set();
  const projectId = ctx.env.RAILWAY_PROJECT_ID;
  const environmentId = ctx.env.RAILWAY_ENVIRONMENT_ID;
  if (!projectId || !environmentId) {
    throw new DiscoverySourceSchemaError(
      "railway-services",
      "Configured lifecycle evidence requires RAILWAY_PROJECT_ID and RAILWAY_ENVIRONMENT_ID",
    );
  }
  const policyPath =
    ctx.env.NODE_ENV === "production"
      ? "/app/data/railway-envs.generated.json"
      : fileURLToPath(
          new URL(
            "../../../../scripts/railway-envs.generated.json",
            import.meta.url,
          ),
        );
  let policyInput: unknown;
  try {
    const raw = await fs.readFile(policyPath, {
      encoding: "utf8",
      signal: ctx.abortSignal,
    });
    const generated: unknown = JSON.parse(raw);
    policyInput =
      generated &&
      typeof generated === "object" &&
      "disposableLifecyclePolicy" in generated
        ? generated.disposableLifecyclePolicy
        : undefined;
  } catch (err) {
    if (isAbortError(err)) throw err;
    throw new DiscoverySourceSchemaError(
      "railway-services",
      "Lifecycle policy could not be read as JSON",
      policyPath,
    );
  }
  const policy = parseRailwayLifecyclePolicy(policyInput);
  if (!policy.ok) {
    throw new DiscoverySourceSchemaError(
      "railway-services",
      `Invalid lifecycle policy: ${policy.issues.map((issue) => issue.code).join(", ")}`,
      policyPath,
    );
  }
  const now = new Date();
  ctx.abortSignal?.throwIfAborted();
  const evidence = await readRailwayLifecycleEvidence(
    recordsPath,
    policy.value,
    now,
    ctx.abortSignal,
  );
  ctx.abortSignal?.throwIfAborted();
  if (evidence.status === "invalid") {
    throw new DiscoverySourceSchemaError(
      "railway-services",
      `Invalid lifecycle evidence: ${evidence.issues.map((issue) => issue.code).join(", ")}`,
      recordsPath,
    );
  }
  const classified = classifyRailwayInventory({
    policy: policy.value,
    evidence,
    now,
    projectId,
    observedEnvironmentIds: [environmentId],
    services,
  });
  for (const issue of classified.diagnostics) {
    ctx.logger.info("discovery.railway-services.lifecycle-diagnostic", {
      ...issue,
    });
  }
  for (const issue of classified.failures) {
    ctx.logger.warn("discovery.railway-services.lifecycle-failure", {
      ...issue,
    });
  }
  return new Set(
    classified.services
      .filter(
        (service) =>
          service.classification === "owned-disposable" &&
          service.environmentId === environmentId,
      )
      .map((service) => serviceIdentityKey(service.serviceId, service.name)),
  );
}

/**
 * Static local-injection schema for `LOCAL_SERVICES_JSON`. The local D6 gate
 * (and any non-Railway driver) feeds the IDENTICAL `RailwayServiceInfo[]`
 * shape to the probe path without querying Railway — only the URLs differ
 * (local container hostnames vs Railway public domains). Required fields:
 * `name` (e.g. `showcase-langgraph-python`) and `publicUrl` (the live URL the
 * specs navigate against, e.g. `http://langgraph-python:10000`). Every other
 * `RailwayServiceInfo` field defaults so an operator only has to supply the
 * two that actually vary by environment.
 *
 * `shape` is recomputed from `name` via `classifyShape` (single source of
 * truth) so an injected record can never disagree with the classifier the
 * Railway path uses.
 *
 * `demos` is load-bearing: the d6-all-pills driver derives its feature matrix
 * via `demosToFeatureTypes(input.demos ?? [])`, so an injected record with an
 * empty/missing `demos` array short-circuits the driver to a zero-cell
 * false-green. Callers that want a real Playwright run MUST supply the demo
 * IDs for the integration here.
 */
const LocalServiceSchema = z
  .object({
    name: z.string().min(1),
    publicUrl: z.string().url(),
    imageRef: z.string().optional(),
    serviceId: z.string().min(1).optional(),
    environmentId: z.string().min(1).optional(),
    env: z.record(z.string()).optional(),
    deployedDigest: z.string().optional(),
    demos: z.array(z.string()).optional(),
    notSupportedFeatures: z.array(z.string()).optional(),
    deployedAt: z.string().optional(),
  })
  .passthrough();

const LocalServicesSchema = z.array(LocalServiceSchema);

/**
 * Build the full `RailwayServiceInfo[]` from `LOCAL_SERVICES_JSON`, applying
 * the SAME `namePrefix` / `nameExcludes` filter the Railway path applies so a
 * probe's discovery filter behaves identically against injected records.
 * Throws `DiscoverySourceSchemaError` (same taxonomy as a Railway shape
 * failure) when the JSON is malformed, so the invoker surfaces a single keyed
 * synthetic error rather than a silent empty roster.
 */
async function buildLocalServices(
  ctx: DiscoveryContext,
  raw: string,
  filter: z.infer<typeof ConfigSchema>,
): Promise<RailwayServiceInfo[]> {
  let parsedUnknown: unknown;
  try {
    parsedUnknown = JSON.parse(raw);
  } catch (err) {
    throw new DiscoverySourceSchemaError(
      "railway-services",
      `LOCAL_SERVICES_JSON was not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      undefined,
      err,
    );
  }
  const parsed = LocalServicesSchema.safeParse(parsedUnknown);
  if (!parsed.success) {
    throw new DiscoverySourceSchemaError(
      "railway-services",
      `LOCAL_SERVICES_JSON did not match expected shape: ${parsed.error.message}`,
      undefined,
      parsed.error,
    );
  }
  const observed: ObservedRailwayService[] = [];
  if (ctx.env.SHOWCASE_DISPOSABLE_RUN_RECORDS_FILE !== undefined) {
    for (const svc of parsed.data) {
      if (
        !svc.serviceId ||
        !svc.environmentId ||
        svc.environmentId !== ctx.env.RAILWAY_ENVIRONMENT_ID
      ) {
        throw new DiscoverySourceSchemaError(
          "railway-services",
          "Configured lifecycle evidence requires each local serviceId and environmentId to identify the configured inventory",
        );
      }
      observed.push({
        name: svc.name,
        serviceId: svc.serviceId,
        environmentId: svc.environmentId,
        image: svc.imageRef ?? null,
      });
    }
  }
  const ownedKeys = await ownedDisposableServiceKeys(ctx, observed);
  const excludeSet = new Set(filter.nameExcludes ?? []);
  const out: RailwayServiceInfo[] = [];
  for (const svc of parsed.data) {
    if (
      svc.serviceId &&
      ownedKeys.has(serviceIdentityKey(svc.serviceId, svc.name))
    )
      continue;
    if (filter.namePrefix && !svc.name.startsWith(filter.namePrefix)) continue;
    if (excludeSet.has(svc.name)) continue;
    out.push({
      name: svc.name,
      imageRef: svc.imageRef ?? "",
      publicUrl: svc.publicUrl,
      env: svc.env ?? {},
      shape: classifyShape(svc.name, { logger: ctx.logger }),
      deployedDigest: svc.deployedDigest ?? "",
      demos: svc.demos ?? [],
      notSupportedFeatures: svc.notSupportedFeatures ?? [],
      deployedAt: svc.deployedAt ?? "",
    });
  }
  ctx.logger.info("discovery.railway-services.local-injection", {
    count: out.length,
    names: out.map((s) => s.name),
  });
  return out;
}

export const railwayServicesSource: DiscoverySource<RailwayServiceInfo> = {
  name: "railway-services",
  configSchema: ConfigSchema,
  /** Ownership exclusions require current evidence, even when upstream fails first. */
  cachePolicy(ctx) {
    return ctx.env.SHOWCASE_DISPOSABLE_RUN_RECORDS_FILE === undefined
      ? "stale-on-error"
      : "fresh-only";
  },
  async enumerate(ctx, rawConfig) {
    // `rawConfig` is the filter-contents object the invoker hands us —
    // see ConfigSchema docstring above for why this is flat, not a
    // `{filter: {...}}` wrapper.
    const filter = ConfigSchema.parse(rawConfig ?? {});

    // Local-injection seam: when `LOCAL_SERVICES_JSON` is set, feed the
    // IDENTICAL RailwayServiceInfo[] shape from a static list instead of
    // querying Railway. This lets the local D6 gate exercise the EXACT probe
    // code path the cron/staging entrypoint uses — only the service URLs
    // differ (local container hostnames vs Railway public domains). Nothing
    // downstream (invoker, driver, rollup) can tell the records came from a
    // static list. Railway creds are NOT consulted on this path. An empty
    // string is treated as unset so an exported-but-empty env var falls back
    // to the Railway path rather than failing as malformed JSON.
    const localServicesJson = ctx.env.LOCAL_SERVICES_JSON;
    if (localServicesJson) {
      return buildLocalServices(ctx, localServicesJson, filter);
    }

    // Load registry-derived demos map once per enumerate(). The map is
    // the source of truth for the invoker's `e2e_demos` shortest-first
    // sort (see `loader/probe-invoker.ts:demoCount`); without this the
    // sort sees `demos === undefined` for every service and degrades
    // to key-only ordering, defeating the documented behaviour.
    const demosMap = await loadDemosMap(ctx);
    const token = ctx.env.RAILWAY_TOKEN;
    const projectId = ctx.env.RAILWAY_PROJECT_ID;
    const environmentId = ctx.env.RAILWAY_ENVIRONMENT_ID;
    if (!token || !projectId || !environmentId) {
      // Missing creds classed as Auth — same bucket as 401/403 because the
      // caller can't act on "network failed" here, only "credentials are
      // wrong/missing". Mirrors `orchestrator.RAILWAY_AUTH_FAILED` log ID.
      throw new DiscoverySourceAuthError(
        "railway-services",
        "RAILWAY_TOKEN, RAILWAY_PROJECT_ID, and RAILWAY_ENVIRONMENT_ID must all be set",
      );
    }

    const gql = makeGql({
      fetchImpl: ctx.fetchImpl,
      token,
      sourceName: "railway-services",
      // Discovery-level abort signal: when the invoker's per-tick
      // timeout fires, stall-guard every Railway GraphQL request so the
      // sockets close instead of hanging past the tick boundary. The
      // source can run dozens of per-service variable lookups on a
      // large project — one stuck call could otherwise orphan a socket
      // for many minutes.
      abortSignal: ctx.abortSignal,
      logger: ctx.logger,
    });

    // Project-level query: fetch all services with their instance image
    // refs + domains in one round-trip. A failure here aborts the tick —
    // we can't synthesize targets without the service list.
    //
    // Note: `serviceInstances` on `Service` returns only 50 instances unless
    // `first` is set, and every open PR environment adds one per service. It
    // has no environment filter: passing `environmentId` there raises
    // `Unknown argument "environmentId" on field "Service.serviceInstances"`
    // and 400s the whole tick. We fetch every instance and filter by
    // environment client-side below (the loop that finds
    // `environmentId === environmentId`).
    const projectResult = await gql<unknown>(
      `query project($id: String!) {
        project(id: $id) {
          services {
            edges { node {
              id
              name
              serviceInstances(first: 500) {
                edges { node {
                  environmentId
                  source { image }
                  domains { serviceDomains { domain } }
                  latestDeployment { meta createdAt }
                } }
              }
            } }
          }
        }
      }`,
      { id: projectId },
    );
    const parsedProject = ProjectServicesSchema.safeParse(projectResult.data);
    if (!parsedProject.success) {
      // Correlate downstream schema failures with the partial-errors
      // warn that already fired in `gql()` for the same request — see
      // B2 in the CR notes. When the partial-data envelope fires, we
      // tag the schema-failure log with `cause: "partial-data"` so an
      // operator scanning the alert stream can tell "Railway changed
      // their schema" from "Railway returned partial data and the
      // partial payload tripped our shape guard".
      throw new DiscoverySourceSchemaError(
        "railway-services",
        projectResult.partialData
          ? `project response did not match expected shape (cause: partial-data): ${parsedProject.error.message}`
          : `project response did not match expected shape: ${parsedProject.error.message}`,
        undefined,
        parsedProject.error,
      );
    }

    // Apply the YAML-level filter. Label filtering is accepted in the
    // schema for forward compatibility with a future Railway labels API
    // but isn't enforced yet — Railway doesn't expose service labels
    // today. `namePrefix` is the live filter.
    const inventory = parsedProject.data.project.services.edges.map(
      (edge) => edge.node,
    );
    const observed = inventory.flatMap((service) =>
      service.serviceInstances.edges
        .filter((edge) => edge.node.environmentId === environmentId)
        .map((edge) => ({
          name: service.name,
          serviceId: service.id,
          environmentId,
          image: edge.node.source?.image ?? null,
        })),
    );
    const ownedKeys = await ownedDisposableServiceKeys(ctx, observed);
    const excludeSet = new Set(filter.nameExcludes ?? []);
    const services = inventory.filter((svc) => {
      // Project membership alone does not establish an instance in this environment.
      if (
        !svc.serviceInstances.edges.some(
          (edge) => edge.node.environmentId === environmentId,
        )
      )
        return false;
      if (ownedKeys.has(serviceIdentityKey(svc.id, svc.name))) return false;
      if (filter.namePrefix && !svc.name.startsWith(filter.namePrefix)) {
        return false;
      }
      // Exact-name exclusion — applied AFTER the prefix check so the
      // exclusion list only has to enumerate names the prefix already
      // matched. Returning false here skips the per-service env fetch
      // entirely (same path as the prefix miss above) so excluded
      // services cost nothing beyond the project-level round-trip.
      if (excludeSet.has(svc.name)) {
        return false;
      }
      return true;
    });

    // Per-service detail enrichment. Bounded-parallel fan-out — the
    // serial `for-of` loop scaled linearly with service count and
    // routinely hit the discovery `timeout_ms` cap once the fleet grew
    // past ~30 services (each per-service variables() round-trip is
    // ~1s; 41 services serially = >30s, blowing past the 30s cap on
    // image-drift / aimock-wiring). Concurrency 8 puts wall-clock at
    // ~ceil(N/8) round-trips while still keeping the throttle low
    // enough to not look like an abuse pattern to Railway's edge.
    //
    // Failures still degrade the SINGLE service (empty env) rather
    // than aborting the whole tick — same per-service try/catch the
    // serial path used. Tick-wide errors (AbortError, AuthError) still
    // escape the catch and propagate up, killing the whole enumerate.
    const PER_SERVICE_CONCURRENCY = 8;
    type EnrichedRecord = RailwayServiceInfo;
    async function enrichOne(
      svc: (typeof services)[number],
    ): Promise<EnrichedRecord> {
      const instance = svc.serviceInstances.edges.find(
        (e) => e.node.environmentId === environmentId,
      );
      const imageRef = instance?.node.source?.image ?? "";
      const rawDigest = instance?.node.latestDeployment?.meta?.["imageDigest"];
      const deployedDigest = typeof rawDigest === "string" ? rawDigest : "";
      const rawDeployedAt = instance?.node.latestDeployment?.createdAt;
      const deployedAt = typeof rawDeployedAt === "string" ? rawDeployedAt : "";
      const domain =
        instance?.node.domains?.serviceDomains?.[0]?.domain ?? null;
      const publicUrl = domain ? `https://${domain}` : "";

      let env: Record<string, string> = {};
      try {
        const varsResult = await gql<unknown>(
          `query variables($projectId: String!, $environmentId: String!, $serviceId: String!) {
            variables(projectId: $projectId, environmentId: $environmentId, serviceId: $serviceId)
          }`,
          { projectId, environmentId, serviceId: svc.id },
        );
        const parsedVars = VariablesSchema.safeParse(varsResult.data);
        if (!parsedVars.success) {
          ctx.logger.warn("discovery.railway-services.variables-schema", {
            service: svc.name,
            err: parsedVars.error.message,
            ...(varsResult.partialData ? { cause: "partial-data" } : {}),
          });
        } else {
          const vars = parsedVars.data.variables ?? {};
          for (const [k, v] of Object.entries(vars)) {
            env[k] = v === "*****" ? "__SEALED__" : v;
          }
        }
      } catch (err) {
        // AbortError + AuthError escape the catch (see comment block on
        // the original serial path; behaviour preserved here).
        const aborted = isAbortError(err);
        if (aborted || err instanceof DiscoverySourceAuthError) {
          throw err;
        }
        ctx.logger.warn("discovery.railway-services.variables-failed", {
          service: svc.name,
          err: err instanceof Error ? err.message : String(err),
        });
      }

      const registryInfo = demosMap.get(deriveSlugFromServiceName(svc.name));
      return {
        name: svc.name,
        imageRef,
        publicUrl,
        env,
        shape: classifyShape(svc.name, { logger: ctx.logger }),
        deployedDigest,
        demos: registryInfo?.demos ?? [],
        notSupportedFeatures: registryInfo?.notSupportedFeatures ?? [],
        deployedAt,
      };
    }

    // Bounded-pool worker pattern (mirrors probe-invoker's pool):
    // shared cursor across N workers, each pulls the next index until
    // exhausted. Single failed enrichment (one that throws Auth/Abort)
    // rejects the Promise.all, which propagates up to the caller.
    const out: RailwayServiceInfo[] = new Array(services.length);
    let cursor = 0;
    const workers: Promise<void>[] = [];
    const workerCount = Math.min(PER_SERVICE_CONCURRENCY, services.length);
    for (let i = 0; i < workerCount; i++) {
      workers.push(
        (async () => {
          while (cursor < services.length) {
            const idx = cursor++;
            const svc = services[idx];
            if (!svc) break;
            out[idx] = await enrichOne(svc);
          }
        })(),
      );
    }
    await Promise.all(workers);
    return out;
  },
};

/**
 * Build a GraphQL executor against the Railway endpoint that maps every
 * transport/HTTP/body error into one of the typed DiscoverySource*Error
 * classes. Centralised here so the project-level and per-service queries
 * share identical error semantics — an operator reading the log stream
 * sees the same class regardless of which sub-query failed.
 */
/**
 * Result envelope from a `gql()` call. `partialData` is true iff
 * Railway returned both a populated `data` payload AND non-empty
 * `errors[]` — the helper logs `partial-errors` and hands `data`
 * back, so callers should propagate the flag onto any downstream
 * schema-failure log to correlate "partial response" with "shape
 * rejection". See B2 in the discovery probe CR notes.
 */
interface GqlResult<T> {
  data: T;
  partialData: boolean;
}

export const RAILWAY_GRAPHQL_ENDPOINT = ENDPOINT;

/**
 * Extract the GraphQL operation name from a query string.
 *
 * Railway's Cloudflare WAF applies a much stricter rate limit when the
 * `/graphql/v2` endpoint is called without a query string (error 1015 /
 * HTTP 429). The community-confirmed workaround — also used by the
 * official Terraform provider — is to append `?query=<operationName>`
 * to every request. The value is purely cosmetic from a GraphQL
 * standpoint (the real query lives in the POST body); Cloudflare just
 * needs *some* query string to route the request to the relaxed
 * bucket.
 *
 * Returns "anonymous" when the query has no named operation (rare in
 * this file, but possible if a caller passes a bare selection set).
 *
 * Refs:
 *  - https://station.railway.com/questions/railway-api-cloudflare-rate-limiting-369be022
 *  - https://station.railway.com/questions/frequent-graph-ql-api-rate-limiting-erro-d4316760
 */
export function extractOperationName(query: string): string {
  const match = query.match(/(?:query|mutation)\s+(\w+)/);
  return match?.[1] ?? "anonymous";
}

export function makeGql(opts: {
  fetchImpl: typeof fetch;
  token: string;
  sourceName: string;
  abortSignal: AbortSignal | undefined;
  logger: DiscoveryContext["logger"];
}): <T>(
  query: string,
  variables: Record<string, unknown>,
) => Promise<GqlResult<T>> {
  const { fetchImpl, token, sourceName, abortSignal, logger: gqlLogger } = opts;
  return async function gql<T>(
    query: string,
    variables: Record<string, unknown>,
  ): Promise<GqlResult<T>> {
    let res: Response;
    try {
      // Append `?query=<operationName>` to dodge Cloudflare's strict
      // rate-limit bucket for query-string-less GraphQL calls. See
      // `extractOperationName` for the full rationale.
      const url = `${ENDPOINT}?query=${extractOperationName(query)}`;
      res = await fetchImpl(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ query, variables }),
        signal: abortSignal,
      });
    } catch (err) {
      throw new DiscoverySourceTransportError(
        sourceName,
        `fetch failed: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }

    if (res.status === 401 || res.status === 403) {
      const text = await res.text().catch(() => "");
      throw new DiscoverySourceAuthError(
        sourceName,
        `railway gql ${res.status}: ${text}`,
      );
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new DiscoverySourceBackendError(
        sourceName,
        `railway gql ${res.status}: ${text}`,
        res.status,
      );
    }
    let json: { data?: T; errors?: Array<{ message: string }> };
    try {
      json = (await res.json()) as {
        data?: T;
        errors?: Array<{ message: string }>;
      };
    } catch (err) {
      throw new DiscoverySourceSchemaError(
        sourceName,
        `response body was not JSON: ${err instanceof Error ? err.message : String(err)}`,
        undefined,
        err,
      );
    }
    const hasErrors = (json.errors?.length ?? 0) > 0;
    const hasData = json.data !== undefined && json.data !== null;
    if (hasErrors && !hasData) {
      // No `data` payload AND non-empty `errors[]` — the query failed
      // outright. 500 is a synthetic status on this class; schema-shape
      // errors above would reach here if the GraphQL layer surfaced
      // them as `errors[]`.
      throw new DiscoverySourceBackendError(
        sourceName,
        `railway gql errors: ${json.errors!.map((e) => e.message).join("; ")}`,
        500,
      );
    }
    if (hasErrors && hasData) {
      // GraphQL "partial success" envelope: Railway populated `data`
      // but also surfaced non-fatal `errors[]` (e.g. soft-deprecation
      // warnings on a sub-field, or a permission gap on an optional
      // nested field). Discarding `data` here would force every
      // downstream caller into the synthetic-error branch even though
      // the payload they asked for is right there. Log a structured
      // warn so operators can audit the partial-error stream, then
      // hand `data` back. Schema validation downstream catches any
      // shape rot the partial payload introduced.
      gqlLogger.warn("discovery.railway-services.partial-errors", {
        source: sourceName,
        errors: json.errors!.map((e) => e.message),
      });
    }
    return { data: json.data as T, partialData: hasErrors && hasData };
  };
}
