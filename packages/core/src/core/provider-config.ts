import type { AbstractAgent } from "@ag-ui/client";
import {
  COPILOT_CLOUD_CHAT_URL,
  COPILOT_CLOUD_PUBLIC_API_KEY_HEADER,
  checkRemovedOptions,
  ɵanySchema,
} from "@copilotkit/shared";
import type { DebugConfig, RemovedOption } from "@copilotkit/shared";
import type { CopilotRuntimeTransport, FrontendTool } from "../types";
import { ɵbuildHumanInTheLoopTool } from "./human-in-the-loop";
import type { ɵHumanInTheLoopRegistry } from "./human-in-the-loop";
import type { CopilotKitCoreErrorHandler } from "./core";
import type { CopilotKitHeadersSource } from "./header-source";
import type { LearningConfig } from "./learning-bridge";
import type { CopilotKitMessageFilter } from "./message-filter";

/**
 * @internal The header that carries the Copilot Cloud public API key. Every
 * framework provider adds it to the request headers when a key is set.
 */
export const ɵCOPILOT_CLOUD_PUBLIC_API_KEY_HEADER =
  COPILOT_CLOUD_PUBLIC_API_KEY_HEADER;

/**
 * @internal The Copilot Cloud runtime URL. Providers use it when a public key
 * is set and no `runtimeUrl` is given.
 */
export const ɵCOPILOT_CLOUD_RUNTIME_URL = COPILOT_CLOUD_CHAT_URL;

/** @internal The framework-neutral provider inputs that need normalizing. */
export interface ɵProviderConfigInput {
  runtimeUrl?: string;
  /** `publicApiKey` in React and Vue, `licenseKey` in Angular. */
  publicApiKey?: string;
  publicLicenseKey?: string;
  /** Maps to a transport when `runtimeTransport` is not set. */
  useSingleEndpoint?: boolean;
  /** Wins over `useSingleEndpoint`. */
  runtimeTransport?: CopilotRuntimeTransport;
  /** `agents__unsafe_dev_only` in React and Vue, `agents` in Angular. */
  agents__unsafe_dev_only?: Readonly<Record<string, AbstractAgent>>;
  selfManagedAgents?: Readonly<Record<string, AbstractAgent>>;
  properties?: Record<string, unknown>;
}

/** @internal Codes of the problems {@link ɵresolveProviderConfig} reports. */
export type ɵProviderConfigDiagnosticCode =
  | "missing_runtime_config"
  | "self_managed_agents_without_license";

/**
 * @internal A problem with the provider config. An `"error"` makes the
 * provider throw in production and warn otherwise. A `"warn"` always warns.
 */
export interface ɵProviderConfigDiagnostic {
  level: "error" | "warn";
  code: ɵProviderConfigDiagnosticCode;
  message: string;
}

const EMPTY_PROPERTIES: Readonly<Record<string, unknown>> = Object.freeze({});

const MISSING_RUNTIME_CONFIG_MESSAGE =
  "Missing required prop: 'runtimeUrl' or 'publicApiKey' or 'publicLicenseKey'";

const SELF_MANAGED_AGENTS_WITHOUT_LICENSE_MESSAGE =
  "[CopilotKit] `selfManagedAgents` is part of CopilotKit's Enterprise " +
  "Intelligence tier. Provide a `publicLicenseKey` for production " +
  "use — contact the CopilotKit team about licensing.";

/**
 * @internal The default headers for a public key: the Copilot Cloud key
 * header, or none without a key. Adapters pass the result to
 * `ɵwithHeaderDefaults`. It depends only on the key, so adapters can memoize
 * it on the key.
 *
 * @example
 * ɵpublicKeyHeaderDefaults("ck_pub_…"); // { "X-CopilotCloud-Public-Api-Key": "ck_pub_…" }
 */
export function ɵpublicKeyHeaderDefaults(
  publicKey: string | undefined,
): Record<string, string> {
  return publicKey ? { [ɵCOPILOT_CLOUD_PUBLIC_API_KEY_HEADER]: publicKey } : {};
}

function toRuntimeTransport(
  runtimeTransport: CopilotRuntimeTransport | undefined,
  useSingleEndpoint: boolean | undefined,
) {
  if (runtimeTransport !== undefined) return runtimeTransport;
  if (useSingleEndpoint === true) return "single";
  if (useSingleEndpoint === false) return "rest";
  return "auto";
}

/**
 * @internal Turn provider options into the values `CopilotKitCore` takes.
 *
 * - The public key is `publicApiKey`, else `publicLicenseKey`.
 * - The runtime URL is `runtimeUrl`, else Copilot Cloud when a key is set.
 * - The transport is `runtimeTransport`, else `useSingleEndpoint` mapped to
 *   `"single"` (true), `"rest"` (false) or `"auto"` (unset).
 * - The agents are the dev agents with `selfManagedAgents` on top. An
 *   explicitly passed agent record, even an empty one, counts as a runtime
 *   config: the app may register its agents after startup. Omitting both
 *   records (with no runtime URL or key) is the missing-config error.
 * - The properties are the input object, or a shared empty object.
 * - The header defaults carry the public key header when a key is set.
 *
 * It does not log or throw. The provider reports `diagnostics` (see
 * {@link ɵreportProviderConfigDiagnostics}).
 *
 * @example
 * const resolved = ɵresolveProviderConfig({ publicApiKey: "ck_pub_…" });
 * resolved.runtimeUrl; // the Copilot Cloud URL
 */
export function ɵresolveProviderConfig(input: ɵProviderConfigInput) {
  const publicKey = input.publicApiKey ?? input.publicLicenseKey;
  const agents = {
    ...input.agents__unsafe_dev_only,
    ...input.selfManagedAgents,
  };
  const properties = input.properties ?? EMPTY_PROPERTIES;
  const headerDefaults = ɵpublicKeyHeaderDefaults(publicKey);

  const diagnostics: ɵProviderConfigDiagnostic[] = [];
  const hasLocalAgents = Object.keys(agents).length > 0;
  // An explicitly passed record, even an empty one, means the app manages
  // its agents itself and may register them after startup (for example
  // Angular's `updateRuntime`), so it is not a missing runtime config.
  // Adapters must pass `undefined` for an omitted prop, not a default `{}`,
  // or this distinction is lost.
  const agentsExplicitlyConfigured =
    input.agents__unsafe_dev_only !== undefined ||
    input.selfManagedAgents !== undefined;
  if (
    !input.runtimeUrl &&
    !publicKey &&
    !hasLocalAgents &&
    !agentsExplicitlyConfigured
  ) {
    diagnostics.push({
      level: "error",
      code: "missing_runtime_config",
      message: MISSING_RUNTIME_CONFIG_MESSAGE,
    });
  }
  // `selfManagedAgents` is part of the Enterprise Intelligence tier. The check
  // is advisory and client-side only. `agents__unsafe_dev_only` is the free
  // local-dev escape hatch and is not checked.
  const hasSelfManagedAgents =
    Object.keys(input.selfManagedAgents ?? {}).length > 0;
  if (hasSelfManagedAgents && !publicKey) {
    diagnostics.push({
      level: "warn",
      code: "self_managed_agents_without_license",
      message: SELF_MANAGED_AGENTS_WITHOUT_LICENSE_MESSAGE,
    });
  }

  return {
    publicKey,
    runtimeUrl:
      input.runtimeUrl ?? (publicKey ? ɵCOPILOT_CLOUD_RUNTIME_URL : undefined),
    runtimeTransport: toRuntimeTransport(
      input.runtimeTransport,
      input.useSingleEndpoint,
    ),
    agents,
    properties,
    headerDefaults,
    diagnostics,
  };
}

/** @internal The result of {@link ɵresolveProviderConfig}. */
export type ɵResolvedProviderConfig = ReturnType<typeof ɵresolveProviderConfig>;

/** @internal Options for {@link ɵreportProviderConfigDiagnostics}. */
export interface ɵReportProviderConfigDiagnosticsOptions {
  /** When true, an `"error"` diagnostic throws instead of warning. */
  isProduction: boolean;
  /**
   * Messages already logged by this provider. Each message is logged once.
   * Keep one set per provider instance.
   */
  logged: Set<string>;
}

/**
 * @internal Report provider config diagnostics: throw the first `"error"` in
 * production, and otherwise `console.warn` each message once per `logged` set.
 *
 * @throws Error with the diagnostic message for an `"error"` in production.
 *
 * @example
 * const logged = new Set<string>();
 * ɵreportProviderConfigDiagnostics(resolved.diagnostics, {
 *   isProduction: process.env.NODE_ENV === "production",
 *   logged,
 * });
 */
export function ɵreportProviderConfigDiagnostics(
  diagnostics: readonly ɵProviderConfigDiagnostic[],
  { isProduction, logged }: ɵReportProviderConfigDiagnosticsOptions,
) {
  for (const diagnostic of diagnostics) {
    if (diagnostic.level === "error" && isProduction) {
      throw new Error(diagnostic.message);
    }
    if (logged.has(diagnostic.message)) continue;
    logged.add(diagnostic.message);
    console.warn(diagnostic.message);
  }
}

/** @internal Messages for provider array props that must keep their identity. */
export const ɵSTABLE_ARRAY_WARNINGS = Object.freeze({
  renderToolCalls:
    "renderToolCalls must be a stable array. If you want to dynamically add or remove tools, use `useFrontendTool` instead.",
  frontendTools:
    "frontendTools must be a stable array. If you want to dynamically add or remove tools, use `useFrontendTool` instead.",
  humanInTheLoop:
    "humanInTheLoop must be a stable array. If you want to dynamically add or remove human-in-the-loop tools, use `useHumanInTheLoop` instead.",
  renderCustomMessages: "renderCustomMessages must be a stable array.",
  renderActivityMessages: "renderActivityMessages must be a stable array.",
  sandboxFunctions: "openGenerativeUI.sandboxFunctions must be a stable array.",
});

/** @internal The parts of a tool call renderer that make up its shape. */
export interface ɵToolRendererShape {
  name?: string;
  agentId?: string;
}

function toolRendererKeys(renderers: readonly ɵToolRendererShape[]) {
  return new Set(
    renderers.map(
      (renderer) => `${renderer.agentId ?? ""}:${renderer.name ?? ""}`,
    ),
  );
}

/**
 * @internal Whether two `renderToolCalls` lists differ in shape: the set of
 * `agentId:name` pairs. A new array with the same pairs (for example new
 * render closures) is not a shape change, so it does not warn.
 *
 * @example
 * ɵtoolRendererShapeChanged([{ name: "a" }], [{ name: "a" }]); // false
 * ɵtoolRendererShapeChanged([{ name: "a" }], [{ name: "b" }]); // true
 */
export function ɵtoolRendererShapeChanged(
  previous: readonly ɵToolRendererShape[],
  next: readonly ɵToolRendererShape[],
) {
  const previousKeys = toolRendererKeys(previous);
  const nextKeys = toolRendererKeys(next);
  if (previousKeys.size !== nextKeys.size) return true;
  for (const key of previousKeys) {
    if (!nextKeys.has(key)) return true;
  }
  return false;
}
/** @internal A provider array prop that must keep its identity. */
export type ɵStableArrayProp = keyof typeof ɵSTABLE_ARRAY_WARNINGS;

// Every field of the shape is optional, so any object entry has the shape.
function isToolRendererShape(value: unknown): value is ɵToolRendererShape {
  return typeof value === "object" && value !== null;
}

/**
 * @internal The warning for a provider array prop that changed after mount,
 * or `undefined` when the change is fine.
 *
 * `renderToolCalls` warns only when its shape changes (see
 * {@link ɵtoolRendererShapeChanged}), so new render closures for the same
 * tools are fine. Every other prop warns on a new array.
 *
 * @param prop - Which prop changed.
 * @param initial - The value at mount. `undefined` counts as an empty list.
 * @param next - The new value.
 *
 * @example
 * const warning = ɵstableArrayPropWarning("frontendTools", initial, next);
 * if (warning) console.error(warning);
 */
export function ɵstableArrayPropWarning(
  prop: ɵStableArrayProp,
  initial: readonly unknown[] | undefined,
  next: readonly unknown[] | undefined,
): string | undefined {
  if (next === initial) return undefined;
  if (
    prop === "renderToolCalls" &&
    !ɵtoolRendererShapeChanged(
      (initial ?? []).filter(isToolRendererShape),
      (next ?? []).filter(isToolRendererShape),
    )
  ) {
    return undefined;
  }
  return ɵSTABLE_ARRAY_WARNINGS[prop];
}

/** @internal A tool-call renderer the provider builds from a tool. */
export interface ɵProviderToolRenderer<TRender> {
  name: string;
  args: unknown;
  render: TRender;
  agentId?: string;
}

// oxlint-disable-next-line typescript/no-explicit-any -- tools of any argument shape; a handler's `args` type is contravariant
type AnyFrontendTool = FrontendTool<any>;

/** @internal A provider `frontendTools` entry, with its framework render. */
export type ɵProviderFrontendTool<TRender> = AnyFrontendTool & {
  render?: TRender;
};

/** @internal A provider `humanInTheLoop` entry, with its framework render. */
export type ɵProviderHumanInTheLoop<THitlRender> = Omit<
  AnyFrontendTool,
  "handler" | "type"
> & {
  render?: THitlRender;
};

/** @internal The input of {@link ɵassembleProviderRegistry}. */
export interface ɵProviderRegistryInput<TRenderer, TRender, THitlRender> {
  /** The provider's `renderToolCalls`. They come first, unchanged. */
  renderToolCalls?: readonly TRenderer[];
  /** The provider's `frontendTools`. */
  frontendTools?: readonly ɵProviderFrontendTool<TRender>[];
  /** Tools a built-in feature adds, such as Open Generative UI. */
  builtInFrontendTools?: readonly ɵProviderFrontendTool<TRender>[];
  /** The provider's `humanInTheLoop`. */
  humanInTheLoop?: readonly ɵProviderHumanInTheLoop<THitlRender>[];
  /**
   * The registry that parks human-in-the-loop calls. Pass a getter when the
   * core does not exist yet.
   */
  humanInTheLoopRegistry:
    | ɵHumanInTheLoopRegistry
    | (() => ɵHumanInTheLoopRegistry);
  /**
   * Wrap a human-in-the-loop render into a tool-call render. The wrapper
   * passes `ɵhitlRenderProps(props, tool, registry())` to `render`.
   */
  wrapHumanInTheLoopRender: (
    render: THitlRender,
    tool: ɵProviderHumanInTheLoop<THitlRender>,
    registry: () => ɵHumanInTheLoopRegistry,
  ) => TRender;
}

/**
 * @internal Build the tool list and the tool-call renderer list of a
 * provider from its props.
 *
 * - Tools: `frontendTools`, then `builtInFrontendTools`, then one tool per
 *   `humanInTheLoop` entry (see `ɵbuildHumanInTheLoopTool`).
 * - Renderers: `renderToolCalls`, then one renderer per frontend tool with a
 *   `render`, then one per human-in-the-loop entry with a `render`. A tool
 *   renderer keeps the tool's `agentId`. A frontend tool without
 *   `parameters` gets a renderer only when it is the `"*"` wildcard, which
 *   then accepts any arguments.
 *
 * @example
 * const { tools, renderToolCalls } = ɵassembleProviderRegistry({
 *   renderToolCalls: props.renderToolCalls,
 *   frontendTools: props.frontendTools,
 *   humanInTheLoop: props.humanInTheLoop,
 *   humanInTheLoopRegistry: () => core.ɵhumanInTheLoop,
 *   wrapHumanInTheLoopRender: (Render, tool, registry) => (props) =>
 *     <Render {...ɵhitlRenderProps(props, tool, registry())} />,
 * });
 */
export function ɵassembleProviderRegistry<TRenderer, TRender, THitlRender>(
  input: ɵProviderRegistryInput<TRenderer, TRender, THitlRender>,
): {
  tools: FrontendTool[];
  renderToolCalls: Array<TRenderer | ɵProviderToolRenderer<TRender>>;
} {
  const humanInTheLoop = ɵassembleHumanInTheLoop(input);
  return {
    tools: ɵassembleProviderTools({ ...input, humanInTheLoop }),
    renderToolCalls: ɵassembleProviderToolRenderers({
      ...input,
      humanInTheLoop,
    }),
  };
}

/** @internal The tools and renderers that a provider's `humanInTheLoop` gives. */
export interface ɵAssembledHumanInTheLoop<TRender> {
  tools: FrontendTool[];
  renderToolCalls: ɵProviderToolRenderer<TRender>[];
}

/**
 * @internal The human-in-the-loop part of {@link ɵassembleProviderRegistry}:
 * one tool per `humanInTheLoop` entry, and one renderer per entry with a
 * `render`.
 *
 * Each call wraps every render again, and a new wrapper is a new component
 * type to React and Vue, so the card remounts. Adapters memoize this result
 * on `humanInTheLoop` alone, and pass it to {@link ɵassembleProviderTools}
 * and {@link ɵassembleProviderToolRenderers}.
 */
export function ɵassembleHumanInTheLoop<TRender, THitlRender>(
  input: Pick<
    ɵProviderRegistryInput<unknown, TRender, THitlRender>,
    "humanInTheLoop" | "humanInTheLoopRegistry" | "wrapHumanInTheLoopRender"
  >,
): ɵAssembledHumanInTheLoop<TRender> {
  const registryInput = input.humanInTheLoopRegistry;
  const registry =
    typeof registryInput === "function" ? registryInput : () => registryInput;
  const tools: FrontendTool[] = [];
  const renderToolCalls: ɵProviderToolRenderer<TRender>[] = [];
  for (const entry of input.humanInTheLoop ?? []) {
    const { render, ...config } = entry;
    tools.push(ɵbuildHumanInTheLoopTool(config, registry));
    if (!render) continue;
    renderToolCalls.push({
      name: entry.name,
      args: entry.parameters,
      render: input.wrapHumanInTheLoopRender(render, entry, registry),
      ...(entry.agentId && { agentId: entry.agentId }),
    });
  }
  return { tools, renderToolCalls };
}

/**
 * @internal The tool list of {@link ɵassembleProviderRegistry}:
 * `frontendTools`, then `builtInFrontendTools`, then the human-in-the-loop
 * tools. It does not read `renderToolCalls`.
 */
export function ɵassembleProviderTools(input: {
  frontendTools?: readonly AnyFrontendTool[];
  builtInFrontendTools?: readonly AnyFrontendTool[];
  humanInTheLoop: Pick<ɵAssembledHumanInTheLoop<unknown>, "tools">;
}): FrontendTool[] {
  return [
    ...(input.frontendTools ?? []),
    ...(input.builtInFrontendTools ?? []),
    ...input.humanInTheLoop.tools,
  ];
}

/**
 * @internal The renderer list of {@link ɵassembleProviderRegistry}:
 * `renderToolCalls`, then one renderer per frontend tool with a `render`,
 * then the human-in-the-loop renderers, which keep their identity.
 */
export function ɵassembleProviderToolRenderers<TRenderer, TRender>(input: {
  renderToolCalls?: readonly TRenderer[];
  frontendTools?: readonly ɵProviderFrontendTool<TRender>[];
  builtInFrontendTools?: readonly ɵProviderFrontendTool<TRender>[];
  humanInTheLoop: Pick<ɵAssembledHumanInTheLoop<TRender>, "renderToolCalls">;
}): Array<TRenderer | ɵProviderToolRenderer<TRender>> {
  const renderToolCalls: Array<TRenderer | ɵProviderToolRenderer<TRender>> = [
    ...(input.renderToolCalls ?? []),
  ];
  for (const tool of [
    ...(input.frontendTools ?? []),
    ...(input.builtInFrontendTools ?? []),
  ]) {
    if (!tool.render) continue;
    const args =
      tool.parameters ?? (tool.name === "*" ? ɵanySchema : undefined);
    if (!args) continue;
    renderToolCalls.push({
      name: tool.name,
      args,
      render: tool.render,
      ...(tool.agentId && { agentId: tool.agentId }),
    });
  }
  renderToolCalls.push(...input.humanInTheLoop.renderToolCalls);
  return renderToolCalls;
}

/** @internal The input of {@link ɵresolveGenerativeUIDefault}. */
export interface ɵGenerativeUIDefaultInput {
  /** The runtime reports generative UI as on (`ɵruntimeInfo.generativeUIEnabled`). */
  runtimeEnabled: boolean;
  /**
   * The agents the runtime limits generative UI to
   * (`ɵruntimeInfo.generativeUIAgents`). `undefined` means every agent.
   */
  runtimeAgents?: string[] | undefined;
  /** The provider has a `generativeUI` config with a `ui` of its own. */
  hasUI: boolean;
}

/**
 * @internal The result of {@link ɵresolveGenerativeUIDefault}. When `active`,
 * the provider renders generative UI with the standard UI (`standardUI`),
 * scoped to `agentIds` (`undefined` means every agent).
 */
export type ɵGenerativeUIDefault =
  | { active: false }
  | { active: true; agentIds: string[] | undefined };

/**
 * @internal Whether the provider falls back to the standard UI for generative
 * UI. That is when the provider has no `generativeUI` UI of its own and the
 * runtime turns generative UI on. A UI of the app always wins, with its own
 * `agentIds`.
 *
 * The fallback is scoped to the agents of the runtime: pass `agentIds` on as
 * the `agentIds` of the generative UI config, so only those agents get the
 * envelope.
 *
 * @example
 * const fallback = ɵresolveGenerativeUIDefault({
 *   runtimeEnabled: runtimeInfo.generativeUIEnabled,
 *   runtimeAgents: runtimeInfo.generativeUIAgents,
 *   hasUI: !!generativeUI?.ui,
 * });
 * const config =
 *   generativeUI ??
 *   (fallback.active
 *     ? { ui: standardUI, agentIds: fallback.agentIds }
 *     : undefined);
 */
export function ɵresolveGenerativeUIDefault({
  runtimeEnabled,
  runtimeAgents,
  hasUI,
}: ɵGenerativeUIDefaultInput): ɵGenerativeUIDefault {
  if (hasUI || !runtimeEnabled) return { active: false };
  return { active: true, agentIds: runtimeAgents };
}

/** @internal The input of {@link ɵassembleActivityRenderers}. */
export interface ɵActivityRenderersInput<R> {
  /** The app's activity renderers. They come first, so they win. */
  app?: readonly R[];
  /** The other built-in renderers, in order. */
  builtIns?: readonly (R | undefined | false)[];
}

/**
 * @internal The provider's activity renderer list: the app's renderers, then
 * the built-in renderers. Missing entries are left out.
 *
 * @example
 * ɵassembleActivityRenderers({
 *   app: props.renderActivityMessages,
 * *   builtIns: [mcpAppsRenderer, openGenUIActive && openGenUIRenderer],
 * });
 */
export function ɵassembleActivityRenderers<R>({
  app = [],
  builtIns = [],
}: ɵActivityRenderersInput<R>): R[] {
  const renderers = [...app];
  for (const renderer of builtIns) {
    if (renderer) renderers.push(renderer);
  }
  return renderers;
}

/** @internal The object form of the provider `learning` option. */
export type ɵCopilotKitLearningOptions = LearningConfig & {
  /**
   * Starts a Trajectory after mount. Defaults to `true`; set `false` to call
   * `startTrajectory()` yourself.
   */
  autoStart?: boolean;
  trajectoryId?: string;
  /**
   * Used only by explicit custom sinks. Authenticated capture warns and ignores
   * this option; assign Learning Spaces on the server with
   * `getTrajectoryLearningContainerIds` on `CopilotKitIntelligence`.
   */
  learningContainerIds?: string[];
};

/**
 * @internal The provider options that React, Vue and React Native share with
 * the same names. The framework props extend this type, so the docs live in
 * one place. Angular picks the options whose names match.
 */
export interface ɵCopilotKitProviderBaseOptions {
  /** The endpoint of your CopilotKitRuntime. */
  runtimeUrl?: string;
  /**
   * Headers sent with every request. A record, or a sync or async builder
   * that runs when each request is sent. An inline arrow is fine. The builder
   * should be cheap; cache tokens in it (Clerk's `getToken()` already does).
   */
  headers?: CopilotKitHeadersSource;
  /**
   * Credentials mode for fetch requests (e.g., "include" for HTTP-only cookies in cross-origin requests).
   */
  credentials?: RequestCredentials;
  /**
   * Rewrites the message list sent to runtime agents on every run.
   *
   * CopilotKit sends the whole thread each time. When your agent already
   * stores the conversation, most of that payload is waste, and an agent that
   * merges the inbound list with its own store can show the model every turn
   * twice. Return the messages to send:
   *
   * ```ts
   * messageFilter: (messages) => messages.slice(-1)
   * ```
   *
   * The filter changes the request body only. The transcript the UI renders is
   * untouched. Broken tool-call pairs are repaired before the request is sent,
   * so a filter this blunt cannot strand a tool result mid-HITL.
   *
   * Agents reached through your CopilotKitRuntime honor this. An agent your app
   * passes in directly does not, and neither Intelligence runs nor suggestion
   * runs are ever filtered.
   *
   * Prefer a stable function reference. A new function on every render
   * re-registers the filter, which is harmless but needless.
   */
  messageFilter?: CopilotKitMessageFilter;
  /** Your CopilotKit public license key. */
  publicApiKey?: string;
  /** Your public license key for accessing CopilotKit Intelligence features. */
  publicLicenseKey?: string;
  /**
   * Signed license token for offline verification of CopilotKit Intelligence features.
   * Obtain from https://dashboard.operations.copilotkit.ai.
   */
  licenseToken?: string;
  /** Properties sent as `forwardedProps` with every agent run. */
  properties?: Record<string, unknown>;
  /**
   * `true` uses the single-route runtime transport, `false` the REST
   * transport. Omit it to detect the transport from the runtime.
   */
  useSingleEndpoint?: boolean;
  /** Local agents, keyed by id. For development only; production uses CopilotKitRuntime. */
  agents__unsafe_dev_only?: Record<string, AbstractAgent>;
  /**
   * Agents you host yourself, keyed by id. Part of the Enterprise
   * Intelligence tier: set `publicLicenseKey` for production use.
   */
  selfManagedAgents?: Record<string, AbstractAgent>;
  /**
   * Error handler called when CopilotKit encounters an error.
   * Fires for all error types (runtime connection failures, agent errors, tool errors).
   * Without a handler, errors are logged with `console.error`.
   */
  onError?: CopilotKitCoreErrorHandler;
  /**
   * Default throttle interval (in milliseconds) for agent re-renders
   * triggered by `OnMessagesChanged` notifications. This value is used as
   * a fallback when neither the agent hook nor the chat component
   * specifies an explicit `throttleMs`.
   *
   * @default undefined (no throttling)
   */
  defaultThrottleMs?: number;
  /**
   * Enable debug logging for the client-side event pipeline.
   *
   * Accepts:
   * - `true` / `false` to toggle events + lifecycle logging (verbose off).
   * - `{ events?: boolean; lifecycle?: boolean; verbose?: boolean }` for granular control.
   */
  debug?: DebugConfig;
  /**
   * Host-side options for MCP Apps widgets: the host identity, capabilities
   * and UI context announced to widgets, the two timeouts, the sandbox
   * origin, and whether widgets may report state to the model
   * (`modelContext`). Every field is optional and merged over the shared
   * defaults. Use it to narrow what widgets may obtain, for example to keep
   * them inline:
   *
   * ```ts
   * mcpApps: { hostContext: { availableDisplayModes: ["inline"] } }
   * ```
   */
  mcpApps?: {
    /** Maximum time to wait for a busy agent before a queued request fails. */
    idleTimeoutMs?: number;
    /** Maximum time to wait for the sandbox proxy initialization handshake. */
    initializationTimeoutMs?: number;
    /** Host identity announced during the MCP Apps initialization handshake. */
    hostInfo?: { name: string; version: string };
    /** Additional protocol capabilities announced to embedded MCP Apps. */
    hostCapabilities?: Record<string, unknown>;
    /**
     * Additional non-secret UI context announced to embedded MCP Apps.
     * `availableDisplayModes` narrows the display modes widgets may obtain
     * (`inline` always stays); `theme` overrides the `.dark` detection.
     */
    hostContext?: Record<string, unknown>;
    /**
     * Restore `allow-same-origin` on the MCP App sandbox. Default `false`.
     *
     * **Unsafe.** The widget then runs with your page's origin: it can read
     * your cookies, storage and DOM, and call your APIs as the signed-in user.
     * Only set it for widgets you wrote and trust that need `localStorage`,
     * `IndexedDB` or cookies. By default widgets get an opaque origin.
     */
    allowSameOriginFallback?: boolean;
    /**
     * Let MCP Apps report their state to the model through
     * `ui/update-model-context`. Default `false`.
     *
     * **Security.** The reported state goes with every later run of the
     * conversation, and the built-in agent puts it in the system prompt. The
     * user does not see it. With this on, the widget of any MCP server your
     * agent uses can write there. Only enable it for MCP servers you trust.
     */
    modelContext?: boolean;
  };
  /**
   * Turns on interaction capture (`@copilotkit/learning`). `true` records
   * with the default options; pass an object for options. `false` or
   * omitting the option turns capture off and cancels startup. Without a
   * sink, Core authenticates with the runtime and sends browser events to
   * Intelligence; a custom sink keeps the standalone collector behavior.
   * Updated settings apply to the next Trajectory.
   *
   * Capture starts after mount. Set `trajectoryId` to use your own ID;
   * otherwise the provider generates one. The generated ID stays the same
   * across rerenders, reconnects and option changes; turning capture off,
   * setting `autoStart: false` or supplying a `trajectoryId` ends it, and the
   * next generated Trajectory gets a new ID. Read the active ID from
   * `copilotkit.trajectoryId`.
   *
   * Set `autoStart: false` to start capture yourself with `startTrajectory()`.
   * Capture stops on unmount, including manually started Trajectories.
   */
  learning?: boolean | ɵCopilotKitLearningOptions;

  // The props of the 1.x `<CopilotKit>` that 2.0 removed. The providers throw
  // or warn for each one (ɵcheckRemovedProviderProps).

  /**
   * @deprecated Removed in CopilotKit 2.0, and it throws. Pass `threadId` to
   * `<CopilotChat>`, or to `<CopilotChatConfigurationProvider>` around the
   * chat. See https://docs.copilotkit.ai/migrate/removed-apis-2.0#provider-props
   */
  threadId?: never;
  /**
   * @deprecated Removed in CopilotKit 2.0, and it throws. Rename it to
   * `agentId`. See https://docs.copilotkit.ai/migrate/removed-apis-2.0#provider-props
   */
  agent?: never;
  /**
   * @deprecated Removed in CopilotKit 2.0, and it throws. Restrict the topics
   * in your agent. See https://docs.copilotkit.ai/migrate/removed-apis-2.0#provider-props
   */
  guardrails_c?: never;
  /**
   * @deprecated Removed in CopilotKit 2.0, and it throws. Restrict the topics
   * in your agent. See https://docs.copilotkit.ai/migrate/removed-apis-2.0#provider-props
   */
  cloudRestrictToTopic?: never;
  /**
   * @deprecated Removed in CopilotKit 2.0, and it throws. Show your own
   * sign-in screen before you render the provider.
   * See https://docs.copilotkit.ai/migrate/removed-apis-2.0#provider-props
   */
  authConfig_c?: never;
  /**
   * @deprecated Removed in CopilotKit 2.0: set the model parameters on the
   * agent. See https://docs.copilotkit.ai/migrate/removed-apis-2.0#provider-props
   */
  forwardedParameters?: never;
  /**
   * @deprecated Removed in CopilotKit 2.0: voice input goes through the
   * transcription service of the runtime.
   * See https://docs.copilotkit.ai/migrate/removed-apis-2.0#provider-props
   */
  transcribeAudioUrl?: never;
  /**
   * @deprecated Removed in CopilotKit 2.0: voice input goes through the
   * transcription service of the runtime.
   * See https://docs.copilotkit.ai/migrate/removed-apis-2.0#provider-props
   */
  textToSpeechUrl?: never;
  /**
   * @deprecated Removed in CopilotKit 2.0: set `enableInspector` to turn the
   * Inspector on or off. See https://docs.copilotkit.ai/migrate/removed-apis-2.0#showdevconsole
   */
  showDevConsole?: never;
}

const PROVIDER_PROPS_SECTION = "/migrate/removed-apis-2.0#provider-props";

const COPILOT_CLOUD_GUARDRAILS: RemovedOption = {
  effect: "throw",
  use: "Copilot Cloud guardrails were removed. Restrict the topics in your agent, for example in its prompt.",
  docs: PROVIDER_PROPS_SECTION,
};

const VOICE_URL: RemovedOption = {
  effect: "warn",
  use: "Delete it. Voice input goes through the transcription service of the runtime.",
  docs: PROVIDER_PROPS_SECTION,
};

/**
 * The props of the 1.x `<CopilotKit>` that CopilotKit 2.0 removed. A prop
 * throws when the 1.x code cannot work without it, and warns once in
 * development when 2.0 only ignores it.
 */
const REMOVED_PROVIDER_PROPS: Record<string, RemovedOption> = {
  threadId: {
    effect: "throw",
    use: "Pass threadId to <CopilotChat>, or to <CopilotChatConfigurationProvider> around the chat.",
    docs: PROVIDER_PROPS_SECTION,
  },
  agent: {
    effect: "throw",
    use: "Rename it to agentId.",
    docs: PROVIDER_PROPS_SECTION,
  },
  guardrails_c: COPILOT_CLOUD_GUARDRAILS,
  cloudRestrictToTopic: COPILOT_CLOUD_GUARDRAILS,
  authConfig_c: {
    effect: "throw",
    use: "Show your own sign-in screen before you render the provider.",
    docs: PROVIDER_PROPS_SECTION,
  },
  forwardedParameters: {
    effect: "warn",
    use: "Set the model parameters on the agent, for example modelOptions on a BuiltInAgent.",
    docs: PROVIDER_PROPS_SECTION,
  },
  transcribeAudioUrl: VOICE_URL,
  textToSpeechUrl: VOICE_URL,
  showDevConsole: {
    effect: "warn",
    use: "Delete it. To turn the Inspector on or off, set enableInspector.",
    docs: "/migrate/removed-apis-2.0#showdevconsole",
  },
};

/**
 * @internal Checks the props of a provider for the props of the 1.x
 * `<CopilotKit>` that 2.0 removed. It throws a `CopilotKitRemovedApiError`
 * for a prop that cannot work, and warns once in development for a prop that
 * 2.0 ignores. React and Vue call it with all the props they got.
 *
 * @param props - The props of the provider.
 */
export function ɵcheckRemovedProviderProps(props: object) {
  checkRemovedOptions("prop of CopilotKit", props, REMOVED_PROVIDER_PROPS);
}
