import type {
  MaybePromise,
  NonEmptyRecord,
  RuntimeMode,
} from "@copilotkit/shared";
import {
  RUNTIME_MODE_SSE,
  RUNTIME_MODE_INTELLIGENCE,
} from "@copilotkit/shared";
import { createLicenseChecker } from "@copilotkit/license-verifier";
import type { LicenseChecker } from "@copilotkit/license-verifier";
import { resolveDebugConfig } from "@copilotkit/shared";
import type { ResolvedDebugConfig, DebugConfig } from "@copilotkit/shared";
import { resolveForwardHeadersPolicy } from "../handlers/header-utils";
import { resolveSseKeepAliveIntervalSeconds } from "../handlers/shared/sse-keep-alive";
import {
  resolveThreadAccessMode,
  warnIfThreadListRefused,
  warnIfThreadOwnershipUnenforced,
} from "../handlers/shared/thread-access";
import type {
  ThreadAccessMode,
  ThreadsConfig,
} from "../handlers/shared/thread-access";
export type {
  ThreadAccessMode,
  ThreadsConfig,
} from "../handlers/shared/thread-access";
import type {
  ForwardHeadersConfig,
  ResolvedForwardHeadersPolicy,
} from "../handlers/header-utils";
import type { AbstractAgent } from "@ag-ui/client";
import type { ModelSpecifier } from "../../../agent";
import type { MCPClientConfig } from "@ag-ui/mcp-apps-middleware";
import type { A2UIMiddlewareConfig } from "@ag-ui/a2ui-middleware";
import { RUNTIME_PACKAGE_VERSION } from "./package-info";
import type {
  BeforeRequestMiddleware,
  AfterRequestMiddleware,
} from "./middleware";
import { createLogger } from "../../../v1-deprecated/lib/logger";
import type { CopilotRuntimeLogger } from "../../../v1-deprecated/lib/logger";
import { logRuntimeTelemetryDisclosure } from "../../../v1-deprecated/lib/telemetry-disclosure";
import type { TranscriptionService } from "../transcription-service/transcription-service";
import {
  DebugEventBus,
  isDebugEventFeedEnabled,
  warnIfDebugEventFeedExposed,
} from "./debug-event-bus";
import type { AgentRunner } from "../runner/agent-runner";
import type { IntelligenceAgentRunnerOptions } from "../runner/intelligence";
import { InMemoryAgentRunner } from "../runner/in-memory";
import { IntelligenceAgentRunner } from "../runner/intelligence";
import type { CopilotKitIntelligence } from "../intelligence-platform";
// Type-only: @copilotkit/channels-core is the pure-ESM type source, so a value import would break this
// package's CJS output. The channels are validated + activated (wired to delivery
// transports) by `startChannels` from @copilotkit/channels-intelligence, called
// by the Channel-listener bootstrap — not here.
import type { Channel } from "@copilotkit/channels-core";
import telemetry from "../telemetry/telemetry-client";
import type { TelemetryCapture } from "../telemetry/telemetry-client";

import {
  firstNonBlankLicenseToken,
  firstNonBlankTelemetryId,
} from "../telemetry/telemetry-identity";
import {
  attachRuntimeErrorReporter,
  getRuntimeErrorReporterFromOptions,
} from "./runtime-error-reporter";
import type {
  CopilotRuntimeLearningConfig,
  CopilotRuntimeUser,
} from "./learning";
import { assertStableLearningContainerId } from "./learning";

export type {
  CopilotRuntimeUser,
  CopilotRuntimeLearningConfig,
  CopilotRuntimeLearningContext,
  GetLearningContainerId,
  LearningContainerSelectorInput,
  GetTrajectoryLearningContainerIds,
  TrajectoryLearningContainerSelectorInput,
} from "./learning";

export const VERSION = RUNTIME_PACKAGE_VERSION;

interface BaseCopilotRuntimeMiddlewareOptions {
  /** If set, middleware only applies to these named agents. Applies to all agents if omitted. */
  agents?: string[];
}

/** Per-server tool policy belongs to the external middleware, and the release the runtime depends on does not support it. */
export type McpAppsServerConfig = MCPClientConfig & {
  /** Intelligence-only HTTP/SSE credentials from trusted server config, never iframe input. */
  headers?: Record<string, string>;
  /** Agent to bind this server to. If omitted, the server is available to all agents. */
  agentId?: string;
};

export interface McpAppsConfig {
  /** List of MCP server configurations. */
  servers: McpAppsServerConfig[];
}

export interface OpenGenerativeUIOptions extends BaseCopilotRuntimeMiddlewareOptions {}

export type OpenGenerativeUIConfig = boolean | OpenGenerativeUIOptions;

interface CopilotRuntimeMiddlewares {
  /**
   * Auto-apply A2UIMiddleware to agents at run time.
   * Pass an object to enable and customise behaviour, or omit to disable.
   */
  a2ui?: BaseCopilotRuntimeMiddlewareOptions &
    A2UIMiddlewareConfig & {
      /**
       * Explicit on/off switch. Omit (or set `true`) to enable; set `false`
       * to disable A2UI for this runtime while keeping the rest of the config
       * (e.g. a `schema`/`catalog`) in place. A bare `a2ui: {}` stays enabled
       * for backwards compatibility.
       */
      enabled?: boolean;
    };
  /** Auto-apply MCPAppsMiddleware to agents at run time. */
  mcpApps?: McpAppsConfig;
  /** Auto-apply OpenGenerativeUIMiddleware to agents at run time. */
  openGenerativeUI?: OpenGenerativeUIConfig;
  /**
   * Experimental: CopilotKit generative UI surfaces (`render_ui`).
   *
   * - Omitted: applied to a run when the React provider sends a
   *   tool-transport envelope (`forwardedProps.copilotkit.ui`).
   * - `true`: applied to every run.
   * - `{ agents }`: applied to every run of the named agents.
   * - `false`: never applied.
   *
   * A run with a markdown-transport envelope never gets it: the model writes
   * the UI in a2ui code fences, and the client renders them.
   */
  generativeUI?: boolean | BaseCopilotRuntimeMiddlewareOptions;
}

/**
 * Context passed to agent factory functions for per-request agent resolution.
 */
export interface AgentFactoryContext {
  /** The incoming HTTP request. */
  request: Request;
}

/**
 * A function that dynamically creates agents on a per-request basis.
 * Useful for multi-tenant scenarios or request-scoped agent configuration.
 */
export type AgentsFactory = (
  ctx: AgentFactoryContext,
) => MaybePromise<NonEmptyRecord<Record<string, AbstractAgent>>>;

/**
 * Agents can be provided as:
 * - A static record of agents
 * - A Promise that resolves to a record of agents
 * - A factory function that receives request context and returns agents (or a Promise of agents)
 */
export type AgentsConfig =
  | MaybePromise<NonEmptyRecord<Record<string, AbstractAgent>>>
  | AgentsFactory;

/**
 * Resolve an AgentsConfig value to a concrete record of agents.
 * If the config is a factory function, it is called with the given request context.
 * Otherwise it is awaited directly (static record or Promise).
 */
export async function resolveAgents(
  agents: AgentsConfig,
  request?: Request,
): Promise<Record<string, AbstractAgent>> {
  if (typeof agents === "function") {
    if (!request) {
      throw new Error(
        "Agent factory function requires a request context, but none was provided.",
      );
    }
    return agents({ request });
  }
  return agents;
}

interface BaseCopilotRuntimeOptions extends CopilotRuntimeMiddlewares {
  /**
   * Map of available agents, or a factory function for per-request agent resolution.
   *
   * Static record:
   * ```ts
   * agents: { support: new SupportAgent(), technical: new TechnicalAgent() }
   * ```
   *
   * Factory function (called per-request):
   * ```ts
   * agents: ({ request }) => {
   *   const tenantId = request.headers.get("x-tenant-id");
   *   return { default: createAgentForTenant(tenantId) };
   * }
   * ```
   */
  agents: AgentsConfig;
  /** Optional transcription service for audio processing. */
  transcriptionService?: TranscriptionService;
  /** Optional *before* middleware – callback function or webhook URL. */
  beforeRequestMiddleware?: BeforeRequestMiddleware;
  /** Optional *after* middleware – callback function or webhook URL. */
  afterRequestMiddleware?: AfterRequestMiddleware;
  /** Signed license token for server-side feature verification. Falls back to COPILOTKIT_LICENSE_TOKEN env var. */
  licenseToken?: string;
  /** Standalone telemetry identity. Falls back to CPK_TELEMETRY_ID before legacy license identity. */
  telemetryId?: string;
  /**
   * Properties added to every telemetry event this runtime sends.
   *
   * For what is true of the whole process rather than of one event. A product
   * built on this runtime can name itself here and then be told apart in the
   * events that already go, rather than sending events of its own.
   *
   * No effect when telemetry is off: nothing is sent, so nothing carries this.
   */
  telemetryProperties?: Record<string, unknown>;
  /**
   * A capture scope to emit this runtime's telemetry through, instead of one
   * built from the identity options above.
   *
   * @internal Set by the deprecated v1 entrypoint, which delegates every
   * request to this runtime. Handing its own scope down is what collapses
   * the duplicate: the v1 entrypoint no longer emits the same events itself,
   * and the events this runtime sends still reach Segment and still report
   * the v1 surface. There is no reason for an application to pass this.
   */
  ɵtelemetry?: TelemetryCapture;
  /** Enable debug logging for the event pipeline. */
  debug?: DebugConfig;
  /**
   * Enable `/cpk-debug-events` regardless of `NODE_ENV` and `debug`. This is the
   * only way to open the feed when `NODE_ENV` is neither `development` nor
   * `test`, unset included. The feed streams every thread's events, including full message
   * content, to any caller that reaches the route, so restrict the route first.
   * Intelligence runtimes still require web `identifyUser` to serve this route;
   * the callback does not filter the feed by user.
   *
   * @default false
   */
  exposeDebugEvents?: boolean;
  /**
   * Policy controlling which inbound HTTP headers are forwarded onto the
   * outgoing agent call. By default a built-in denylist strips known
   * infrastructure/proxy/platform headers (`x-forwarded-*`, `x-real-ip`,
   * `x-vercel-*`, `x-copilotcloud-*`, etc.) while `authorization` and custom
   * `x-*` application headers continue to forward (#5712). Set
   * `{ useDefaultDenylist: false }` to restore the previous wide-open behavior.
   */
  forwardHeaders?: ForwardHeadersConfig;
  /**
   * Seconds of silence on an SSE response before the runtime writes a
   * `: keep-alive` comment, so proxies and browsers with idle timeouts keep
   * the connection open through long reasoning or tool phases. Comments are
   * transport frames and never become AG-UI events. `0` disables it.
   * @default 15
   */
  sseKeepAliveIntervalSeconds?: number;
  /**
   * Opt-in flag exposing the client-facing memory proxy routes
   * (`/memories`, `/memories/recall`, `/memories/subscribe`, `/memories/:id`).
   *
   * Defaults to `false` — a **secure default**. When off, every `/memories/*`
   * request 404s as if the route did not exist, so an un-opted-in deployment
   * reveals nothing about memory even when Intelligence is configured. This does
   * NOT affect the agent's own server-side memory tooling (`recall_memory` runs
   * via the Intelligence MCP path, separate from this client REST proxy).
   *
   * Flip to `true` to power a client memory inspector (e.g. the dev console's
   * Memory tab). Existing Intelligence deployments relying on the previously
   * always-on Learning tab must set this to restore it.
   *
   * @deprecated Configure `memory.access` on an Intelligence Runtime. That one
   * policy enables and limits both agent and browser Memory.
   */
  exposeMemoryRoutes?: boolean;
  /**
   * How local Threads are shared among callers that `identifyUser` does not
   * identify, when no Intelligence is configured. Has no effect on an
   * Intelligence runtime, where the platform scopes Threads per user.
   *
   * With `identifyUser`, every Thread operation (list, read, connect, run,
   * stop, clear) reaches only the caller's own Threads, whatever this says.
   * Without it, by default (`access: "owner"`), a Thread id works as a
   * capability: whoever holds it may read, connect to, continue and stop that
   * Thread, but listing and clearing Threads are refused with HTTP 403.
   * `access: "open"` also lets every caller list and clear the Threads created
   * without identity, as in earlier releases. That is insecure for any
   * deployment that more than one person can reach. A Thread created by an
   * identified user is never reachable without that identity.
   */
  threads?: ThreadsConfig;
}

export type IdentifyUserCallback = (
  request: Request,
) => MaybePromise<CopilotRuntimeUser>;

export type MemoryAccess = "none" | "read" | "read-write";

export interface MemoryGrant {
  readonly user: MemoryAccess;
  readonly project: MemoryAccess;
}

export type MemoryConsumer = "agent" | "client";

export interface CopilotRuntimeMemoryConfig {
  /** Resolves immutable Memory access for one authenticated web request. */
  access(input: {
    readonly request: Request;
    readonly user: CopilotRuntimeUser;
    readonly consumer: MemoryConsumer;
  }): MaybePromise<MemoryGrant | null>;
}

export interface CopilotSseRuntimeOptions extends BaseCopilotRuntimeOptions {
  /** The runner to use for running agents in SSE mode. */
  runner?: AgentRunner;
  /**
   * Resolves the authenticated user for a request. When set, each Thread
   * belongs to the user whose request created it, and only that user can list,
   * read, replay, clear, continue or stop it. The runner must enforce owners
   * (InMemoryAgentRunner and SqliteAgentRunner do); with a runner that does
   * not, those requests are refused. See `threads`.
   *
   * Threads that SqliteAgentRunner stored before it recorded owners belong to
   * nobody: as before the upgrade, whoever holds such a Thread's id can reach
   * it, and continuing it does not claim it. The runner logs how many it holds
   * when it opens the database. Every new Thread is owned. InMemoryAgentRunner
   * keeps no Threads across a restart, so it holds no such Threads.
   */
  identifyUser?: IdentifyUserCallback;
  intelligence?: undefined;
  generateThreadNames?: undefined;
  /** Intelligence Channels require the Intelligence runtime; not available in SSE mode. */
  channels?: undefined;
}

/** Model configuration for {@link CopilotIntelligenceRuntimeOptions.generateThreadNames}. */
export interface ThreadNameGenerationConfig {
  /**
   * The model that writes thread titles: a `"provider/model"` string such as
   * `"openai/gpt-5-mini"`, or an AI SDK `LanguageModel`. A small, fast model
   * is enough.
   */
  model: ModelSpecifier;
  /**
   * API key for a `"provider/model"` string. If it is not set, the provider's
   * environment variable is used (for example `OPENAI_API_KEY`).
   */
  apiKey?: string;
}

interface CopilotIntelligenceRuntimeBaseOptions extends BaseCopilotRuntimeOptions {
  /** Configures Intelligence mode for durable threads and realtime events. */
  intelligence: CopilotKitIntelligence;
  /**
   * Chooses one stable Learning Container ID for each web or Channel run.
   * @deprecated Configure `getLearningContainerId` on `CopilotKitIntelligence`.
   */
  ɵlearning?: CopilotRuntimeLearningConfig;
  /**
   * Names each new thread when its first run creates it.
   *
   * - `true` (default): the name is the first user message, cut to 8 words.
   *   No model runs, and the app's agent does not run.
   * - `{ model }`: the runtime calls that model once, with no tools, for a
   *   2 to 5 word title. If the call fails, the first user message is used.
   * - `false`: threads are not named.
   *
   * The runtime never runs the app's agent to name a thread, because the
   * agent's own server-side tools could run and change app data.
   */
  generateThreadNames?: boolean | ThreadNameGenerationConfig;
  /** Max delay (ms) for WebSocket reconnect backoff. @default 10_000 */
  maxReconnectMs?: number;
  /** Max delay (ms) for channel rejoin backoff. @default 30_000 */
  maxRejoinMs?: number;
  /**
   * Interval (ms) between Phoenix heartbeats on the runner WebSocket. Keep it
   * below the idle timeout of any proxy between the runtime and Intelligence.
   * @default 15_000
   */
  heartbeatIntervalMs?: number;
  /** Called each time Intelligence acknowledges a batch of runner events. */
  onEventDeliveryStats?: IntelligenceAgentRunnerOptions["onEventDeliveryStats"];
  /**
   * Most runner events one run may hold while they wait for Intelligence to
   * acknowledge them; past it the run fails. @default 50_000
   */
  maxPendingEvents?: IntelligenceAgentRunnerOptions["maxPendingEvents"];
  /**
   * How many of a thread's newest runs a client replays when it opens the
   * thread with no cursor (a page loaded again, or a client that dropped its
   * cached agent). Set it when your app draws older messages itself, from a
   * paged read of the thread, so opening a long thread costs what the screen
   * shows rather than the whole history. A client that resumes from a cursor
   * still gets everything after it.
   *
   * Leave it unset to replay every run, which a chat that builds its history
   * from the replay alone needs. Must be a positive integer.
   * @default undefined (every run)
   */
  connectReplayRunLimit?: number;
  /** Lock TTL in seconds. Clamped to a maximum of 3600 (1 hour). @default 20 */
  lockTtlSeconds?: number;
  /** Custom Redis key prefix for the thread lock. */
  lockKeyPrefix?: string;
  /** Interval in seconds at which the runtime renews the thread lock. Clamped to a maximum of 3000 (50 minutes). @default 15 */
  lockHeartbeatIntervalSeconds?: number;
  /**
   * Intelligence Channels declared by this runtime. Each is a
   * `createChannel({ name })` instance. Only available on the Intelligence runtime
   * path. Names are validated (required, lowercase kebab-case, unique) and wired
   * to delivery/egress transports when activated via `startChannels` from
   * `@copilotkit/channels-intelligence` — not at construction.
   */
}

type NonEmptyChannels = readonly [Channel, ...Channel[]];

/** Intelligence runtime options with web identity, Channels, or both. */
export type CopilotIntelligenceRuntimeOptions =
  CopilotIntelligenceRuntimeBaseOptions &
    (
      | {
          /** Resolves the authenticated user for web requests. */
          identifyUser: IdentifyUserCallback;
          /** Enables agent and browser Memory under one request policy. */
          memory?: CopilotRuntimeMemoryConfig;
          channels?: readonly Channel[];
        }
      | {
          /** Channels-only runtimes expose no functional web surface. */
          identifyUser?: undefined;
          memory?: undefined;
          channels: NonEmptyChannels;
        }
    );

export type CopilotRuntimeOptions =
  | CopilotSseRuntimeOptions
  | CopilotIntelligenceRuntimeOptions;

export interface CopilotRuntimeLike {
  /**
   * True when every web route but `info` must 404: a Channels-only runtime
   * (no `identifyUser`) whose Intelligence client is disabled by a malformed
   * key. Turning Intelligence off must not open those routes to anonymous
   * callers.
   */
  readonly ɵwebRoutesHidden?: boolean;
  agents: CopilotRuntimeOptions["agents"];
  transcriptionService: CopilotRuntimeOptions["transcriptionService"];
  beforeRequestMiddleware: CopilotRuntimeOptions["beforeRequestMiddleware"];
  afterRequestMiddleware: CopilotRuntimeOptions["afterRequestMiddleware"];
  runner: AgentRunner;
  a2ui: CopilotRuntimeOptions["a2ui"];
  mcpApps: CopilotRuntimeOptions["mcpApps"];
  openGenerativeUI: CopilotRuntimeOptions["openGenerativeUI"];
  generativeUI?: CopilotRuntimeOptions["generativeUI"];
  intelligence?: CopilotKitIntelligence;
  identifyUser?: IdentifyUserCallback;
  mode: RuntimeMode;
  licenseChecker?: LicenseChecker;
  debugEventBus?: DebugEventBus;
  debug: ResolvedDebugConfig;
  debugLogger?: CopilotRuntimeLogger;
  /**
   * Runtime-bound telemetry capture. Optional so external implementations of
   * this published interface remain source-compatible.
   */
  telemetry?: TelemetryCapture;
  /**
   * Resolved inbound-header forwarding policy read by the /run and /connect call
   * sites. Optional on the published interface so an external `CopilotRuntimeLike`
   * implementor predating this field stays source-compatible (non-breaking minor
   * release). Concrete runtimes (`BaseCopilotRuntime`) always resolve and set it;
   * the call sites coalesce a missing value to the default resolved policy
   * (`resolveForwardHeadersPolicy(undefined)` — default-on denylist).
   */
  forwardHeadersPolicy?: ResolvedForwardHeadersPolicy;
  /**
   * Resolved SSE keep-alive interval in seconds; `0` disables it. Optional on
   * the published interface for the same source-compatibility reason as
   * `forwardHeadersPolicy`; the SSE call sites fall back to the default.
   */
  sseKeepAliveIntervalSeconds?: number;
  /**
   * Resolved opt-in flag for the client-facing memory proxy routes. Optional on
   * the published interface so an external `CopilotRuntimeLike` implementor
   * predating this field stays source-compatible; the dispatcher coalesces a
   * missing value to `false` (secure default — routes hidden). Concrete runtimes
   * (`BaseCopilotRuntime`) always resolve and set it.
   */
  exposeMemoryRoutes?: boolean;
  /** Environment opt-in for `/cpk-debug-events`; see {@link isDebugEventFeedEnabled}. */
  exposeDebugEvents?: boolean;
  /**
   * Resolved local Thread access mode. Optional on the published interface so
   * an external implementor stays source-compatible; a missing value means
   * the default (`DEFAULT_THREAD_ACCESS`).
   */
  threadAccess?: ThreadAccessMode;
  memory?: CopilotRuntimeMemoryConfig;
  learning?: CopilotRuntimeLearningConfig;
}

export interface CopilotSseRuntimeLike extends CopilotRuntimeLike {
  intelligence?: undefined;
  mode: typeof RUNTIME_MODE_SSE;
}

export interface CopilotIntelligenceRuntimeLike extends CopilotRuntimeLike {
  intelligence: CopilotKitIntelligence;
  identifyUser?: IdentifyUserCallback;
  generateThreadNames: boolean | ThreadNameGenerationConfig;
  lockTtlSeconds: number;
  lockKeyPrefix?: string;
  lockHeartbeatIntervalSeconds: number;
  /**
   * See {@link CopilotIntelligenceRuntimeOptions.connectReplayRunLimit}.
   * Optional so an external implementor predating it stays source-compatible;
   * missing means every run.
   */
  connectReplayRunLimit?: number;
  channels: Channel[];
  learning?: CopilotRuntimeLearningConfig;
  mode: typeof RUNTIME_MODE_INTELLIGENCE;
}

abstract class BaseCopilotRuntime implements CopilotRuntimeLike {
  public agents: CopilotRuntimeOptions["agents"];
  public transcriptionService: CopilotRuntimeOptions["transcriptionService"];
  public beforeRequestMiddleware: CopilotRuntimeOptions["beforeRequestMiddleware"];
  public afterRequestMiddleware: CopilotRuntimeOptions["afterRequestMiddleware"];
  public runner: AgentRunner;
  public a2ui: CopilotRuntimeOptions["a2ui"];
  public mcpApps: CopilotRuntimeOptions["mcpApps"];
  public openGenerativeUI: CopilotRuntimeOptions["openGenerativeUI"];
  public generativeUI: CopilotRuntimeOptions["generativeUI"];
  public licenseChecker?: LicenseChecker;
  public readonly debugEventBus?: DebugEventBus;
  public debug: ResolvedDebugConfig;
  public debugLogger?: CopilotRuntimeLogger;
  public readonly telemetry: TelemetryCapture;
  public readonly forwardHeadersPolicy: ResolvedForwardHeadersPolicy;
  public readonly sseKeepAliveIntervalSeconds: number;
  public readonly exposeMemoryRoutes: boolean;
  public readonly exposeDebugEvents: boolean;
  public readonly threadAccess: ThreadAccessMode;
  public readonly memory?: CopilotRuntimeMemoryConfig;

  /**
   * License token resolved once with the env fallback, so telemetry
   * attribution (below) and subclass feature gating
   * (CopilotIntelligenceRuntime's licenseChecker) read the exact same value
   * instead of each re-applying `?? COPILOTKIT_LICENSE_TOKEN`.
   */
  protected readonly resolvedLicenseToken?: string;

  abstract readonly intelligence?: CopilotKitIntelligence;
  abstract readonly mode: RuntimeMode;

  constructor(options: BaseCopilotRuntimeOptions, runner: AgentRunner) {
    logRuntimeTelemetryDisclosure();

    const {
      agents,
      transcriptionService,
      beforeRequestMiddleware,
      afterRequestMiddleware,
      a2ui,
      mcpApps,
      openGenerativeUI,
      generativeUI,
    } = options;

    this.agents = agents;
    this.transcriptionService = transcriptionService;
    this.beforeRequestMiddleware = beforeRequestMiddleware;
    this.afterRequestMiddleware = afterRequestMiddleware;
    this.a2ui = a2ui || undefined;
    this.mcpApps = mcpApps;
    this.openGenerativeUI = openGenerativeUI;
    this.generativeUI = generativeUI;
    this.runner = runner;

    // Resolve the license token once (matching the license-verifier's env
    // fallback) so telemetry attribution and subclass feature gating share
    // one value.
    this.resolvedLicenseToken = firstNonBlankLicenseToken(
      options.licenseToken,
      process.env.COPILOTKIT_LICENSE_TOKEN,
    );

    // Snapshot identity and sampling authority for this runtime. Capture
    // scopes share process-level telemetry settings but cannot be rewritten by
    // another runtime's construction.
    const resolvedTelemetryId = firstNonBlankTelemetryId(
      options.telemetryId,
      process.env.CPK_TELEMETRY_ID,
    );
    this.telemetry =
      options.ɵtelemetry ??
      telemetry.createScope(
        resolvedTelemetryId !== undefined
          ? { telemetryId: resolvedTelemetryId }
          : this.resolvedLicenseToken !== undefined
            ? { licenseToken: this.resolvedLicenseToken }
            : {},
      );

    // Set here rather than per event, beside the license token and for the same
    // reason: it describes the caller, not the call, and every event should
    // carry it whichever handler fired.
    if (options.telemetryProperties) {
      telemetry.setGlobalProperties(options.telemetryProperties);
    }

    this.debug = resolveDebugConfig(options.debug);
    if (this.debug.enabled) {
      this.debugLogger = createLogger({
        level: "debug",
        component: "copilotkit-debug",
      });
    }
    // The debug feed carries every thread's events to any subscriber, so the
    // bus only exists where the feed is allowed to be served. Resolving
    // `debug` first keeps the bus and the route gate reading one value.
    this.exposeDebugEvents = options.exposeDebugEvents === true;
    if (isDebugEventFeedEnabled(this.debug, this.exposeDebugEvents)) {
      this.debugEventBus = new DebugEventBus();
      warnIfDebugEventFeedExposed();
    }
    // Resolve the inbound-header forwarding policy once (mirroring the
    // `debug` → `ResolvedDebugConfig` resolve-once above) so both the /run and
    // /connect call sites read the exact same resolved policy off the runtime
    // and can never diverge.
    this.forwardHeadersPolicy = resolveForwardHeadersPolicy(
      options.forwardHeaders,
    );
    this.sseKeepAliveIntervalSeconds = resolveSseKeepAliveIntervalSeconds(
      options.sseKeepAliveIntervalSeconds,
    );
    // Secure default: the client-facing memory proxy routes stay hidden (404)
    // unless a deployment explicitly opts in.
    this.memory = (options as { memory?: CopilotRuntimeMemoryConfig }).memory;
    this.exposeMemoryRoutes =
      this.memory !== undefined || (options.exposeMemoryRoutes ?? false);
    this.threadAccess = resolveThreadAccessMode(options.threads);
  }
}

export class CopilotSseRuntime
  extends BaseCopilotRuntime
  implements CopilotSseRuntimeLike
{
  readonly intelligence = undefined;
  readonly mode = RUNTIME_MODE_SSE;
  readonly identifyUser?: IdentifyUserCallback;

  constructor(options: CopilotSseRuntimeOptions) {
    // Runtime guard mirroring the discriminated-union type: the SSE runtime has
    // no Intelligence delivery path, so `channels` cannot be honored here. The
    // type forbids it, but a JS / `as any` caller passing `{ agents, channels }`
    // would otherwise land here and have `channels` silently dropped — fail
    // loud instead.
    const channels = (options as { channels?: unknown[] }).channels;
    if (Array.isArray(channels) && channels.length > 0) {
      throw new Error(
        "`channels` requires the Intelligence runtime (pass `intelligence`); " +
          "Intelligence Channels are not available in SSE mode.",
      );
    }
    if ((options as { ɵlearning?: unknown }).ɵlearning !== undefined) {
      throw new Error(
        "`ɵlearning` requires the Intelligence runtime (pass `intelligence`); " +
          "Learning Containers are not available in SSE mode.",
      );
    }
    if (
      options.identifyUser !== undefined &&
      typeof options.identifyUser !== "function"
    ) {
      throw new Error("`identifyUser` must be a callback");
    }
    super(options, options.runner ?? new InMemoryAgentRunner());
    this.identifyUser = options.identifyUser;
    warnIfThreadOwnershipUnenforced(this);
    warnIfThreadListRefused(this);
  }
}

export class CopilotIntelligenceRuntime
  extends BaseCopilotRuntime
  implements CopilotIntelligenceRuntimeLike
{
  readonly intelligence: CopilotKitIntelligence;
  readonly identifyUser?: IdentifyUserCallback;
  readonly generateThreadNames: boolean | ThreadNameGenerationConfig;
  readonly lockTtlSeconds: number;
  readonly lockKeyPrefix?: string;
  readonly lockHeartbeatIntervalSeconds: number;
  readonly connectReplayRunLimit?: number;
  readonly channels: Channel[];
  readonly learning?: CopilotRuntimeLearningConfig;
  readonly mode = RUNTIME_MODE_INTELLIGENCE;

  /** Maximum allowed lock TTL in seconds (1 hour). */
  static readonly MAX_LOCK_TTL_SECONDS = 3_600;
  /** Maximum allowed heartbeat interval in seconds (50 minutes). */
  static readonly MAX_HEARTBEAT_INTERVAL_SECONDS = 3_000;

  constructor(options: CopilotIntelligenceRuntimeOptions) {
    const rawOptions = options as CopilotIntelligenceRuntimeBaseOptions & {
      identifyUser?: unknown;
      channels?: unknown;
      memory?: unknown;
      runner?: unknown;
      ɵlearning?: unknown;
    };
    // Runtime guard mirroring the `channels` guard in `CopilotSseRuntime`: this
    // constructor hardcodes `IntelligenceAgentRunner` into its `super()` call,
    // so a caller-supplied `runner` can never be honored. The type forbids it
    // (`runner` is declared only on `CopilotSseRuntimeOptions`), but that is an
    // excess-property check — a JS / `as any` / non-literal caller passing
    // `{ intelligence, runner }` would otherwise land here and have `runner`
    // silently dropped in favor of the auto-wired one. Fail loud instead.
    if (rawOptions.runner !== undefined) {
      throw new Error(
        "Intelligence Runtime auto-wires its own `runner`; passing `runner` " +
          "alongside `intelligence` is not supported. Durability is managed by " +
          "the Intelligence service, so `InMemoryAgentRunner` / a SQLite runner " +
          "is unnecessary here — drop `runner`, or drop `intelligence` to run " +
          "in SSE mode with a runner you control.",
      );
    }
    if (
      rawOptions.identifyUser !== undefined &&
      typeof rawOptions.identifyUser !== "function"
    ) {
      throw new Error("Intelligence Runtime `identifyUser` must be a callback");
    }
    if (
      options.connectReplayRunLimit !== undefined &&
      !(
        Number.isInteger(options.connectReplayRunLimit) &&
        options.connectReplayRunLimit > 0
      )
    ) {
      throw new Error(
        "Intelligence Runtime `connectReplayRunLimit` must be a positive integer",
      );
    }
    if (rawOptions.threads !== undefined) {
      console.warn(
        "[CopilotKit] `threads` has no effect on an Intelligence runtime: the " +
          "platform scopes threads per user. Remove the option.",
      );
    }
    if (
      rawOptions.channels !== undefined &&
      !Array.isArray(rawOptions.channels)
    ) {
      throw new Error("Intelligence Runtime `channels` must be an array");
    }
    const hasWebIdentity = typeof rawOptions.identifyUser === "function";
    const hasChannels =
      Array.isArray(rawOptions.channels) && rawOptions.channels.length > 0;
    if (!hasWebIdentity && !hasChannels) {
      throw new Error(
        "Intelligence Runtime requires web `identifyUser`, at least one Channel, or both surfaces",
      );
    }
    if (
      rawOptions.memory !== undefined &&
      (typeof rawOptions.memory !== "object" ||
        rawOptions.memory === null ||
        typeof (rawOptions.memory as { access?: unknown }).access !==
          "function")
    ) {
      throw new Error(
        "Intelligence Runtime `memory.access` must be a callback",
      );
    }
    if (rawOptions.memory !== undefined && !hasWebIdentity) {
      throw new Error(
        "Intelligence Runtime web `memory` requires `identifyUser`",
      );
    }
    if (
      rawOptions.ɵlearning !== undefined &&
      (typeof rawOptions.ɵlearning !== "object" ||
        rawOptions.ɵlearning === null ||
        !(
          typeof (rawOptions.ɵlearning as { containerId?: unknown })
            .containerId === "string" ||
          typeof (rawOptions.ɵlearning as { containerId?: unknown })
            .containerId === "function"
        ))
    ) {
      throw new Error(
        "Intelligence Runtime `ɵlearning.containerId` must be a stable ID or callback",
      );
    }
    if (
      rawOptions.ɵlearning !== undefined &&
      options.intelligence.ɵgetLearningContainerId?.() !== undefined
    ) {
      throw new Error(
        "Configure Learning Containers with `getLearningContainerId` on `CopilotKitIntelligence`; do not also pass deprecated `ɵlearning` to `CopilotRuntime`",
      );
    }
    if (
      typeof (rawOptions.ɵlearning as { containerId?: unknown } | undefined)
        ?.containerId === "string"
    ) {
      assertStableLearningContainerId(
        (rawOptions.ɵlearning as { containerId: string }).containerId,
      );
    }
    super(
      options,
      new IntelligenceAgentRunner({
        url: options.intelligence.ɵgetRunnerWsUrl(),
        authToken: options.intelligence.ɵgetRunnerAuthToken(),
        maxReconnectMs: options.maxReconnectMs,
        maxRejoinMs: options.maxRejoinMs,
        heartbeatIntervalMs: options.heartbeatIntervalMs,
        onEventDeliveryStats: options.onEventDeliveryStats,
        maxPendingEvents: options.maxPendingEvents,
      }),
    );
    this.intelligence = options.intelligence;
    this.learning = options.ɵlearning;
    this.identifyUser = hasWebIdentity
      ? (rawOptions.identifyUser as IdentifyUserCallback)
      : undefined;
    this.generateThreadNames = options.generateThreadNames ?? true;
    // Telemetry attribution is handled by the base constructor for all modes;
    // here we only need the token for feature gating. Reuse the base-resolved
    // value so gating and attribution can never disagree.
    this.licenseChecker = createLicenseChecker(this.resolvedLicenseToken ?? "");
    this.lockTtlSeconds = Math.min(
      options.lockTtlSeconds ?? 20,
      CopilotIntelligenceRuntime.MAX_LOCK_TTL_SECONDS,
    );
    this.lockKeyPrefix = options.lockKeyPrefix;
    this.connectReplayRunLimit = options.connectReplayRunLimit;
    this.lockHeartbeatIntervalSeconds = Math.min(
      options.lockHeartbeatIntervalSeconds ?? 15,
      CopilotIntelligenceRuntime.MAX_HEARTBEAT_INTERVAL_SECONDS,
    );
    // Declared Intelligence Channels. Lowercase kebab-case name-shape validation
    // (`assertValidChannelNames`) lives in the channels-intelligence launcher —
    // it can't run here because it's a value import from the pure-ESM
    // `@copilotkit/channels-intelligence`, which this CJS package must not pull in.
    // Name UNIQUENESS across declared Channels is enforced by
    // `ChannelManager.activate()`, not the launcher: the managed path activates
    // one Channel per launcher call, so the launcher never sees the full set.
    // Fail fast on the most common misconfiguration (a missing name) right here
    // at construction, though, rather than only at activation.
    this.channels = [
      ...((rawOptions.channels as readonly Channel[] | undefined) ?? []),
    ];
    for (const c of this.channels) {
      if (!c || typeof c !== "object" || !c.name) {
        throw new Error(
          "Intelligence Channel is missing a `name` — pass createChannel({ name }) for each Channel in `channels`",
        );
      }
    }
  }
}

function hasIntelligenceOptions(
  options: CopilotRuntimeOptions,
): options is CopilotIntelligenceRuntimeOptions {
  return "intelligence" in options && !!options.intelligence;
}

/**
 * The options for running without Intelligence when its client is disabled
 * (its `apiKey` is not an Intelligence key; the client already logged why).
 * Options that only the Intelligence runtime accepts are dropped so that the
 * app still starts.
 */
function withoutIntelligence(
  options: CopilotIntelligenceRuntimeOptions,
): CopilotSseRuntimeOptions {
  const {
    intelligence: _intelligence,
    channels: _channels,
    ɵlearning: _learning,
    ...rest
  } = options as CopilotIntelligenceRuntimeOptions & {
    channels?: unknown;
    ɵlearning?: unknown;
  };
  return rest as CopilotSseRuntimeOptions;
}

export function isIntelligenceRuntime(
  runtime: CopilotRuntimeLike,
): runtime is CopilotIntelligenceRuntimeLike {
  return runtime.mode === RUNTIME_MODE_INTELLIGENCE && !!runtime.intelligence;
}

/**
 * Single source of truth for "is A2UI on for this runtime?". Both the run path
 * (which applies `A2UIMiddleware`) and the `/info` response (which tells the
 * client whether to mount the A2UI renderer + catalog context) MUST go through
 * this, so they can never disagree — the divergence between them was the root
 * of CopilotKit/CopilotKit#5369.
 *
 * Backwards compatible: any config object is enabled (matching the historical
 * `!!runtime.a2ui`); only an explicit `enabled: false` turns it off.
 */
export function isA2UIEnabled(
  a2ui: CopilotRuntimeOptions["a2ui"],
): a2ui is NonNullable<CopilotRuntimeOptions["a2ui"]> {
  return !!a2ui && a2ui.enabled !== false;
}

/**
 * Compile-time phantom brand marking a {@link CopilotRuntime} that was
 * constructed with at least one declared Intelligence Channel. It has no runtime
 * representation — the shim never sets this property; it exists purely so
 * `createCopilotRuntimeHandler` can tell, at the type level, that the resulting
 * handler will carry a non-optional `.channels` control surface.
 */
export interface RuntimeWithDeclaredChannels {
  /**
   * @internal Phantom brand key. Never present at runtime; do not read or set.
   */
  readonly __copilotkitChannelsDeclared: true;
}

/**
 * Instance shape of the {@link CopilotRuntime} compatibility shim. Extends
 * {@link CopilotRuntimeLike} with the Intelligence-only accessors the shim
 * surfaces (all `undefined` in SSE mode). Declared explicitly so the exported
 * `CopilotRuntime` name resolves as a type as well as a value.
 */
export interface CopilotRuntime extends CopilotRuntimeLike {
  /** Telemetry capture bound to this runtime's construction-time identity. */
  telemetry: TelemetryCapture;
  /** Thread naming configuration; `undefined` in SSE mode. */
  generateThreadNames?: boolean | ThreadNameGenerationConfig;
  /** Thread lock TTL in seconds; `undefined` in SSE mode. */
  lockTtlSeconds?: number;
  /** Custom Redis key prefix for the thread lock; `undefined` in SSE mode. */
  lockKeyPrefix?: string;
  /** Thread lock heartbeat interval in seconds; `undefined` in SSE mode. */
  lockHeartbeatIntervalSeconds?: number;
  /** Newest runs a connect with no cursor replays; `undefined` for every run, and in SSE mode. */
  connectReplayRunLimit?: number;
  /** Declared Intelligence Channels; `undefined` in SSE mode. */
  channels?: Channel[];
  /** Learning Container selector; `undefined` in SSE mode. */
  learning?: CopilotRuntimeLearningConfig;
}

/**
 * Constructor type for the {@link CopilotRuntime} compatibility shim.
 *
 * The first overload fires when the caller passes `intelligence` together with a
 * non-empty `channels` tuple: it returns a {@link RuntimeWithDeclaredChannels}-
 * branded runtime, which `createCopilotRuntimeHandler` maps to a handler whose
 * `.channels` is non-optional. Every other configuration (SSE, or Intelligence
 * without channels, or an empty `channels: []`) falls through to the second
 * overload and stays unbranded, so its handler keeps `.channels` optional.
 *
 * A class constructor cannot vary its return type across overloads (it is pinned
 * to the instance type), so the branding lives on this construct-signature
 * interface instead of on the class itself.
 */
export interface CopilotRuntimeConstructor {
  new (
    options: CopilotIntelligenceRuntimeBaseOptions &
      (
        | {
            identifyUser: IdentifyUserCallback;
            memory?: CopilotRuntimeMemoryConfig;
            channels: NonEmptyChannels;
          }
        | {
            identifyUser?: undefined;
            memory?: undefined;
            channels: NonEmptyChannels;
          }
      ),
  ): CopilotRuntime & RuntimeWithDeclaredChannels;
  new (options: CopilotRuntimeOptions): CopilotRuntime;
}

/**
 * Compatibility shim that preserves the legacy `CopilotRuntime` entrypoint.
 * New code should prefer `CopilotSseRuntime` or `CopilotIntelligenceRuntime`.
 *
 * Exported to consumers as the {@link CopilotRuntime} value (typed as
 * {@link CopilotRuntimeConstructor}) rather than as a class, so that the
 * channel-presence brand can flow from construction into the handler type.
 */
class CopilotRuntimeShim implements CopilotRuntime {
  private delegate: CopilotSseRuntime | CopilotIntelligenceRuntime;
  readonly ɵwebRoutesHidden: boolean;

  constructor(options: CopilotRuntimeOptions) {
    const intelligenceDisabled =
      hasIntelligenceOptions(options) &&
      options.intelligence.ɵisDisabled?.() === true;
    this.delegate = hasIntelligenceOptions(options)
      ? intelligenceDisabled
        ? new CopilotSseRuntime(withoutIntelligence(options))
        : new CopilotIntelligenceRuntime(options)
      : new CopilotSseRuntime(options);
    // The Intelligence runtime hides web routes when it has no `identifyUser`
    // (Channels-only). Keep them hidden when Intelligence is off.
    this.ɵwebRoutesHidden =
      intelligenceDisabled && options.identifyUser === undefined;

    const reporter = getRuntimeErrorReporterFromOptions(options);
    if (reporter) {
      attachRuntimeErrorReporter(this, reporter);
    }
  }

  get agents(): CopilotRuntimeOptions["agents"] {
    return this.delegate.agents;
  }

  get transcriptionService(): CopilotRuntimeOptions["transcriptionService"] {
    return this.delegate.transcriptionService;
  }

  get beforeRequestMiddleware(): CopilotRuntimeOptions["beforeRequestMiddleware"] {
    return this.delegate.beforeRequestMiddleware;
  }

  get afterRequestMiddleware(): CopilotRuntimeOptions["afterRequestMiddleware"] {
    return this.delegate.afterRequestMiddleware;
  }

  get runner(): AgentRunner {
    return this.delegate.runner;
  }

  get a2ui(): CopilotRuntimeOptions["a2ui"] {
    return this.delegate.a2ui;
  }

  get mcpApps(): CopilotRuntimeOptions["mcpApps"] {
    return this.delegate.mcpApps;
  }

  get openGenerativeUI(): CopilotRuntimeOptions["openGenerativeUI"] {
    return this.delegate.openGenerativeUI;
  }

  get generativeUI(): CopilotRuntimeOptions["generativeUI"] {
    return this.delegate.generativeUI;
  }

  get intelligence(): CopilotKitIntelligence | undefined {
    return this.delegate.intelligence;
  }

  get generateThreadNames(): boolean | ThreadNameGenerationConfig | undefined {
    return isIntelligenceRuntime(this.delegate)
      ? this.delegate.generateThreadNames
      : undefined;
  }

  get identifyUser(): IdentifyUserCallback | undefined {
    return this.delegate.identifyUser;
  }

  get threadAccess(): ThreadAccessMode {
    return this.delegate.threadAccess;
  }

  get lockTtlSeconds(): number | undefined {
    return isIntelligenceRuntime(this.delegate)
      ? this.delegate.lockTtlSeconds
      : undefined;
  }

  get lockKeyPrefix(): string | undefined {
    return isIntelligenceRuntime(this.delegate)
      ? this.delegate.lockKeyPrefix
      : undefined;
  }

  get lockHeartbeatIntervalSeconds(): number | undefined {
    return isIntelligenceRuntime(this.delegate)
      ? this.delegate.lockHeartbeatIntervalSeconds
      : undefined;
  }

  get connectReplayRunLimit(): number | undefined {
    return isIntelligenceRuntime(this.delegate)
      ? this.delegate.connectReplayRunLimit
      : undefined;
  }

  get channels(): Channel[] | undefined {
    return isIntelligenceRuntime(this.delegate)
      ? this.delegate.channels
      : undefined;
  }

  get learning(): CopilotRuntimeLearningConfig | undefined {
    return isIntelligenceRuntime(this.delegate)
      ? this.delegate.learning
      : undefined;
  }

  get mode(): RuntimeMode {
    return this.delegate.mode;
  }

  get licenseChecker() {
    return this.delegate.licenseChecker;
  }

  get debugEventBus() {
    return this.delegate.debugEventBus;
  }

  get debug(): ResolvedDebugConfig {
    return this.delegate.debug;
  }

  get debugLogger(): CopilotRuntimeLogger | undefined {
    return this.delegate.debugLogger;
  }

  get telemetry(): TelemetryCapture {
    return this.delegate.telemetry;
  }

  get forwardHeadersPolicy(): ResolvedForwardHeadersPolicy {
    return this.delegate.forwardHeadersPolicy;
  }

  get sseKeepAliveIntervalSeconds(): number {
    return this.delegate.sseKeepAliveIntervalSeconds;
  }

  get exposeMemoryRoutes(): boolean | undefined {
    return this.delegate.exposeMemoryRoutes;
  }

  get exposeDebugEvents(): boolean | undefined {
    return this.delegate.exposeDebugEvents;
  }

  get memory(): CopilotRuntimeMemoryConfig | undefined {
    return this.delegate.memory;
  }
}

/**
 * The public `CopilotRuntime` constructor. Backed by {@link CopilotRuntimeShim}
 * but typed as {@link CopilotRuntimeConstructor} so that constructing with a
 * non-empty `channels` array yields a {@link RuntimeWithDeclaredChannels}-branded
 * runtime type.
 *
 * The `as unknown as` cast is required (not dishonest widening): the brand is a
 * phantom, compile-time-only marker with no runtime representation, so the shim
 * instances legitimately do not carry the brand property. Behavior is identical
 * to the former `class CopilotRuntime` — this only refines the static type.
 */
export const CopilotRuntime: CopilotRuntimeConstructor =
  CopilotRuntimeShim as unknown as CopilotRuntimeConstructor;
