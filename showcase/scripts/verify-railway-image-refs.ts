#!/usr/bin/env npx tsx
/**
 * verify-railway-image-refs.ts — Per-env drift assertion for Railway
 * showcase image refs.
 *
 * Fetches every service in the CopilotKit Showcase Railway project and
 * validates the image reference configured on each env-scoped service
 * instance against the canonical shape for that env:
 *
 *   STAGING : ghcr.io/copilotkit/<repo>:latest              (mutable tag)
 *   PROD    : ghcr.io/copilotkit/<repo>@sha256:<digest>     (immutable pin)
 *
 * <repo> defaults to the Railway service name; per-env overrides live
 * in railway-envs.ts via `repoNameOverride` (currently: SSOT key
 * `aimock` overrides BOTH prod and staging to repo `showcase-aimock`
 * — the fixture-baking wrapper is the permanent, canonical aimock
 * image; prod must be `@sha256`-pinned, staging is `:latest`. Plus
 * pocketbase and webhooks, which override BOTH envs to
 * `showcase-pocketbase` and `showcase-eval-webhook` respectively).
 *
 * Backstory: on 2026-04-21, 18 production services were found with malformed
 * image refs `ghcr.io/copilotkit/showcase-<slug>atest` (missing the `:`
 * before `latest`, so Docker treats `...atest` as the tag). The root cause
 * was an out-of-band MCP/manual mutation — no committed code touched them.
 * This script exists so any future corruption fails loudly and early in CI
 * before a bad deploy goes out.
 *
 * Usage:
 *   npx tsx showcase/scripts/verify-railway-image-refs.ts
 *
 * Requires: RAILWAY_TOKEN env var or ~/.railway/config.json
 * Exit: 0 when every env-scoped instance matches; 1 on any violation.
 */

import { fileURLToPath } from "url";
import {
  ENV_ID_BY_NAME,
  DISPOSABLE_LIFECYCLE_POLICY,
  effectiveStaticGatePolicy,
  PROJECT_ID,
  SERVICES,
  repoNameFor,
} from "./railway-envs";
import type { EnvName } from "./railway-envs";
import {
  RAILWAY_GRAPHQL_ENDPOINT,
  sanitizeErrorBody,
} from "./lib/railway-graphql";
import { RailwayTokenError, resolveRailwayToken } from "./lib/railway-token";

import { classifyRailwayInventory } from "../harness/src/shared/railway-lifecycle";
import type {
  LifecycleIssue,
  RailwayInventoryClassification,
  RailwayLifecyclePolicy,
} from "../harness/src/shared/railway-lifecycle";
import { readRailwayLifecycleEvidence } from "../harness/src/shared/railway-lifecycle-records";

const RAILWAY_API = RAILWAY_GRAPHQL_ENDPOINT;

/**
 * Railway service-name prefix for the starter container fleet. Mirrors the
 * `namePrefix: "starter-"` discovery filter in
 * `showcase/harness/config/probes/starter_smoke.yml` (and the
 * `deriveStarterSlug` strip in `drivers/starter-smoke.ts`).
 */
const STARTER_FLEET_PREFIX = "starter-";

/** The disposable rich-thread runner names its environments `rich-<id>[-source]`. */
const RUNNER_ENVIRONMENT_PREFIX = "rich-";

/**
 * True iff `name` is a starter-container-fleet Railway service
 * (`starter-<slug>`).
 *
 * S2: the 12 known starter-<slug> services are now FULLY SSOT-managed and
 * `gateValidated` in `railway-envs.ts` — they are validated and required in
 * both drift directions exactly like a showcase-* agent, with NO carve-out.
 * This predicate is retained for a single NARROW purpose: tolerating a
 * stray/in-flight `starter-<slug>` live service that is provisioned ahead of
 * (or absent from) its SSOT entry. The current runner's `toleratedUnregistered`
 * wrapper checks name, ID, and lifecycle evidence before allowing that
 * exception; it also covers any service with a staging or prod instance. The legacy name-only `findUntrackedServices` helper also uses
 * this predicate after its name lookup. The predicate alone grants no
 * exemption from the current gate.
 *
 * The `starter_smoke` probe still auto-discovers `starter-*` services at
 * runtime (railway-services source, `namePrefix: "starter-"`), independent of
 * this gate — that is the verification axis for the fleet (S3).
 *
 * NOTE: this matches the `starter-` prefix only — the decommissioned
 * `showcase-starter-*` services use the `showcase-` prefix and are NOT
 * starter-fleet (they are excluded by smoke.yml's nameExcludes instead).
 */
export function isStarterFleetService(name: string): boolean {
  return name.startsWith(STARTER_FLEET_PREFIX);
}

// Canonical shapes per env.
//   Staging :latest pattern — exact-match against `<repo>:latest`.
//   Prod    @sha256:<hex>  — exact-match against `<repo>@sha256:<64 hex>`.
const STAGING_SHAPE = /^ghcr\.io\/copilotkit\/[a-z0-9-]+:latest$/;
const PROD_SHAPE = /^ghcr\.io\/copilotkit\/[a-z0-9-]+@sha256:[0-9a-f]{64}$/;

export interface ValidateOpts {
  env: EnvName;
  /** Expected GHCR repo name. Caller resolves this from SERVICES + env. */
  repoName: string;
}

export interface Violation {
  service: string;
  env: EnvName;
  image: string | null;
  reason: string;
}

/**
 * Pure, unit-testable validator. Caller is responsible for resolving
 * the expected repo name from the SERVICES map (handling per-env
 * overrides) and passing it in here.
 *
 * Returns null when valid, or a Violation describing the failure.
 * The `service` field is left blank ("") so the main loop can fill it in;
 * tests can ignore it.
 */
export function validateImage(
  image: string | null,
  opts: ValidateOpts,
): Violation | null {
  const { env, repoName } = opts;
  // Normalize empty-string to null so the reporter renders `<unset>`
  // rather than a blank line on a missing image.
  const normalizedImage = image === "" ? null : image;
  if (!normalizedImage) {
    return {
      service: "",
      env,
      image: null,
      reason:
        "no image source configured (expected a Docker image, not a repo)",
    };
  }

  if (env === "staging") {
    if (!STAGING_SHAPE.test(normalizedImage)) {
      if (!normalizedImage.startsWith("ghcr.io/copilotkit/")) {
        return {
          service: "",
          env,
          image: normalizedImage,
          reason: `image is not on ghcr.io/copilotkit (got: ${normalizedImage}); staging expects ghcr.io/copilotkit/<repo>:latest`,
        };
      }
      if (/@sha256:/.test(normalizedImage)) {
        return {
          service: "",
          env,
          image: normalizedImage,
          reason:
            "staging must float on :latest, found a @sha256: digest pin. Promote-back-from-prod bug?",
        };
      }
      return {
        service: "",
        env,
        image: normalizedImage,
        reason:
          "image is on ghcr.io/copilotkit but is not the `:latest` shape (staging requires the mutable :latest tag)",
      };
    }
    const expected = `ghcr.io/copilotkit/${repoName}:latest`;
    if (normalizedImage !== expected) {
      return {
        service: "",
        env,
        image: normalizedImage,
        reason: `image repo name mismatches expected (expected exactly ${expected})`,
      };
    }
    return null;
  }

  // env === "prod"
  if (!PROD_SHAPE.test(normalizedImage)) {
    if (!normalizedImage.startsWith("ghcr.io/copilotkit/")) {
      return {
        service: "",
        env,
        image: normalizedImage,
        reason:
          "does not match canonical shape ^ghcr\\.io/copilotkit/[a-z0-9-]+@sha256:[0-9a-f]{64}$",
      };
    }
    if (normalizedImage.endsWith(":latest")) {
      return {
        service: "",
        env,
        image: normalizedImage,
        reason:
          "prod must be pinned to `@sha256:<digest>` (got `:latest`). Run `bin/railway promote` to pin from staging.",
      };
    }
    return {
      service: "",
      env,
      image: normalizedImage,
      reason:
        "does not match canonical prod shape ^ghcr\\.io/copilotkit/[a-z0-9-]+@sha256:[0-9a-f]{64}$",
    };
  }
  // Validate the repo portion (everything before `@sha256:`) matches.
  const repoPart = normalizedImage.split("@", 1)[0]; // "ghcr.io/copilotkit/<repo>"
  const expectedRepo = `ghcr.io/copilotkit/${repoName}`;
  if (repoPart !== expectedRepo) {
    return {
      service: "",
      env,
      image: normalizedImage,
      reason: `image repo name mismatches expected (expected exactly ${expectedRepo}@sha256:<digest>)`,
    };
  }
  return null;
}

/**
 * Coverage assertion — returns the names of SSOT services with
 * `gateValidated: true` that are NOT present in the Railway response
 * for the given env. A non-empty result means the gate should fail
 * (drift in the SSOT-vs-Railway direction: a service was deleted or
 * renamed on Railway without updating the SSOT).
 *
 * Pure / unit-testable. Caller (main()) is responsible for collecting
 * the set of seen SSOT-known service names from the Railway response.
 *
 * Note: `env` is accepted for symmetry and future per-env scoping,
 * but currently the gateValidated flag is env-independent so the
 * result does not depend on it. Result is sorted for stable output.
 */
export function findMissingServices(
  env: EnvName,
  presentServiceNames: Set<string>,
): string[] {
  const missing: string[] = [];
  for (const [name, entry] of Object.entries(SERVICES)) {
    if (effectiveStaticGatePolicy(entry).presence !== "required") continue;
    // Only require the service in an env it actually DECLARES. A service
    // that does not exist in `env` (a single-env worker) is not "missing"
    // from that env — it was never expected there. (Every gateValidated
    // service today is dual-env, so this preserves the prior behavior;
    // the guard generalizes the gate to single-env gateValidated entries.)
    if (!entry.environments[env]) continue;
    if (!presentServiceNames.has(name)) missing.push(name);
  }
  return missing.sort();
}

/**
 * Retained name-only helper used by legacy tests. Returns names that fail
 * its SERVICES name lookup and do not have the starter-fleet prefix.
 * It receives no service IDs and cannot validate them.
 *
 * The current runner (`runRailwayImageGate`, called by `main`) does not use
 * this helper for inventory authorization. It requires an own-name SERVICES
 * entry with the exact `serviceId` before applying ignored image policy;
 * lifecycle ownership and `toleratedUnregistered` handle its allowed exceptions.
 */
export function findUntrackedServices(
  railwayServiceNames: ReadonlySet<string>,
): string[] {
  const untracked: string[] = [];
  for (const name of railwayServiceNames) {
    const entry = SERVICES[name];
    // This legacy lookup skips truthy SERVICES[name] values regardless of
    // gate flags. It does not check own properties or service IDs.
    if (entry) continue;
    // The legacy helper also skips starter-* names after the lookup above.
    // The current runner applies the stricter toleratedUnregistered checks.
    if (isStarterFleetService(name)) continue;
    untracked.push(name);
  }
  return untracked.sort();
}

export interface FailureSummaryInput {
  violations: Violation[];
  missingByEnv: Record<EnvName, string[]>;
  untracked: string[];
  checked: number;
  skipped: number;
  lifecycleFailures?: readonly LifecycleIssue[];
}

export interface FailureSummaryOutput {
  shouldFail: boolean;
  lines: string[];
}

/**
 * Pure failure-summary builder. Takes the three classes of finding
 * the gate produces and returns the lines main() should print plus a
 * boolean indicating whether to exit non-zero. Extracted from main()
 * so it can be unit-tested without going through GraphQL.
 *
 * Three failure classes (all REFUSE — none are warnings):
 *   1. shape violations (Violation[])
 *   2. SSOT->Railway drift (gateValidated SSOT services missing on Railway)
 *   3. Railway->SSOT drift (Railway services without an exact registered
 *      name and service ID match or an allowed lifecycle exception)
 */
export function summarizeFailures(
  input: FailureSummaryInput,
): FailureSummaryOutput {
  const { violations, missingByEnv, untracked, checked, skipped } = input;
  // Sum + iterate across EVERY env present in missingByEnv (not a hardcoded
  // prod/staging pair) so the gate generalizes to any SSOT env. Sorted for
  // stable output ordering.
  const missingEnvNames = Object.keys(missingByEnv).sort();
  const totalMissing = missingEnvNames.reduce(
    (sum, env) => sum + missingByEnv[env].length,
    0,
  );
  const lifecycleFailures = input.lifecycleFailures ?? [];
  const shouldFail =
    violations.length > 0 ||
    totalMissing > 0 ||
    untracked.length > 0 ||
    lifecycleFailures.length > 0;
  const lines: string[] = [];

  if (!shouldFail) return { shouldFail, lines };

  lines.push(
    `\n✗ Railway image-ref drift detected (${violations.length} violations across ${checked} env-scoped instances; ${totalMissing} missing services; ${untracked.length} untracked Railway services; ${skipped} skipped)\n`,
  );
  for (const v of violations) {
    lines.push(`  ✗ [${v.env}] ${v.service}`);
    lines.push(`    current:  ${v.image ?? "<unset>"}`);
    lines.push(`    reason:   ${v.reason}`);
  }
  for (const env of missingEnvNames) {
    for (const name of missingByEnv[env]) {
      lines.push(`  ✗ [${env}] ${name}`);
      lines.push(`    current:  <missing from Railway>`);
      lines.push(
        `    reason:   gateValidated SSOT service has no serviceInstance in ${env} — was it deleted or renamed?`,
      );
    }
  }
  for (const name of untracked) {
    lines.push(`  ✗ [railway] ${name}`);
    lines.push(`    current:  <present on Railway, absent from SSOT>`);
    lines.push(
      `    reason:   Railway service "${name}" is not in the SSOT with its exact name and service ID. Reconcile both the recorded service name and service ID in SERVICES in showcase/scripts/railway-envs.ts with the intended permanent resource, or remove the unknown resource. gateIgnore controls image policy only for an already exact registered identity; it cannot grant inventory membership or coexist with gateValidated: true.`,
    );
  }
  for (const issue of lifecycleFailures) {
    lines.push(
      `  [lifecycle:${issue.code}] ${issue.message}${issue.runId ? ` (run ${issue.runId})` : ""}${issue.serviceId ? ` service ${issue.serviceId}` : ""}${issue.environmentId ? ` environment ${issue.environmentId}` : ""}`,
    );
  }
  lines.push(
    `\nFix via Railway dashboard, \`bin/railway pin\`, \`bin/railway promote\`, or \`showcase/scripts/redeploy-env.ts\`.\n`,
  );
  return { shouldFail, lines };
}

// ── Railway GraphQL plumbing ────────────────────────────────────────────

/**
 * Resolve the Railway bearer token for this run. Wraps the shared
 * `resolveRailwayToken` envelope and maps any RailwayTokenError onto
 * the script's exit-1 contract (operator/config error). The shared
 * helper never calls process.exit — exit-code mapping lives HERE.
 */
function getToken(): string {
  try {
    return resolveRailwayToken().token;
  } catch (e) {
    if (e instanceof RailwayTokenError) {
      console.error(e.message);
      process.exit(1);
    }
    throw e;
  }
}

async function railwayGql<T = unknown>(
  query: string,
  variables: Record<string, unknown> = {},
): Promise<T> {
  const token = getToken();
  const res = await fetch(RAILWAY_API, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) {
    // sanitize: Cloudflare WAF blocks return multi-KB HTML pages —
    // strip angle brackets + control chars and cap at the shared
    // default to keep CI logs readable.
    const body = sanitizeErrorBody(await res.text());
    throw new Error(`Railway API error: ${res.status} ${body}`);
  }
  const json = (await res.json()) as {
    data?: T;
    errors?: Array<{ message: string }>;
  };
  if (json.errors?.length) {
    throw new Error(
      `Railway GraphQL errors:\n${json.errors.map((e) => `  - ${e.message}`).join("\n")}`,
    );
  }
  return json.data as T;
}

export interface ProjectServicesWithInstances {
  // Railway returns project: null (no GraphQL `errors` block) when the
  // PROJECT_ID is wrong OR the token lacks access — type accordingly so
  // the null-check in main() is enforced by the compiler.
  project: {
    /** Queried by main; fixtures may omit it when no runner environment exists. */
    environments?: {
      edges: Array<{ node: { id: string; name: string } }>;
    };
    services: {
      edges: Array<{
        node: {
          id: string;
          name: string;
          serviceInstances: {
            /** Queried by main; fixtures may omit it. */
            pageInfo?: { hasNextPage: boolean };
            edges: Array<{
              node: {
                environmentId: string;
                source: { image: string | null } | null;
              };
            }>;
          };
        };
      }>;
    };
  } | null;
}

/** A live service that exists in staging or prod but is not yet in SERVICES. */
export interface UnregisteredService {
  name: string;
  serviceId: string;
  environmentIds: string[];
}

export interface ImageGateResult extends FailureSummaryInput {
  summary: FailureSummaryOutput;
  lifecycle: RailwayInventoryClassification;
  /** Warned, not failed: created on Railway ahead of its SERVICES entry. */
  unregistered: UnregisteredService[];
}

/**
 * Warning lines for services created on Railway before SERVICES lists them.
 * Pure so tests can check the wording without GraphQL.
 */
export function formatUnregisteredWarnings(
  services: readonly UnregisteredService[],
): string[] {
  const envName = (id: string) =>
    Object.entries(ENV_ID_BY_NAME).find(([, envId]) => envId === id)?.[0] ?? id;
  return services.flatMap(({ name, serviceId, environmentIds }) => [
    `⚠ WARN unregistered Railway service "${name}" (${serviceId}) in ${environmentIds.map(envName).join(", ")}`,
    `    It exists on Railway but not in SERVICES in showcase/scripts/railway-envs.ts, so its image is not checked and it is not deployed or promoted by CI. Add it to SERVICES with this exact name and service ID.`,
  ]);
}

/**
 * Read configured ownership evidence and check a complete project response.
 * main uses this runner; fixture callers may inject separately approved policy and time.
 */
export async function runRailwayImageGate(input: {
  data: ProjectServicesWithInstances;
  recordsFile?: string;
  now?: Date;
  policy?: RailwayLifecyclePolicy;
}): Promise<ImageGateResult> {
  const { data } = input;
  if (!data.project) {
    throw new Error(
      `Railway project ${PROJECT_ID} returned null — check PROJECT_ID and that the Railway token has access to this project.`,
    );
  }
  // Railway returns 50 instances per service unless asked for more, and every
  // open PR adds one. A cut-off list would report live services as missing.
  const truncated = data.project.services.edges
    .filter(({ node }) => node.serviceInstances.pageInfo?.hasNextPage)
    .map(({ node }) => node.name);
  if (truncated.length > 0) {
    throw new Error(
      `Railway returned an incomplete instance list for: ${truncated.join(", ")}. Raise the serviceInstances page size.`,
    );
  }
  const staticPolicies = new Map(
    Object.entries(SERVICES).map(([name, entry]) => [
      name,
      effectiveStaticGatePolicy(entry),
    ]),
  );
  const now = input.now ?? new Date();
  const policy = input.policy ?? DISPOSABLE_LIFECYCLE_POLICY;
  const evidence = await readRailwayLifecycleEvidence(
    input.recordsFile,
    policy,
    now,
  );
  const runs = evidence.status === "valid" ? evidence.snapshot.runs : [];
  const observed = data.project.services.edges.flatMap(({ node }) =>
    node.serviceInstances.edges.map(({ node: instance }) => ({
      name: node.name,
      serviceId: node.id,
      environmentId: instance.environmentId,
      image: instance.source?.image ?? null,
    })),
  );
  // This is a project-wide query, so absence in every registered/recorded env is known.
  const lifecycle = classifyRailwayInventory({
    policy,
    evidence,
    now,
    projectId: PROJECT_ID,
    observedEnvironmentIds: [
      ...new Set([
        ...Object.values(ENV_ID_BY_NAME),
        ...runs.map((run) => run.environmentId),
        ...observed.map((service) => service.environmentId),
      ]),
    ],
    services: observed,
  });
  const permanentServiceIds = new Set(
    Object.values(SERVICES).map((entry) => entry.serviceId),
  );
  // Disposable-runner environments, by the runner's `rich-` naming. Without
  // registry evidence the gate cannot see recorded runs, so it must not grant
  // exceptions there by name alone.
  const runnerEnvironmentIds = new Set(
    (data.project.environments?.edges ?? [])
      .filter(({ node }) => node.name.startsWith(RUNNER_ENVIRONMENT_PREFIX))
      .map(({ node }) => node.id),
  );
  // A service created on Railway before SERVICES lists it is warned, not
  // failed, when it has an instance in staging or prod: that is the normal
  // order for adding a Showcase service, and failing it blocked every
  // pipeline. Its other instances (docs-preview environments copy staging)
  // are tolerated too. The disposable runner only creates services that have
  // no instance in any other environment, so this cannot hide its leftovers.
  // The older starter-* carveout also covers services with no staging/prod
  // instance. Permanent IDs, registered names with another ID, runner or
  // recorded environments, disposable claims, and invalid evidence never qualify.
  const stagingOrProdIds = new Set(Object.values(ENV_ID_BY_NAME));
  const inStagingOrProd = new Set(
    observed
      .filter((service) => stagingOrProdIds.has(service.environmentId))
      .map((service) => service.serviceId),
  );
  const toleratedUnregistered = (
    name: string,
    serviceId: string,
    environmentId?: string,
  ): boolean =>
    !Object.hasOwn(SERVICES, name) &&
    !permanentServiceIds.has(serviceId) &&
    (isStarterFleetService(name) || inStagingOrProd.has(serviceId)) &&
    evidence.status !== "invalid" &&
    !(environmentId !== undefined && runnerEnvironmentIds.has(environmentId)) &&
    !runs.some(
      (run) =>
        run.environmentId === environmentId ||
        run.services.some(
          (service) => service.name === name || service.serviceId === serviceId,
        ),
    );
  const lifecycleFailures = lifecycle.failures.filter(
    (issue) =>
      issue.code !== "unknown-service" ||
      !observed.some(
        (service) =>
          service.serviceId === issue.serviceId &&
          service.environmentId === issue.environmentId &&
          toleratedUnregistered(
            service.name,
            service.serviceId,
            service.environmentId,
          ),
      ),
  );
  const violations: Violation[] = [];
  let checked = 0;
  let skipped = 0;
  const seenByEnv: Record<EnvName, Set<string>> = Object.fromEntries(
    Object.keys(ENV_ID_BY_NAME).map((env) => [env, new Set<string>()]),
  );
  const untrackedNames = new Set<string>();
  const unregistered: UnregisteredService[] = [];
  for (const { node: service } of data.project.services.edges) {
    const entry = Object.hasOwn(SERVICES, service.name)
      ? SERVICES[service.name]
      : undefined;
    const instances = lifecycle.services.filter(
      (instance) =>
        instance.serviceId === service.id && instance.name === service.name,
    );
    const exactPermanent = entry?.serviceId === service.id;
    if (!exactPermanent) {
      if (
        instances.length === 0
          ? !toleratedUnregistered(service.name, service.id)
          : instances.some(
              (instance) =>
                instance.classification !== "owned-disposable" &&
                !toleratedUnregistered(
                  instance.name,
                  instance.serviceId,
                  instance.environmentId,
                ),
            )
      )
        untrackedNames.add(service.name);
      else if (instances.length > 0 && inStagingOrProd.has(service.id))
        unregistered.push({
          name: service.name,
          serviceId: service.id,
          environmentIds: instances.map((instance) => instance.environmentId),
        });
      continue;
    }
    if (staticPolicies.get(service.name)!.image === "ignored") {
      skipped++;
      continue;
    }
    for (const env of Object.keys(entry.environments)) {
      const instance = instances.find(
        (candidate) =>
          candidate.environmentId === ENV_ID_BY_NAME[env] &&
          candidate.classification === "permanent",
      );
      if (!instance) continue;
      seenByEnv[env].add(service.name);
      checked++;
      const violation = validateImage(instance.image, {
        env,
        repoName: repoNameFor(service.name, env),
      });
      if (violation) violations.push({ ...violation, service: service.name });
    }
  }
  const missingByEnv = Object.fromEntries(
    Object.keys(ENV_ID_BY_NAME).map((env) => [
      env,
      findMissingServices(env, seenByEnv[env]),
    ]),
  );
  const untracked = [...untrackedNames].sort();
  const result = {
    violations,
    missingByEnv,
    untracked,
    checked,
    skipped,
    lifecycleFailures,
  };
  return {
    ...result,
    lifecycle: { ...lifecycle, failures: lifecycleFailures },
    unregistered,
    summary: summarizeFailures(result),
  };
}

async function main(): Promise<void> {
  const data = await railwayGql<ProjectServicesWithInstances>(
    `query project($id: String!) {
      project(id: $id) {
        environments { edges { node { id name } } }
        services {
          edges { node {
            id
            name
            serviceInstances(first: 500) {
              pageInfo { hasNextPage }
              edges { node { environmentId source { image } } }
            }
          } }
        }
      }
    }`,
    { id: PROJECT_ID },
  );

  const { summary, checked, skipped, lifecycle, unregistered } =
    await runRailwayImageGate({
      data,
      recordsFile: process.env.SHOWCASE_DISPOSABLE_RUN_RECORDS_FILE,
    });

  for (const line of formatUnregisteredWarnings(unregistered))
    console.warn(line);
  if (process.env.GITHUB_ACTIONS === "true")
    for (const { name, serviceId } of unregistered)
      console.log(
        `::warning title=Unregistered Railway service::"${name}" (${serviceId}) is on Railway but not in SERVICES (showcase/scripts/railway-envs.ts)`,
      );

  for (const issue of lifecycle.diagnostics) {
    console.log(
      `[lifecycle:${issue.code}] ${issue.message}${issue.runId ? ` (run ${issue.runId})` : ""}`,
    );
  }

  if (summary.shouldFail) {
    for (const line of summary.lines) console.error(line);
    process.exit(1);
  }

  console.log(
    `✓ ${checked} env-scoped instances verified (${skipped} skipped)`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
