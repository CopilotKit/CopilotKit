import type { A2uiFormat } from "./a2ui-format.js";
/**
 * D5 — script registry.
 *
 * The D5 path (the D6 driver `drivers/d6-all-pills.ts`, run as "D6
 * take-one") discovers per-feature scripts at
 * runtime by scanning `src/probes/scripts/d5-*.{js,ts}` and invoking each
 * file's top-level `registerD5Script(...)` call. The registry maps a
 * `D5FeatureType` to the script that owns it.
 *
 * Why a registry (not static imports):
 *   - Wave 2b ships 6 feature scripts in parallel, one per agent. Static
 *     imports would force all six files to exist before the driver
 *     compiles. With the registry pattern the driver lives independently
 *     of the script set; the dynamic loader picks up whatever scripts
 *     exist on disk and the registry collects them by feature type.
 *
 * A single registered `D5Script` may claim multiple feature types (e.g.
 * one shared-state script covering both `shared-state-read` and
 * `shared-state-write`, or one mcp-subagents script covering both
 * `mcp-apps` and `subagents`). Registration loops `featureTypes` and
 * writes one map entry per type; double-registration of the same
 * featureType throws so script-file collisions surface loudly at boot
 * rather than racing on which one wins.
 */

import type {
  CanonicalConversation,
  ConversationTurn,
} from "./conversation-runner.js";

/**
 * Closed enum of D5 feature types. Wave 2b script authors must use one
 * of these literals when populating `D5Script.featureTypes`. Adding a
 * new feature type is a deliberate registry change — a script that
 * registers an unknown literal is a TypeScript error, not silently
 * accepted.
 */
export type D5FeatureType =
  | "agentic-chat"
  | "tool-rendering"
  | "shared-state-read"
  | "shared-state-write"
  | "hitl-approve-deny"
  | "hitl-text-input"
  // `headless-simple` is named after the demo route it covers
  // (`/demos/headless-simple`). It used to be `gen-ui-headless`, but
  // the simple template was refactored to text-in/text-out without any
  // gen-UI surface — the literal was renamed in lock-step so the slug
  // describes what it actually probes. `headless-complete` keeps its
  // `gen-ui-headless-complete` literal because that demo still drives
  // the full gen-UI surface (`useComponent` + `useRenderTool` + MCP).
  | "headless-simple"
  | "gen-ui-headless-complete"
  | "gen-ui-custom"
  | "mcp-apps"
  | "subagents"
  // Chat-surface family (LGP coverage wave) — assert the surface renders
  // and (where applicable) round-trips a chat message inside its scope.
  | "chat-slots"
  | "chat-css"
  | "prebuilt-sidebar"
  | "prebuilt-popup"
  // Platform family — auth flow, file uploads, runtime agent config.
  | "auth"
  | "multimodal"
  | "agent-config"
  // Frontend-tools family — sync vs async result settling.
  | "frontend-tools"
  | "frontend-tools-async"
  | "threadid-frontend-tool-roundtrip"
  // Reasoning family — custom slot and built-in/default slot are separate
  // probe identities so an integration declaring both must pass both routes.
  | "reasoning-custom"
  | "reasoning-default"
  // State family — streaming state updates and read-only agent context.
  | "shared-state-streaming"
  | "readonly-state-context"
  // Generative-UI family — declarative, A2UI fixed-schema, open-shape, agent-driven.
  | "gen-ui-declarative"
  // A2UI error recovery — the validate->retry recovery loop made
  // visible (heal vs. exhaust). Drives `/demos/a2ui-recovery`.
  | "a2ui-recovery"
  | "gen-ui-a2ui-fixed"
  | "gen-ui-open"
  | "gen-ui-open-advanced"
  | "gen-ui-agent"
  // Tool-rendering catchall family — split from the shared `tool-rendering`
  // literal so the default catchall (built-in renderer) and the custom
  // catchall (user-supplied wildcard renderer) get their own probes that
  // assert distinct testid contracts. See Phase-2A in
  // `.claude/specs/lgp-test-genuine-pass.md`.
  | "tool-rendering-default-catchall"
  | "tool-rendering-custom-catchall"
  // Interrupt family — LangGraph-interrupt-driven HITL (distinct from
  // useHumanInTheLoop hook patterns).
  | "gen-ui-interrupt"
  // Headless-interrupt — same `interrupt(...)` backend pattern as
  // gen-ui-interrupt, but the time-picker mounts in a separate "app
  // surface" pane (left) instead of inline inside the chat bubble.
  // Probes `useHeadlessInterrupt` (custom-event subscribe + manual
  // `runAgent({forwardedProps:{command:{resume,...}}})`).
  | "interrupt-headless"
  // Tool-rendering with reasoning chain — combines per-tool renderers
  // (WeatherCard / FlightListCard / catchall) with a `reasoningMessage`
  // slot rendering reasoning tokens. Distinct from `tool-rendering`
  // (no reasoning) and the reasoning display probes (no per-tool renderers).
  | "tool-rendering-reasoning-chain"
  // BYOC family — bring-your-own-component structured-output rendering
  // (one literal covers hashbrown + json-render via preNavigateRoute).
  | "byoc"
  // Voice family — voice input/output.
  | "voice"
  // Beautiful Chat family — one literal per pill on /demos/beautiful-chat
  // because CopilotKit v2 only renders the FIRST useComponent tool call
  // in a conversation. Splitting into per-pill scripts means each probe
  // gets its own browser launch (fresh page, fresh conversation), which
  // sidesteps the multi-turn rendering quirk. CATALOG_TO_D5_KEY maps
  // `beautiful-chat` to all five listed literals; `isD5Green` requires
  // every listed key to be green for the cell to advance to D5. See
  // `_beautiful-chat-shared.ts` for the full rationale and the
  // Excalidraw / Calculator / Sales Dashboard / Task Manager exclusions.
  | "beautiful-chat-toggle-theme"
  | "beautiful-chat-pie-chart"
  | "beautiful-chat-bar-chart"
  | "beautiful-chat-search-flights"
  | "beautiful-chat-schedule-meeting"
  | "background-agents"
  | "observational-memory"
  | "browser-use-smoke";

/**
 * Closed-set runtime mirror of `D5FeatureType`. Kept in lock-step with
 * the type union manually. The `satisfies` constraint ensures no invalid
 * entries but does not enforce completeness.
 */
const D5_FEATURE_TYPES: readonly D5FeatureType[] = [
  "agentic-chat",
  "tool-rendering",
  "shared-state-read",
  "shared-state-write",
  "hitl-approve-deny",
  "hitl-text-input",
  "headless-simple",
  "gen-ui-headless-complete",
  "gen-ui-custom",
  "mcp-apps",
  "subagents",
  "chat-slots",
  "chat-css",
  "prebuilt-sidebar",
  "prebuilt-popup",
  "auth",
  "multimodal",
  "agent-config",
  "frontend-tools",
  "frontend-tools-async",
  "threadid-frontend-tool-roundtrip",
  "reasoning-custom",
  "reasoning-default",
  "shared-state-streaming",
  "readonly-state-context",
  "gen-ui-declarative",
  "a2ui-recovery",
  "gen-ui-a2ui-fixed",
  "gen-ui-open",
  "gen-ui-open-advanced",
  "gen-ui-agent",
  "tool-rendering-default-catchall",
  "tool-rendering-custom-catchall",
  "gen-ui-interrupt",
  "interrupt-headless",
  "tool-rendering-reasoning-chain",
  "byoc",
  "voice",
  "beautiful-chat-toggle-theme",
  "beautiful-chat-pie-chart",
  "beautiful-chat-bar-chart",
  "beautiful-chat-search-flights",
  "beautiful-chat-schedule-meeting",
  "background-agents",
  "observational-memory",
  "browser-use-smoke",
] as const satisfies readonly D5FeatureType[];

/**
 * Runtime type guard for `D5FeatureType`. Use this to validate
 * untrusted strings (CLI args, env vars, JSON) BEFORE handing them to
 * registry-aware code that types its parameters as `D5FeatureType`.
 *
 * Replaces ad-hoc `value as D5FeatureType` casts that would let an
 * unknown string slip past the type system and silently mismatch
 * against an empty registry.
 */
export function isD5FeatureType(value: unknown): value is D5FeatureType {
  return (
    typeof value === "string" &&
    (D5_FEATURE_TYPES as readonly string[]).includes(value)
  );
}

/**
 * Build context handed to `D5Script.buildTurns`. Scripts use this to
 * customise their conversation per-integration / per-feature without
 * having to import the driver itself. `baseUrl` is the integration's
 * publicly-reachable URL (e.g. `https://showcase-langgraph-python.example.com`)
 * so a script that needs to assert against a specific page in the same
 * conversation can compose absolute URLs.
 */
export interface D5BuildContext {
  integrationSlug: string;
  featureType: D5FeatureType;
  baseUrl: string;
  /** Optional server inference format; omitted preserves each integration default. */
  a2uiFormat?: A2uiFormat;
  /**
   * Whether this environment replays the integration's audio transcription
   * from aimock, so the voice script may upload its sample. Omitted means
   * no replay: a runtime reporting transcription on may use a real provider.
   */
  transcriptionReplay?: boolean;
}

/**
 * Optional context handed to `D5Script.preNavigateRoute`. Scripts that
 * need to vary the navigation route based on which registry demo IDs
 * triggered this featureType (e.g. legacy `hitl` vs. modern
 * `hitl-in-chat`) can read `demos` and branch. Existing scripts that
 * take no arguments continue to work unchanged — the parameter is
 * optional and ignored by zero-arg implementations.
 *
 * `demos` mirrors the `demos[]` populated by `railway-services`
 * discovery from `feature-registry.json` for this integration. When
 * the driver doesn't have demo information available (e.g. tests
 * passing `features` directly, or e2e-parity's snapshot path) the
 * field is omitted; scripts must therefore tolerate a missing /
 * empty `demos` and return a sensible default route.
 */
export interface D5RouteContext {
  demos?: readonly string[];
}

/**
 * D5 script contract. One file under `src/probes/scripts/d5-<name>.ts`
 * exports a top-level `registerD5Script(...)` call with this shape.
 *
 *   - `featureTypes`: every feature this script claims. Multiple entries
 *     mean the same conversation works for >1 feature (e.g. shared-state
 *     read+write).
 *   - `fixtureFile`: basename under `showcase/harness/fixtures/d5/` that the
 *     conversation expects. Reference only — the runtime fixture wiring
 *     happens elsewhere (showcase-aimock loads the file). The driver
 *     surfaces this on the side row's signal so the dashboard can link
 *     directly to the canonical fixture for triage.
 *   - `buildTurns`: produces the per-tick conversation turn list. Called
 *     once per (integration, featureType) pair; the script may branch on
 *     `ctx.integrationSlug` if the conversation differs by integration.
 *   - `preNavigateRoute`: optional override for the URL path the driver
 *     navigates to. Default is `/demos/<featureType>`. Scripts where the
 *     showcase exposes the feature under a different route id (e.g.
 *     `mcp-apps` → `/demos/subagents`) override here.
 */
export interface D5Script {
  canonical?: CanonicalConversation;
  featureTypes: D5FeatureType[];
  fixtureFile?: string;
  buildTurns: (ctx: D5BuildContext) => ConversationTurn[];
  preNavigateRoute?: (
    featureType: D5FeatureType,
    ctx?: D5RouteContext,
  ) => string;
}

/**
 * Module-level registry. Keyed by feature type. `Map.get` returns
 * `undefined` for unregistered features — the driver treats that as
 * "skip this feature" and emits a `state: "skipped"` (mapped to green
 * with a `note`) per spec.
 *
 * Mutable on purpose: the dynamic loader populates this map at boot and
 * tests reset it via `__clearD5RegistryForTesting`.
 */
export const D5_REGISTRY: Map<D5FeatureType, D5Script> = new Map();

/**
 * Register a D5 script. Throws `Error` on double-registration of any
 * featureType so script-file collisions surface at boot rather than
 * silently dropping one of the conflicting scripts.
 *
 * Wave 2b script files invoke this at module top-level; the dynamic
 * loader's `await import(...)` triggers the registration as a side
 * effect of the import.
 */
export function registerD5Script(script: D5Script): void {
  if (script.featureTypes.length === 0) {
    throw new Error(
      "registerD5Script: featureTypes must contain at least one entry",
    );
  }
  // Validate ALL featureTypes upfront so a collision on (e.g.) the
  // second entry doesn't leave the first one half-registered. Without
  // this two-pass approach, a script with `featureTypes: ["a", "b"]`
  // where `b` collides would still register `a` before throwing — the
  // registry would then be in a partial state where the failed script
  // is partially "won".
  for (const featureType of script.featureTypes) {
    if (D5_REGISTRY.has(featureType)) {
      throw new Error(
        `registerD5Script: featureType "${featureType}" already registered (fixtureFile: "${script.fixtureFile}")`,
      );
    }
  }
  for (const featureType of script.featureTypes) {
    D5_REGISTRY.set(featureType, script);
  }
}

/**
 * Look up a script for a feature type. Returns `undefined` when no
 * script has registered the feature — driver maps that to a skipped
 * row.
 */
export function getD5Script(featureType: D5FeatureType): D5Script | undefined {
  return D5_REGISTRY.get(featureType);
}

/**
 * Test-only helper: empty the registry so each test starts fresh. NOT
 * exported through the package barrel; tests reach in directly.
 */
export function __clearD5RegistryForTesting(): void {
  D5_REGISTRY.clear();
}
