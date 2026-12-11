import type { AbstractAgent } from "@ag-ui/client";
import type { HttpAgent } from "@ag-ui/client";
import { ɵisHttpAgent } from "../utils/http-agent";
import type {
  RuntimeInfo,
  RuntimeMode,
  RuntimeLicenseStatus,
  RuntimeEntitlementResponse,
  IntelligenceRuntimeInfo,
  InspectorMetadataV1,
  ThreadEndpointRuntimeInfo,
} from "@copilotkit/shared";
import {
  logger,
  parseInspectorMetadataV1,
  RUNTIME_MODE_SSE,
  resolveDebugConfig,
} from "@copilotkit/shared";
import { ProxiedCopilotRuntimeAgent } from "../agent";
import type { CopilotKitCore, CopilotKitCoreFriendsAccess } from "./core";
import {
  CopilotKitCoreErrorCode,
  CopilotKitCoreRuntimeConnectionStatus,
} from "./core";
import type { CopilotRuntimeTransport } from "../types";
import {
  isRuntimeInfoRequestError,
  runtimeInfoError,
} from "../utils/runtime-info-error";
import { isAbortError } from "../utils/abort-error";
import { shallowEqualRecord } from "../utils/shallow-equal";
import type { RuntimeRequestMeta } from "../utils/runtime-request";
import {
  RUNTIME_REQUEST_WATCHDOG_MS,
  runtimeRequestMeta,
} from "../utils/runtime-request";
import { createSingleRouteResourceRequest } from "../utils/single-route-resource-request";
import {
  abortable,
  isHeaderResolutionError,
  isPromiseLike,
  ɵoverlayCoreHeaders,
} from "./header-source";

type ResolvedCopilotRuntimeTransport = Exclude<CopilotRuntimeTransport, "auto">;

type RuntimeInfoFetchResult = {
  runtimeInfo: RuntimeInfo;
  resolvedTransport: ResolvedCopilotRuntimeTransport;
};

/** Maximum wait for optional Inspector metadata before degrading to absence. */
const INSPECTOR_METADATA_REQUEST_TIMEOUT_MS = 5_000;

export const ɵRUNTIME_PROBE_TIMEOUT_MS = 5_000;

type RuntimeRequestOutcome = "ok" | "failed" | "aborted" | "ignored";

function classifyRuntimeRequestFailure(
  error: unknown,
  meta: RuntimeRequestMeta | undefined,
): RuntimeRequestOutcome {
  if (meta?.nonCritical) {
    return "ignored";
  }
  if (isAbortError(error) && !meta?.timedOut) {
    return "aborted";
  }
  return "failed";
}

interface RuntimeConnectionOptions {
  preserveOnFailure?: boolean;
  recovery?: boolean;
}

/** Build case-insensitive JSON headers without mutating the Core snapshot. */
function withJsonContentType(headers: Record<string, string>): Headers {
  const requestHeaders = new Headers(headers);
  if (!requestHeaders.has("content-type")) {
    requestHeaders.set("content-type", "application/json");
  }
  return requestHeaders;
}

const RUNTIME_ENTITLEMENT_RETRY_DELAY_MS = 5_000;

interface RuntimeConnectionAttempt {
  key: string;
  generation: number;
}

interface RuntimeAgentConnection {
  runtimeUrl: string;
  /** The caller-supplied URL the proxy was built with (trailing slash intact). */
  endpointUrl?: string;
  transport: CopilotRuntimeTransport;
}

export interface CopilotKitCoreAddAgentParams {
  id: string;
  agent: AbstractAgent;
}

/**
 * Parameters for registering a proxied agent against an existing runtime agent.
 */
export interface CopilotKitCoreRegisterProxiedAgentParams {
  /**
   * The local registry id under which the proxy is registered. Used by
   * `useAgent`, state-manager subscriptions, and all subscriber bookkeeping.
   * Must not collide with any existing local or runtime-discovered agent id.
   */
  agentId: string;
  /**
   * The id of the runtime agent that this proxy routes outbound HTTP requests
   * to. Invisible to subscribers — only affects URL paths and single-route
   * envelopes.
   */
  runtimeAgentId: string;
}

export interface CopilotKitCoreRegisterProxiedAgentResult {
  agent: ProxiedCopilotRuntimeAgent;
  unregister: () => void;
}

/**
 * Manages agent registration, lifecycle, and runtime connectivity for CopilotKitCore.
 * Handles both local development agents and remote runtime agents.
 */
export class AgentRegistry {
  private _agents: Record<string, AbstractAgent> = {};
  private localAgents: Record<string, AbstractAgent> = {};
  /**
   * Whether `onAgentsChanged` has run since {@link initialize}. Constructor
   * agents are not announced, so the first `setAgents__unsafe_dev_only` with
   * the same agents must still announce them (core subscribes to agents on
   * that notification).
   */
  private agentsPublished = false;
  private remoteAgents: Record<string, AbstractAgent> = {};

  private readonly mintedThreadIds = new WeakMap<AbstractAgent, string>();

  private _runtimeUrl?: string;
  /** The runtime URL as the caller supplied it; the single-route endpoint uses it verbatim. */
  private _runtimeEndpointUrl?: string;
  // Tracks an in-flight `/info` connection so concurrent calls targeting the
  // same runtime (url + requested transport) collapse to a single request
  // instead of each firing their own. See #5801.
  private _connectionInFlight?: {
    attempt: RuntimeConnectionAttempt;
    promise: Promise<void>;
  };
  private _runtimeConnectionGeneration = 0;
  private _activeRuntimeConnectionAttempt?: RuntimeConnectionAttempt;
  private _runtimeEntitlementRetryTimer?: ReturnType<typeof setTimeout>;
  private _runtimeEntitlementRetryAttemptedKey?: string;
  private _runtimeEntitlementRetryPendingKey?: string;
  private _runtimeVersion?: string;
  private _runtimeConnectionStatus: CopilotKitCoreRuntimeConnectionStatus =
    CopilotKitCoreRuntimeConnectionStatus.Disconnected;
  private _runtimeTransport: CopilotRuntimeTransport = "auto";
  // The transport MODE last requested via `setRuntimeTransport` (e.g. "auto").
  // Distinct from `_runtimeTransport`, which auto-detect overwrites with the
  // RESOLVED value ("rest"/"single"). The idempotency guard compares against
  // this so re-applying the same mode (the provider effect re-applies "auto"
  // on every render) is a no-op instead of re-running the /info handshake.
  private _requestedTransport: CopilotRuntimeTransport = "auto";
  private _audioFileTranscriptionEnabled: boolean = false;
  private _runtimeMode: RuntimeMode = RUNTIME_MODE_SSE;
  private _intelligence?: IntelligenceRuntimeInfo;
  private _threadEndpoints?: ThreadEndpointRuntimeInfo;
  private _singleRouteResourceOperations = false;
  private _suggestions?: boolean;
  private _inspectorLearning: boolean = false;
  private _inspectorMetadata?: InspectorMetadataV1;
  private _inspectorMetadataSupported: boolean = false;
  private inspectorMetadataRefreshReady: boolean = false;
  private inspectorMetadataConnectionGeneration: number = 0;
  private inspectorMetadataGeneration: number = 0;
  private inspectorMetadataHeadersGeneration: number = 0;
  private inspectorMetadataCredentialsGeneration: number = 0;
  private inspectorMetadataAbortController?: AbortController;
  private inspectorMetadataNotificationQueue: Promise<void> = Promise.resolve();
  private _generativeUIEnabled: boolean = false;
  private _generativeUIAgents?: string[];
  private _openGenerativeUIEnabled: boolean = false;
  private _licenseStatus?: RuntimeLicenseStatus;
  private _runtimeEntitlements?: RuntimeEntitlementResponse;
  private _telemetryDisabled: boolean = false;
  private remoteAgentConnections = new WeakMap<
    ProxiedCopilotRuntimeAgent,
    RuntimeAgentConnection
  >();

  private runtimeFetch?: typeof fetch;
  private runtimeProbeInFlight: boolean = false;
  private runtimeProbeToken: number = 0;
  private runtimeProbeAbortController?: AbortController;
  private runtimeRecoveryRunning: boolean = false;
  private runtimeRecoveryPending: boolean = false;
  private runtimeHealthGeneration: number = 0;
  /**
   * Aborted by {@link dispose}. Runtime probes, recovery fetches and request
   * watchdogs listen to it so a disposed core leaves no timer or request
   * behind.
   */
  private readonly disposeController = new AbortController();

  /**
   * The headers each HttpAgent was constructed with, captured on the first
   * `applyHeadersToAgent` call for that agent (which, for agents the registry
   * owns, happens at registration before any core headers are applied). Core
   * headers are merged ON TOP of this baseline so that headers configured
   * directly on an agent (e.g. an `Authorization` for a self-hosted backend)
   * survive registration instead of being silently replaced. The baseline is
   * captured once and never re-captured, so a later direct mutation of
   * `agent.headers` is not folded into it. See #5635.
   */
  private agentOwnHeaders = new WeakMap<HttpAgent, Record<string, string>>();

  constructor(private core: CopilotKitCore) {}

  /**
   * Get all agents as a readonly record
   */
  get agents(): Readonly<Record<string, AbstractAgent>> {
    return this._agents;
  }

  get runtimeUrl(): string | undefined {
    return this._runtimeUrl;
  }

  get runtimeVersion(): string | undefined {
    return this._runtimeVersion;
  }

  get runtimeConnectionStatus(): CopilotKitCoreRuntimeConnectionStatus {
    return this._runtimeConnectionStatus;
  }

  get runtimeTransport(): CopilotRuntimeTransport {
    return this._runtimeTransport;
  }

  get audioFileTranscriptionEnabled(): boolean {
    return this._audioFileTranscriptionEnabled;
  }

  get runtimeMode(): RuntimeMode {
    return this._runtimeMode;
  }

  get intelligence(): IntelligenceRuntimeInfo | undefined {
    return this._intelligence;
  }

  get threadEndpoints(): ThreadEndpointRuntimeInfo | undefined {
    return this._threadEndpoints;
  }

  get suggestions(): boolean | undefined {
    return this._suggestions;
  }

  get inspectorLearning(): boolean {
    return this._inspectorLearning;
  }

  get inspectorMetadata(): InspectorMetadataV1 | undefined {
    return this._inspectorMetadata;
  }

  /** Whether the runtime turns generative UI (A2UI 1.0) on. */
  get generativeUIEnabled(): boolean {
    return this._generativeUIEnabled;
  }

  /**
   * Agent ids the runtime limits generative UI to. `undefined` means every
   * agent, or off; check `generativeUIEnabled`.
   */
  get generativeUIAgents(): string[] | undefined {
    return this._generativeUIAgents;
  }

  get openGenerativeUIEnabled(): boolean {
    return this._openGenerativeUIEnabled;
  }

  get licenseStatus(): RuntimeLicenseStatus | undefined {
    return this._licenseStatus;
  }

  /** Structured Runtime entitlement authority advertised by `/info`. */
  get runtimeEntitlements(): RuntimeEntitlementResponse | undefined {
    return this._runtimeEntitlements;
  }

  get runtimeEntitlementRetryPending(): boolean {
    return (
      this._runtimeEntitlementRetryPendingKey === this.runtimeConnectionKey()
    );
  }

  get telemetryDisabled(): boolean {
    return this._telemetryDisabled;
  }

  /**
   * Stop runtime work this registry owns: the entitlement retry timer, the
   * inspector metadata request, runtime probes and recovery fetches with
   * their timeouts, and request watchdogs. In-flight `/info` connections are
   * detached so their late results change nothing. Called by
   * `CopilotKitCore.dispose`.
   */
  dispose(): void {
    if (this.disposeController.signal.aborted) return;
    this.disposeController.abort();
    this._activeRuntimeConnectionAttempt = undefined;
    this._connectionInFlight = undefined;
    this.resetRuntimeEntitlementRetry();
    this.inspectorMetadataGeneration += 1;
    this.inspectorMetadataAbortController?.abort();
    this.inspectorMetadataAbortController = undefined;
    this.abandonRuntimeHealthProbe();
  }

  private get isDisposed(): boolean {
    return this.disposeController.signal.aborted;
  }

  /**
   * Initialize agents from configuration
   */
  initialize(agents: Record<string, AbstractAgent>): void {
    this.localAgents = this.assignAgentIds(agents);
    this.applyHeadersToAgents(this.localAgents);
    this.applyCredentialsToAgents(this.localAgents);
    this.applyMessageFilterToAgents(this.localAgents);
    this.applyRuntimeFetchToAgents(this.localAgents);
    this._agents = this.localAgents;
  }

  /**
   * Set the runtime URL and update connection
   */
  setRuntimeUrl(
    runtimeUrl: string | undefined,
    options?: { deferConnection?: boolean },
  ): void {
    const normalizedRuntimeUrl = runtimeUrl
      ? runtimeUrl.replace(/\/$/, "")
      : undefined;
    const runtimeEndpointUrl = runtimeUrl || undefined;

    if (
      this._runtimeUrl === normalizedRuntimeUrl &&
      this._runtimeEndpointUrl === runtimeEndpointUrl
    ) {
      return;
    }

    this.invalidateInspectorMetadataConnection();
    this.abandonRuntimeHealthProbe();
    this.resetRuntimeEntitlementRetry();
    // Runtime authority is scoped to the target that advertised it. Clear it
    // before subscribers observe the replacement target connecting.
    this._licenseStatus = undefined;
    this._runtimeEntitlements = undefined;
    this._singleRouteResourceOperations = false;
    this._runtimeUrl = normalizedRuntimeUrl;
    this._runtimeEndpointUrl = runtimeEndpointUrl;

    // Deferred construction (see CopilotKitCore.connect / #5801): record the URL
    // so getters/hooks see it synchronously, but do NOT start the `/info` fetch
    // here. The host starts it from a commit-phase effect via `connect()`, so
    // renders discarded before commit never issue a request.
    if (options?.deferConnection) {
      return;
    }

    void this.updateRuntimeConnection({
      preserveOnFailure: this.hasLiveRuntimeKnowledgeToProtect(),
    });
  }

  /**
   * Start the initial runtime connection if it has not been started yet.
   *
   * Backs {@link CopilotKitCore.connect}. Idempotent: it only kicks off a fetch
   * when a `runtimeUrl` is set and the connection is still `Disconnected` (its
   * state before any connect attempt). `updateRuntimeConnection` flips the
   * status to `Connecting` synchronously, so a second call — e.g. React
   * StrictMode double-invoking the mount effect — bails here. A genuine config
   * change still reconnects through `setRuntimeUrl`/`setRuntimeTransport`. See
   * #5801.
   */
  connectRuntime(): void {
    if (typeof window === "undefined") {
      return;
    }
    if (!this._runtimeUrl) {
      return;
    }
    if (
      this._runtimeConnectionStatus !==
      CopilotKitCoreRuntimeConnectionStatus.Disconnected
    ) {
      return;
    }
    void this.updateRuntimeConnection();
  }

  /**
   * Fetch runtime `/info` again for the current url and transport, whatever
   * the connection status is.
   *
   * Backs {@link CopilotKitCore.reconnect}. It runs as a recovery: the attempt
   * is bounded, and a failure keeps the agents and their conversations. Calls
   * made while an attempt to the same target is in flight share it.
   */
  reconnectRuntime(): Promise<void> {
    if (!this._runtimeUrl) {
      return Promise.resolve();
    }
    return this.updateRuntimeConnection({
      preserveOnFailure: true,
      recovery: true,
    });
  }

  setRuntimeTransport(runtimeTransport: CopilotRuntimeTransport): void {
    // Guard on the requested MODE, not the resolved value: after auto-detect
    // writes `_runtimeTransport = "rest"`, re-applying the same requested
    // "auto" must not be treated as a change (otherwise every provider
    // re-render re-runs the /info handshake and rebuilds agents).
    if (this._requestedTransport === runtimeTransport) {
      return;
    }

    this.invalidateInspectorMetadataConnection();
    this.abandonRuntimeHealthProbe();
    this.resetRuntimeEntitlementRetry();
    this._requestedTransport = runtimeTransport;
    this._runtimeTransport = runtimeTransport;
    this._singleRouteResourceOperations = false;
    void this.updateRuntimeConnection({
      preserveOnFailure: this.hasLiveRuntimeKnowledgeToProtect(),
    });
  }

  private hasLiveRuntimeKnowledgeToProtect(): boolean {
    if (Object.keys(this.remoteAgents).length === 0) {
      return false;
    }
    return (
      this._runtimeConnectionStatus !==
      CopilotKitCoreRuntimeConnectionStatus.Connected
    );
  }

  private reconcileRecoveredAgents(
    reported: Record<string, AbstractAgent>,
  ): Record<string, AbstractAgent> {
    const merged = { ...this.remoteAgents, ...reported };
    if (Object.keys(reported).length === 0) {
      return merged;
    }
    for (const [id, agent] of Object.entries(merged)) {
      if (Object.prototype.hasOwnProperty.call(reported, id)) {
        continue;
      }
      if (this.carriesConversationState(agent)) {
        continue;
      }
      delete merged[id];
    }
    return merged;
  }

  private carriesConversationState(agent: AbstractAgent): boolean {
    if (agent.messages.length > 0) {
      return true;
    }
    const mintedThreadId = this.mintedThreadIds.get(agent);
    return mintedThreadId === undefined || agent.threadId !== mintedThreadId;
  }

  private abandonRuntimeHealthProbe(): void {
    this.runtimeProbeToken += 1;
    this.runtimeProbeInFlight = false;
    this.runtimeHealthGeneration += 1;
    this.runtimeProbeAbortController?.abort();
    this.runtimeProbeAbortController = undefined;
  }

  /**
   * Set all agents at once (for development use). Same ids mapped to the
   * same instances as the current local agents is a no-op once the agents
   * have been announced.
   */
  setAgents__unsafe_dev_only(agents: Record<string, AbstractAgent>): void {
    const isUnchanged =
      this.agentsPublished && shallowEqualRecord(agents, this.localAgents);
    if (isUnchanged) return;
    // Validate all agents before making any changes
    Object.entries(agents).forEach(([id, agent]) => {
      if (agent) {
        this.validateAndAssignAgentId(id, agent);
      }
    });
    this.localAgents = agents;
    this._agents = { ...this.localAgents, ...this.remoteAgents };
    this.applyHeadersToAgents(this._agents);
    this.applyCredentialsToAgents(this._agents);
    this.applyMessageFilterToAgents(this._agents);
    this.applyRuntimeFetchToAgents(this._agents);
    void this.notifyAgentsChanged();
  }

  /**
   * Add a single agent (for development use)
   */
  addAgent__unsafe_dev_only({ id, agent }: CopilotKitCoreAddAgentParams): void {
    this.validateAndAssignAgentId(id, agent);
    this.localAgents[id] = agent;
    this.applyHeadersToAgent(agent);
    this.applyCredentialsToAgent(agent);
    this.applyRuntimeFetchToAgent(agent);
    this._agents = { ...this.localAgents, ...this.remoteAgents };
    void this.notifyAgentsChanged();
  }

  /**
   * Remove an agent by ID (for development use)
   */
  removeAgent__unsafe_dev_only(id: string): void {
    delete this.localAgents[id];
    this._agents = { ...this.localAgents, ...this.remoteAgents };
    void this.notifyAgentsChanged();
  }

  /**
   * Register a proxied agent that routes outbound runtime requests to an
   * existing runtime agent (`runtimeAgentId`) while exposing a distinct local
   * registry id (`agentId`). Throws if `agentId` is already taken by either a
   * local or runtime-discovered agent.
   *
   * Use this to mount multiple frontend agents against a single runtime
   * agent (e.g. a chat-1 / chat-2 pair both proxying to "default") without
   * implicit per-thread cloning. The returned `unregister` removes the proxy
   * from the registry and emits `onAgentsChanged`.
   */
  registerProxiedAgent({
    agentId,
    runtimeAgentId,
  }: CopilotKitCoreRegisterProxiedAgentParams): CopilotKitCoreRegisterProxiedAgentResult {
    // Use hasOwnProperty rather than `in`: `in` walks the prototype chain,
    // so an agentId of "__proto__", "constructor", "toString" etc. would
    // falsely test as already-registered.
    if (Object.prototype.hasOwnProperty.call(this._agents, agentId)) {
      throw new Error(
        `CopilotKitCore.registerProxiedAgent: agentId "${agentId}" is already registered. ` +
          `Pick a different agentId, or unregister the existing agent first.`,
      );
    }

    const friends = this.core as unknown as CopilotKitCoreFriendsAccess;
    const debug = friends.debug;
    const agent = new ProxiedCopilotRuntimeAgent({
      runtimeUrl: this._runtimeEndpointUrl ?? this._runtimeUrl,
      agentId,
      runtimeAgentId,
      transport: this._runtimeTransport,
      credentials: friends.credentials,
      // If runtime info has already synced, mirror its mode/intelligence so
      // the proxy doesn't have to re-resolve. Otherwise stay "pending" until
      // /info lands.
      runtimeMode: this._runtimeUrl
        ? this._runtimeConnectionStatus ===
          CopilotKitCoreRuntimeConnectionStatus.Connected
          ? this._runtimeMode
          : "pending"
        : RUNTIME_MODE_SSE,
      intelligence: this._intelligence,
      debug: debug ? resolveDebugConfig(debug) : undefined,
      messageFilter: friends.messageFilter,
    });
    this.applyHeadersToAgent(agent);
    this.applyRuntimeFetchToAgent(agent);

    this.localAgents[agentId] = agent;
    this._agents = { ...this.localAgents, ...this.remoteAgents };
    void this.notifyAgentsChanged();

    return {
      agent,
      unregister: () => {
        // Only unregister if the same instance is still in place — guards
        // against double-unregister or against unregistering after a
        // subsequent register replaced the slot.
        if (this.localAgents[agentId] === agent) {
          delete this.localAgents[agentId];
          this._agents = { ...this.localAgents, ...this.remoteAgents };
          void this.notifyAgentsChanged();
        }
      },
    };
  }

  /**
   * Get an agent by ID
   */
  getAgent(id: string): AbstractAgent | undefined {
    if (id in this._agents) {
      return this._agents[id] as AbstractAgent;
    }

    // Silently return undefined if we're still loading runtime agents
    if (
      this.runtimeUrl !== undefined &&
      (this.runtimeConnectionStatus ===
        CopilotKitCoreRuntimeConnectionStatus.Disconnected ||
        this.runtimeConnectionStatus ===
          CopilotKitCoreRuntimeConnectionStatus.Connecting)
    ) {
      return undefined;
    }

    console.warn(`Agent ${id} not found`);
    return undefined;
  }

  /**
   * Shared core-and-own-header merge for a single agent. Captures the
   * agent's construction-time headers once (the per-agent baseline in
   * `agentOwnHeaders`), then either keeps only that baseline — a
   * `ProxiedCopilotRuntimeAgent`, whose core headers are added by
   * `ɵruntimeFetch` when each request is actually sent instead, so a key the
   * builder stops returning can never ride along from a stale copy baked
   * onto the agent (see #1937) — or merges `coreHeaders` on top of it (any
   * other `HttpAgent`; core wins on a key conflict, see #5635).
   */
  private applyHeaderRecordToAgent(
    agent: HttpAgent,
    coreHeaders: Record<string, string>,
  ): void {
    // On every apply we rebuild from this baseline so re-applying core
    // headers (e.g. via setHeaders) never loses the agent's own headers.
    if (!this.agentOwnHeaders.has(agent)) {
      this.agentOwnHeaders.set(agent, { ...agent.headers });
    }
    const own = this.agentOwnHeaders.get(agent)!;
    if (agent instanceof ProxiedCopilotRuntimeAgent) {
      agent.headers = { ...own };
      this.applyRuntimeFetchToAgent(agent);
      return;
    }
    agent.headers = { ...own, ...coreHeaders };
  }

  /**
   * Apply the last resolved header snapshot to an agent, merged ON TOP of
   * the agent's own construction-time headers. Non-`HttpAgent` agents are
   * left untouched because only `HttpAgent` carries a `headers` field. See
   * #5635.
   *
   * Never invokes the headers builder — safe to call from anywhere (dev-only
   * registration helpers, a React effect that re-runs on every render)
   * without risking a synchronous throw or an unhandled async rejection from
   * a user-supplied builder. Use `prepareAgentHeadersForRun` (friends-only)
   * on the run/connect path, where a builder failure can be awaited and
   * reported once.
   */
  applyHeadersToAgent(agent: AbstractAgent): void {
    if (!ɵisHttpAgent(agent)) return;
    const friends = this.core as unknown as CopilotKitCoreFriendsAccess;
    this.applyHeaderRecordToAgent(agent, friends.headers);
  }

  /**
   * Apply the last resolved header snapshot to every agent, without
   * triggering a builder call per agent. Used by `initialize` and
   * `setHeaders`; a run re-applies with fresh headers anyway (see
   * `prepareAgentHeadersForRun`).
   */
  applyHeadersToAgents(agents: Record<string, AbstractAgent>): void {
    const friends = this.core as unknown as CopilotKitCoreFriendsAccess;
    Object.values(agents).forEach((agent) => {
      if (ɵisHttpAgent(agent)) {
        this.applyHeaderRecordToAgent(agent, friends.headers);
      }
    });
  }

  /**
   * Resolve headers fresh and apply them to `agent` right before a run or
   * connect actually sends (#1937) — the resolving counterpart to
   * `applyHeadersToAgent`. Friends-only: only the run handler should call
   * this, since resolving can invoke a user-supplied builder that throws
   * synchronously or returns a rejecting promise. Resolution is synchronous
   * for a record or a sync builder; this returns a promise only when an
   * async builder must be awaited first, and callers that need the write to
   * have landed before continuing must await a returned promise.
   *
   * A `ProxiedCopilotRuntimeAgent` never invokes the builder here: its core
   * headers are added by `ɵruntimeFetch` at send time instead, so only its
   * own headers are (re)applied.
   */
  prepareAgentHeadersForRun(agent: AbstractAgent): void | Promise<void> {
    if (!ɵisHttpAgent(agent)) return;
    if (agent instanceof ProxiedCopilotRuntimeAgent) {
      this.applyHeaderRecordToAgent(agent, {});
      return;
    }
    const friends = this.core as unknown as CopilotKitCoreFriendsAccess;
    const resolved = friends.resolveHeaders();
    if (isPromiseLike(resolved)) {
      return Promise.resolve(resolved).then((headers) => {
        this.applyHeaderRecordToAgent(agent, headers);
      });
    }
    this.applyHeaderRecordToAgent(agent, resolved);
  }

  /**
   * Apply current credentials to an agent
   */
  applyCredentialsToAgent(agent: AbstractAgent): void {
    if (agent instanceof ProxiedCopilotRuntimeAgent) {
      agent.credentials = (
        this.core as unknown as CopilotKitCoreFriendsAccess
      ).credentials;
    }
  }

  /**
   * Apply current credentials to all agents
   */
  applyCredentialsToAgents(agents: Record<string, AbstractAgent>): void {
    Object.values(agents).forEach((agent) => {
      this.applyCredentialsToAgent(agent);
    });
  }

  /**
   * Carry the mode a fresh `/info` reported onto a proxy this re-sync kept.
   *
   * `canReuseRuntimeAgent` deliberately ignores the mode: a preserved proxy is
   * backing an open conversation, and replacing the instance to change one
   * field would drop it. The mode is therefore pushed onto the survivor here,
   * the same way headers and credentials are. Without it the mode was fixed at
   * construction, so a runtime that flipped `intelligence` → `sse` under an
   * open page left every later run on the delegate path. See #7130.
   */
  applyRuntimeModeToAgent(
    agent: AbstractAgent,
    runtimeInfo: RuntimeInfo,
  ): void {
    if (agent instanceof ProxiedCopilotRuntimeAgent) {
      agent.adoptRuntimeMode(
        runtimeInfo.mode ?? RUNTIME_MODE_SSE,
        runtimeInfo.intelligence,
      );
    }
  }

  /**
   * Apply the core's message filter to an agent.
   *
   * The test is the class, not which bucket the agent is registered in: every
   * `ProxiedCopilotRuntimeAgent` gets the core filter, whether it came from
   * `/info` or from `registerProxiedAgent` (which files its proxy under
   * `localAgents`). Agents of any other class are left untouched — an
   * `AbstractAgent` the app built has no such hook, and its owner already has
   * the AG-UI middleware seam.
   *
   * This is the sole writer of `agent.messageFilter` in normal operation. The
   * public setter exists for the registry and for tests; a value written
   * directly onto an agent is replaced the next time the registry sweeps, the
   * same way per-agent credentials are.
   */
  applyMessageFilterToAgent(agent: AbstractAgent): void {
    if (agent instanceof ProxiedCopilotRuntimeAgent) {
      agent.messageFilter = (
        this.core as unknown as CopilotKitCoreFriendsAccess
      ).messageFilter;
    }
  }

  /**
   * Apply the core's message filter to all agents
   */
  applyMessageFilterToAgents(agents: Record<string, AbstractAgent>): void {
    Object.values(agents).forEach((agent) => {
      this.applyMessageFilterToAgent(agent);
    });
  }

  /** Preserve the exact configured URL when posting to a single endpoint. */
  get runtimeEndpointUrl(): string | undefined {
    return this._runtimeEndpointUrl;
  }

  createRuntimeFetch(): typeof fetch {
    if (!this.runtimeFetch) {
      this.runtimeFetch = (async (
        input: RequestInfo | URL,
        init?: RequestInit,
      ): Promise<Response> => {
        const friends = this.core as unknown as CopilotKitCoreFriendsAccess;
        const coreHeaders = await abortable(
          friends.resolveHeaders(),
          init?.signal,
        );
        const requestHeaders = ɵoverlayCoreHeaders(
          init?.headers ??
            (input instanceof Request ? input.headers : undefined),
          coreHeaders,
        );
        init = { ...init, headers: requestHeaders };
        const meta = () => runtimeRequestMeta(init);
        const watchdog = this.armRuntimeRequestWatchdog(meta());
        try {
          const singleRouteRequest =
            this._runtimeTransport === "single" &&
            this._singleRouteResourceOperations &&
            this._runtimeUrl
              ? await createSingleRouteResourceRequest(
                  input,
                  init,
                  // The endpoint itself is the POST target here, so it has to be
                  // the caller's URL verbatim - a trailing slash can select a
                  // different proxy location. `_runtimeUrl` is the slash-stripped
                  // form kept for path joins (issue #7028).
                  this._runtimeEndpointUrl ?? this._runtimeUrl,
                )
              : null;
          const response = singleRouteRequest
            ? await fetch(singleRouteRequest.input, singleRouteRequest.init)
            : await fetch(input, init);
          watchdog.clear();
          this.handleRuntimeRequestOutcome(
            response.ok ? "ok" : meta()?.nonCritical ? "ignored" : "failed",
            watchdog.checked,
          );
          return response;
        } catch (error) {
          watchdog.clear();
          this.handleRuntimeRequestOutcome(
            classifyRuntimeRequestFailure(error, meta()),
            watchdog.checked,
          );
          throw error;
        }
      }) as typeof fetch;
    }
    return this.runtimeFetch;
  }

  private armRuntimeRequestWatchdog(meta: RuntimeRequestMeta | undefined): {
    clear: () => void;
    checked: () => boolean;
  } {
    if (
      typeof window === "undefined" ||
      meta?.nonCritical ||
      meta?.selfBounded
    ) {
      return { clear: () => {}, checked: () => false };
    }
    let checked = false;
    const disposeSignal = this.disposeController.signal;
    const timeoutId = setTimeout(() => {
      checked = this.handleRuntimeRequestOutcome("failed");
    }, RUNTIME_REQUEST_WATCHDOG_MS);
    const clear = () => {
      clearTimeout(timeoutId);
      disposeSignal.removeEventListener("abort", clear);
    };
    disposeSignal.addEventListener("abort", clear, { once: true });
    return {
      clear,
      checked: () => checked,
    };
  }

  applyRuntimeFetchToAgent(agent: AbstractAgent): void {
    if (agent instanceof ProxiedCopilotRuntimeAgent) {
      agent.fetch = this.createRuntimeFetch();
    }
  }

  applyRuntimeFetchToAgents(agents: Record<string, AbstractAgent>): void {
    Object.values(agents).forEach((agent) => {
      this.applyRuntimeFetchToAgent(agent);
    });
  }

  /** Refresh metadata after the Core header snapshot changes. */
  handleHeadersChanged(): void {
    this.inspectorMetadataHeadersGeneration += 1;
    this.setInspectorMetadata(undefined);
    void this.refreshInspectorMetadata();
  }

  /** Refresh metadata after the Core credentials mode changes. */
  handleCredentialsChanged(): void {
    this.inspectorMetadataCredentialsGeneration += 1;
    this.setInspectorMetadata(undefined);
    void this.refreshInspectorMetadata();
  }

  /**
   * Fetch trusted inspector metadata independently from runtime discovery.
   * Optional-route failures degrade to absent metadata and never affect the
   * runtime connection state.
   */
  async refreshInspectorMetadata(): Promise<void> {
    const generation = ++this.inspectorMetadataGeneration;
    this.inspectorMetadataAbortController?.abort();
    this.inspectorMetadataAbortController = undefined;

    if (
      !this._inspectorMetadataSupported ||
      !this.inspectorMetadataRefreshReady ||
      !this.runtimeUrl ||
      this._runtimeConnectionStatus !==
        CopilotKitCoreRuntimeConnectionStatus.Connected
    ) {
      this.setInspectorMetadata(undefined);
      return;
    }

    const runtimeUrl = this.runtimeUrl;
    const requestedTransport = this._requestedTransport;
    const resolvedTransport = this._runtimeTransport;
    const headersGeneration = this.inspectorMetadataHeadersGeneration;
    const credentialsGeneration = this.inspectorMetadataCredentialsGeneration;
    const friends = this.core as unknown as CopilotKitCoreFriendsAccess;

    // Resolve before creating the AbortController: a builder failure here
    // must degrade to absent metadata (like any other optional-route
    // failure) without ever leaving a dangling, never-aborted controller.
    // Resolution is synchronous for a record or a sync builder — only await
    // when it's actually async (there's no AbortSignal yet to make this
    // abortable), so a sync source never pays an extra microtask tick here.
    let headers: Record<string, string>;
    try {
      const resolved = friends.resolveHeaders();
      headers = {
        ...(isPromiseLike(resolved) ? await resolved : resolved),
      };
    } catch {
      if (generation === this.inspectorMetadataGeneration) {
        this.setInspectorMetadata(undefined);
      }
      return;
    }
    // A concurrent refresh (e.g. from setHeaders/setCredentials) may have
    // superseded this call while the builder above was pending — without
    // this check, a slower earlier call would still send a request with
    // stale headers and could replace the newer call's AbortController.
    if (generation !== this.inspectorMetadataGeneration) {
      return;
    }
    const credentials = friends.credentials;
    const abortController = new AbortController();
    this.inspectorMetadataAbortController = abortController;

    let timedOut = false;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let rejectForAbort: ((reason: Error) => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectForAbort = reject;
    });
    const handleAbort = () => {
      rejectForAbort?.(new Error("Inspector metadata request aborted"));
    };
    abortController.signal.addEventListener("abort", handleAbort, {
      once: true,
    });
    const timeout = new Promise<never>((_resolve, reject) => {
      timeoutId = setTimeout(() => {
        timedOut = true;
        reject(new Error("Inspector metadata request timed out"));
        abortController.abort();
      }, INSPECTOR_METADATA_REQUEST_TIMEOUT_MS);
    });

    let nextMetadata: InspectorMetadataV1 | undefined;
    try {
      const request = (async () => {
        const response =
          resolvedTransport === "single"
            ? await this.fetchInspectorMetadataSingle({
                runtimeUrl: this.singleEndpointUrlFor(runtimeUrl),
                headers,
                credentials,
                signal: abortController.signal,
              })
            : await this.fetchInspectorMetadataRest({
                runtimeUrl,
                headers,
                credentials,
                signal: abortController.signal,
              });

        if (response.status === 204 || !response.ok) {
          return undefined;
        }
        return parseInspectorMetadataV1(await response.json());
      })();
      nextMetadata = await Promise.race([request, aborted, timeout]);
    } catch {
      nextMetadata = undefined;
    } finally {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
      abortController.signal.removeEventListener("abort", handleAbort);
    }

    if (
      !this.isInspectorMetadataRequestCurrent({
        generation,
        runtimeUrl,
        requestedTransport,
        resolvedTransport,
        headersGeneration,
        credentialsGeneration,
        signal: abortController.signal,
        allowAbortedSignal: timedOut,
      })
    ) {
      return;
    }

    this.inspectorMetadataAbortController = undefined;
    this.setInspectorMetadata(nextMetadata);
  }

  private async fetchInspectorMetadataRest({
    runtimeUrl,
    headers,
    credentials,
    signal,
  }: {
    runtimeUrl: string;
    headers: Record<string, string>;
    credentials: RequestCredentials | undefined;
    signal: AbortSignal;
  }): Promise<Response> {
    return fetch(`${runtimeUrl}/inspector-metadata`, {
      method: "GET",
      headers,
      ...(credentials ? { credentials } : {}),
      signal,
    });
  }

  private async fetchInspectorMetadataSingle({
    runtimeUrl,
    headers,
    credentials,
    signal,
  }: {
    runtimeUrl: string;
    headers: Record<string, string>;
    credentials: RequestCredentials | undefined;
    signal: AbortSignal;
  }): Promise<Response> {
    return fetch(runtimeUrl, {
      method: "POST",
      headers: withJsonContentType(headers),
      body: JSON.stringify({ method: "inspector/metadata" }),
      ...(credentials ? { credentials } : {}),
      signal,
    });
  }

  private isInspectorMetadataRequestCurrent({
    generation,
    runtimeUrl,
    requestedTransport,
    resolvedTransport,
    headersGeneration,
    credentialsGeneration,
    signal,
    allowAbortedSignal = false,
  }: {
    generation: number;
    runtimeUrl: string;
    requestedTransport: CopilotRuntimeTransport;
    resolvedTransport: CopilotRuntimeTransport;
    headersGeneration: number;
    credentialsGeneration: number;
    signal: AbortSignal;
    allowAbortedSignal?: boolean;
  }): boolean {
    return (
      (allowAbortedSignal || !signal.aborted) &&
      generation === this.inspectorMetadataGeneration &&
      runtimeUrl === this.runtimeUrl &&
      requestedTransport === this._requestedTransport &&
      resolvedTransport === this._runtimeTransport &&
      headersGeneration === this.inspectorMetadataHeadersGeneration &&
      credentialsGeneration === this.inspectorMetadataCredentialsGeneration &&
      this._inspectorMetadataSupported &&
      this.inspectorMetadataRefreshReady &&
      this._runtimeConnectionStatus ===
        CopilotKitCoreRuntimeConnectionStatus.Connected
    );
  }

  private invalidateInspectorMetadataConnection(): void {
    this._inspectorMetadataSupported = false;
    this._inspectorLearning = false;
    this.inspectorMetadataRefreshReady = false;
    this.inspectorMetadataConnectionGeneration += 1;
    this.inspectorMetadataGeneration += 1;
    this.inspectorMetadataAbortController?.abort();
    this.inspectorMetadataAbortController = undefined;
    this.setInspectorMetadata(undefined);
  }

  /**
   * Publish one state transition without making refreshes wait on subscribers.
   * Each queued callback closes over its readonly snapshot so reentrant changes
   * cannot replace the value that an older publication is still delivering.
   */
  private setInspectorMetadata(
    inspectorMetadata: InspectorMetadataV1 | undefined,
  ): void {
    if (
      JSON.stringify(this._inspectorMetadata) ===
      JSON.stringify(inspectorMetadata)
    ) {
      return;
    }

    this._inspectorMetadata = inspectorMetadata;
    const snapshot = inspectorMetadata;
    this.inspectorMetadataNotificationQueue =
      this.inspectorMetadataNotificationQueue
        .then(() => this.notifyInspectorMetadataChanged(snapshot))
        .catch((error: unknown) => {
          console.error(
            "Subscriber onInspectorMetadataChanged queue error:",
            error,
          );
        });
  }

  private setRuntimeConnectionStatus(
    status: CopilotKitCoreRuntimeConnectionStatus,
  ): void {
    this._runtimeConnectionStatus = status;
    this.runtimeHealthGeneration += 1;
  }

  private handleRuntimeRequestOutcome(
    outcome: RuntimeRequestOutcome,
    alreadyChecked: () => boolean = () => false,
  ): boolean {
    if (outcome === "aborted" || outcome === "ignored" || this.isDisposed) {
      return false;
    }
    if (outcome === "failed" && alreadyChecked()) {
      return false;
    }
    if (typeof window === "undefined") {
      return false;
    }
    if (!this._runtimeUrl) {
      return false;
    }

    if (outcome === "ok") {
      this.runtimeHealthGeneration += 1;
      if (this.runtimeRecoveryRunning) {
        this.runtimeRecoveryPending = true;
      }
      if (
        this._runtimeConnectionStatus ===
        CopilotKitCoreRuntimeConnectionStatus.Error
      ) {
        void this.recoverRuntimeConnection();
      }
      return false;
    }

    if (
      this._runtimeConnectionStatus !==
      CopilotKitCoreRuntimeConnectionStatus.Connected
    ) {
      return false;
    }
    if (this.runtimeProbeInFlight) {
      return false;
    }
    void this.probeRuntimeReachability();
    return true;
  }

  private async fetchRuntimeInfoWithTimeout(
    abortController: AbortController,
    runtimeUrl = this.runtimeUrl,
    runtimeTransport = this._runtimeTransport,
  ): Promise<RuntimeInfoFetchResult> {
    if (!runtimeUrl) {
      throw new Error("Runtime URL is not set");
    }
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const request = this.fetchRuntimeInfo(
      runtimeUrl,
      runtimeTransport,
      abortController.signal,
    );
    void request.catch(() => {});
    const disposeSignal = this.disposeController.signal;
    let rejectOnAbort: (() => void) | undefined;
    const abortOnDispose = () => abortController.abort();
    try {
      const timedOut = new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(() => {
          // Reject before aborting, so the race reports the timeout and not
          // the abort that the timeout causes.
          reject(
            new Error(
              `Runtime did not answer within ${ɵRUNTIME_PROBE_TIMEOUT_MS}ms`,
            ),
          );
          abortController.abort();
        }, ɵRUNTIME_PROBE_TIMEOUT_MS);
      });
      // Settle at once on abort (a probe abandoned or the core disposed),
      // even when the fetch ignores its signal, so the timeout is cleared.
      const aborted = new Promise<never>((_resolve, reject) => {
        rejectOnAbort = () => reject(new Error("Runtime request aborted"));
        abortController.signal.addEventListener("abort", rejectOnAbort, {
          once: true,
        });
      });
      void aborted.catch(() => {});
      disposeSignal.addEventListener("abort", abortOnDispose, { once: true });
      if (disposeSignal.aborted) abortController.abort();
      return await Promise.race([request, timedOut, aborted]);
    } finally {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
      if (rejectOnAbort) {
        abortController.signal.removeEventListener("abort", rejectOnAbort);
      }
      disposeSignal.removeEventListener("abort", abortOnDispose);
    }
  }

  private async probeRuntimeReachability(): Promise<void> {
    const generation = this.runtimeHealthGeneration;
    const token = ++this.runtimeProbeToken;
    this.runtimeProbeInFlight = true;
    const abortController = new AbortController();
    this.runtimeProbeAbortController = abortController;
    try {
      await this.fetchRuntimeInfoWithTimeout(abortController);
    } catch (error) {
      if (generation !== this.runtimeHealthGeneration) {
        return;
      }
      await this.markRuntimeUnreachable(
        error instanceof Error ? error : new Error(String(error)),
      );
    } finally {
      if (this.runtimeProbeAbortController === abortController) {
        this.runtimeProbeAbortController = undefined;
      }
      if (this.runtimeProbeToken === token) {
        this.runtimeProbeInFlight = false;
      }
    }
  }

  private async markRuntimeUnreachable(error: Error): Promise<void> {
    this.setRuntimeConnectionStatus(
      CopilotKitCoreRuntimeConnectionStatus.Error,
    );
    await this.notifyRuntimeStatusChanged(
      CopilotKitCoreRuntimeConnectionStatus.Error,
    );

    if (isHeaderResolutionError(error)) {
      logger.warn(
        `Could not resolve request headers for the identification request (${this._runtimeUrl}/info). Check the headers builder passed to CopilotKit.`,
      );
      return;
    }

    const runtimeStatus = isRuntimeInfoRequestError(error)
      ? error.runtimeInfoStatus
      : undefined;
    logger.warn(
      runtimeStatus === undefined
        ? `Runtime did not answer the identification request (${this._runtimeUrl}/info): ${error.message}. The runtime appears to be unreachable.`
        : `Runtime answered the identification request with status ${runtimeStatus} (${this._runtimeUrl}/info): ${error.message}. The runtime is reachable but refused the request — check credentials and authorisation before addresses and ports.`,
    );
    await (this.core as unknown as CopilotKitCoreFriendsAccess).emitError({
      error,
      code: CopilotKitCoreErrorCode.RUNTIME_INFO_FETCH_FAILED,
      context: {
        runtimeUrl: this._runtimeUrl,
        reason: runtimeStatus === undefined ? "no-answer" : "answered",
        ...(runtimeStatus === undefined ? {} : { runtimeStatus }),
      },
    });
  }

  private async recoverRuntimeConnection(): Promise<void> {
    if (this.runtimeRecoveryRunning) {
      this.runtimeRecoveryPending = true;
      return;
    }
    this.runtimeRecoveryRunning = true;
    try {
      do {
        this.runtimeRecoveryPending = false;
        await this.updateRuntimeConnection({
          preserveOnFailure: true,
          recovery: true,
        });
      } while (
        this.runtimeRecoveryPending &&
        this._runtimeConnectionStatus !==
          CopilotKitCoreRuntimeConnectionStatus.Connected
      );
    } finally {
      this.runtimeRecoveryRunning = false;
      this.runtimeRecoveryPending = false;
    }
  }

  /**
   * Update runtime connection and fetch remote agents
   */
  private async updateRuntimeConnection(
    options?: RuntimeConnectionOptions,
  ): Promise<void> {
    // Skip fetching on the server (SSR), and after dispose
    if (typeof window === "undefined" || this.isDisposed) {
      return;
    }

    // In-flight guard: if a connection to the same target (runtime url +
    // requested transport) is already running, reuse it instead of starting a
    // second `/info` request. A change to a different target supersedes it. See
    // #5801.
    const key = this.runtimeConnectionKey();
    const inFlight = this._connectionInFlight;
    if (
      inFlight &&
      inFlight.attempt.key === key &&
      this.isCurrentRuntimeConnection(inFlight.attempt)
    ) {
      return inFlight.promise;
    }

    const attempt = {
      key,
      generation: ++this._runtimeConnectionGeneration,
    };
    this._activeRuntimeConnectionAttempt = attempt;
    const promise = this.performRuntimeConnection({
      attempt,
      runtimeUrl: this._runtimeUrl,
      transport: this._runtimeTransport,
      options,
    });
    this._connectionInFlight = { attempt, promise };
    void promise.finally(() => {
      if (this._connectionInFlight?.promise === promise) {
        this._connectionInFlight = undefined;
      }
    });
    return promise;
  }

  /** Return the stable key that scopes connection and entitlement retries. */
  private runtimeConnectionKey(): string {
    // The endpoint URL is part of the identity: a change that only adds or
    // drops the trailing slash targets a different single-route endpoint.
    return `${this._runtimeEndpointUrl ?? this._runtimeUrl ?? ""}::${this._requestedTransport}`;
  }

  /** Return whether a proxy still targets this Runtime connection. */
  private canReuseRuntimeAgent(
    agent: ProxiedCopilotRuntimeAgent,
    runtimeUrl: string | undefined,
    transport: CopilotRuntimeTransport,
  ): boolean {
    if (!runtimeUrl) {
      return false;
    }
    const connection = this.remoteAgentConnections.get(agent);
    return (
      connection?.runtimeUrl === runtimeUrl.replace(/\/$/, "") &&
      connection.endpointUrl === this._runtimeEndpointUrl &&
      connection.transport === transport
    );
  }

  /** Return whether an async attempt still owns the active Runtime state. */
  private isCurrentRuntimeConnection(
    attempt: RuntimeConnectionAttempt,
  ): boolean {
    return (
      this._activeRuntimeConnectionAttempt?.generation === attempt.generation &&
      this.runtimeConnectionKey() === attempt.key
    );
  }

  /** Cancel a pending entitlement retry and allow a new target to retry. */
  private resetRuntimeEntitlementRetry(): void {
    if (this._runtimeEntitlementRetryTimer !== undefined) {
      clearTimeout(this._runtimeEntitlementRetryTimer);
      this._runtimeEntitlementRetryTimer = undefined;
    }
    this._runtimeEntitlementRetryAttemptedKey = undefined;
    this._runtimeEntitlementRetryPendingKey = undefined;
  }

  /** Schedule one retry after Runtime's short failed-entitlement cache. */
  private updateRuntimeEntitlementRetry(
    runtimeEntitlements: RuntimeEntitlementResponse | undefined,
    attempt: RuntimeConnectionAttempt,
  ): void {
    if (!this.isCurrentRuntimeConnection(attempt)) {
      return;
    }
    const { key } = attempt;
    if (
      runtimeEntitlements?.status === "ready" ||
      runtimeEntitlements?.error.retryable !== true
    ) {
      this.resetRuntimeEntitlementRetry();
      return;
    }
    if (this._runtimeEntitlementRetryTimer !== undefined) {
      return;
    }
    if (this._runtimeEntitlementRetryAttemptedKey === key) {
      this._runtimeEntitlementRetryPendingKey = undefined;
      return;
    }

    this._runtimeEntitlementRetryAttemptedKey = key;
    this._runtimeEntitlementRetryPendingKey = key;
    if (this.isDisposed) return;
    this._runtimeEntitlementRetryTimer = setTimeout(() => {
      this._runtimeEntitlementRetryTimer = undefined;
      void this.executeRuntimeEntitlementRetry(attempt).catch(
        (error: unknown) => {
          const message =
            error instanceof Error ? error.message : JSON.stringify(error);
          logger.warn(
            `Failed to retry runtime info (${this.runtimeUrl}/info): ${message}`,
          );
        },
      );
    }, RUNTIME_ENTITLEMENT_RETRY_DELAY_MS);
  }

  /** Start the bounded retry after the original connection has settled. */
  private async executeRuntimeEntitlementRetry(
    attempt: RuntimeConnectionAttempt,
  ): Promise<void> {
    const inFlight = this._connectionInFlight;
    if (inFlight?.attempt.generation === attempt.generation) {
      await inFlight.promise;
    }
    if (!this._runtimeUrl || !this.isCurrentRuntimeConnection(attempt)) {
      return;
    }
    await this.updateRuntimeConnection();
  }

  private async performRuntimeConnection({
    attempt,
    runtimeUrl,
    transport,
    options,
  }: {
    attempt: RuntimeConnectionAttempt;
    runtimeUrl: string | undefined;
    transport: CopilotRuntimeTransport;
    options?: RuntimeConnectionOptions;
  }): Promise<void> {
    const { key } = attempt;
    if (!runtimeUrl) {
      this.invalidateInspectorMetadataConnection();
      this.setRuntimeConnectionStatus(
        CopilotKitCoreRuntimeConnectionStatus.Disconnected,
      );
      this._runtimeVersion = undefined;
      this._audioFileTranscriptionEnabled = false;
      this._runtimeMode = RUNTIME_MODE_SSE;
      this._intelligence = undefined;
      this._threadEndpoints = undefined;
      this._singleRouteResourceOperations = false;
      this._suggestions = undefined;
      this._inspectorLearning = false;
      this._generativeUIEnabled = false;
      this._generativeUIAgents = undefined;
      this._openGenerativeUIEnabled = false;
      this._licenseStatus = undefined;
      this._runtimeEntitlements = undefined;
      this.remoteAgents = {};
      this._agents = this.localAgents;

      await this.notifyRuntimeStatusChanged(
        CopilotKitCoreRuntimeConnectionStatus.Disconnected,
      );
      if (!this.isCurrentRuntimeConnection(attempt)) {
        return;
      }
      await this.notifyAgentsChanged();
      return;
    }

    const inspectorMetadataConnectionGeneration =
      this.inspectorMetadataConnectionGeneration;

    this.setRuntimeConnectionStatus(
      CopilotKitCoreRuntimeConnectionStatus.Connecting,
    );
    const runtimeHealthGeneration = this.runtimeHealthGeneration;
    await this.notifyRuntimeStatusChanged(
      CopilotKitCoreRuntimeConnectionStatus.Connecting,
    );
    if (!this.isCurrentRuntimeConnection(attempt)) {
      return;
    }

    try {
      if (
        inspectorMetadataConnectionGeneration !==
        this.inspectorMetadataConnectionGeneration
      ) {
        return;
      }
      const { runtimeInfo: runtimeInfoResponse, resolvedTransport } =
        options?.recovery
          ? await this.fetchRuntimeInfoWithTimeout(
              new AbortController(),
              runtimeUrl,
              transport,
            )
          : await this.fetchRuntimeInfo(runtimeUrl, transport);
      if (
        !this.isCurrentRuntimeConnection(attempt) ||
        inspectorMetadataConnectionGeneration !==
          this.inspectorMetadataConnectionGeneration
      ) {
        return;
      }

      this._runtimeTransport = resolvedTransport;
      const { version, ...runtimeInfo } = runtimeInfoResponse;

      const credentials = (this.core as unknown as CopilotKitCoreFriendsAccess)
        .credentials;
      const rawDebug = (this.core as unknown as CopilotKitCoreFriendsAccess)
        .debug;
      const agents: Record<string, AbstractAgent> = Object.fromEntries(
        Object.entries(runtimeInfo.agents).map(
          ([id, { name, description, capabilities }]) => {
            // Preserve a live proxy only when its baked request routes still
            // match this connection. A new Runtime URL or resolved transport
            // needs a new proxy so agent traffic cannot keep using the old
            // target.
            const existing = Object.prototype.hasOwnProperty.call(
              this.remoteAgents,
              id,
            )
              ? this.remoteAgents[id]
              : undefined;
            if (
              existing instanceof ProxiedCopilotRuntimeAgent &&
              this.canReuseRuntimeAgent(
                existing,
                runtimeUrl,
                this._runtimeTransport,
              )
            ) {
              existing.name = name || id;
              this.applyHeadersToAgent(existing);
              this.applyCredentialsToAgent(existing);
              this.applyMessageFilterToAgent(existing);
              this.applyRuntimeFetchToAgent(existing);
              this.applyRuntimeModeToAgent(existing, runtimeInfoResponse);
              return [id, existing];
            }
            const agent = new ProxiedCopilotRuntimeAgent({
              runtimeUrl: this._runtimeEndpointUrl ?? runtimeUrl,
              agentId: id, // Runtime agents always have their ID set correctly
              name: name || id,
              description: description,
              transport: this._runtimeTransport,
              credentials,
              runtimeMode: runtimeInfoResponse.mode ?? RUNTIME_MODE_SSE,
              intelligence: runtimeInfoResponse.intelligence,
              capabilities,
              debug: rawDebug ? resolveDebugConfig(rawDebug) : undefined,
              messageFilter: (
                this.core as unknown as CopilotKitCoreFriendsAccess
              ).messageFilter,
            });
            this.applyHeadersToAgent(agent);
            this.applyRuntimeFetchToAgent(agent);
            this.mintedThreadIds.set(agent, agent.threadId);
            if (options?.preserveOnFailure === true && existing) {
              agent.threadId = existing.threadId;
              agent.setState(existing.state);
              agent.setMessages([...existing.messages]);
            }
            this.remoteAgentConnections.set(agent, {
              runtimeUrl,
              endpointUrl: this._runtimeEndpointUrl,
              transport: this._runtimeTransport,
            });
            return [id, agent];
          },
        ),
      );

      this.remoteAgents = options?.recovery
        ? this.reconcileRecoveredAgents(agents)
        : agents;
      this._agents = { ...this.localAgents, ...this.remoteAgents };
      this.setRuntimeConnectionStatus(
        CopilotKitCoreRuntimeConnectionStatus.Connected,
      );
      this._runtimeVersion = version;
      this._audioFileTranscriptionEnabled =
        runtimeInfoResponse.audioFileTranscriptionEnabled ?? false;
      this._runtimeMode = runtimeInfoResponse.mode ?? RUNTIME_MODE_SSE;
      this._intelligence = runtimeInfoResponse.intelligence;
      this._singleRouteResourceOperations =
        resolvedTransport === "single" &&
        runtimeInfoResponse.singleRoute?.resourceOperations === true;
      this._threadEndpoints = this._singleRouteResourceOperations
        ? runtimeInfoResponse.singleRoute?.threadEndpoints
        : runtimeInfoResponse.threadEndpoints;
      this._suggestions = runtimeInfoResponse.suggestions;
      this._inspectorLearning = runtimeInfoResponse.inspectorLearning === true;
      this._inspectorMetadataSupported =
        runtimeInfoResponse.inspectorMetadata === true;
      this.inspectorMetadataRefreshReady = false;
      if (!this._inspectorMetadataSupported) {
        this.setInspectorMetadata(undefined);
      }
      const generativeUIInfo = runtimeInfoResponse.generativeUI;
      this._generativeUIEnabled = generativeUIInfo?.enabled ?? false;
      this._generativeUIAgents = generativeUIInfo?.enabled
        ? generativeUIInfo.agents
        : undefined;
      this._openGenerativeUIEnabled =
        runtimeInfoResponse.openGenerativeUIEnabled ?? false;
      this._licenseStatus = runtimeInfoResponse.licenseStatus;
      this._runtimeEntitlements = runtimeInfoResponse.runtimeEntitlements;
      this.updateRuntimeEntitlementRetry(
        runtimeInfoResponse.runtimeEntitlements,
        attempt,
      );
      this._telemetryDisabled = runtimeInfoResponse.telemetryDisabled ?? false;

      await this.notifyRuntimeStatusChanged(
        CopilotKitCoreRuntimeConnectionStatus.Connected,
      );
      if (!this.isCurrentRuntimeConnection(attempt)) {
        return;
      }
      await this.notifyAgentsChanged();
      if (isCopilotKit1RuntimeInfo(runtimeInfoResponse)) {
        await this.reportCopilotKit1Runtime(runtimeUrl);
      }
      if (
        inspectorMetadataConnectionGeneration !==
          this.inspectorMetadataConnectionGeneration ||
        this._runtimeConnectionStatus !==
          CopilotKitCoreRuntimeConnectionStatus.Connected
      ) {
        return;
      }
      this.inspectorMetadataRefreshReady = true;
      if (this._inspectorMetadataSupported) {
        void this.refreshInspectorMetadata();
      }
    } catch (error) {
      if (
        !this.isCurrentRuntimeConnection(attempt) ||
        inspectorMetadataConnectionGeneration !==
          this.inspectorMetadataConnectionGeneration
      ) {
        return;
      }
      const boundedEntitlementRetryFailed =
        this._runtimeEntitlementRetryTimer === undefined &&
        this._runtimeEntitlementRetryAttemptedKey === key &&
        this._runtimeEntitlementRetryPendingKey === key;
      if (boundedEntitlementRetryFailed) {
        this._runtimeEntitlementRetryPendingKey = undefined;
      }
      if (options?.preserveOnFailure) {
        if (
          options?.recovery &&
          runtimeHealthGeneration !== this.runtimeHealthGeneration
        ) {
          return;
        }
        this.setRuntimeConnectionStatus(
          CopilotKitCoreRuntimeConnectionStatus.Error,
        );
        await this.notifyRuntimeStatusChanged(
          CopilotKitCoreRuntimeConnectionStatus.Error,
        );
      } else {
        this.invalidateInspectorMetadataConnection();
        this.setRuntimeConnectionStatus(
          CopilotKitCoreRuntimeConnectionStatus.Error,
        );
        this._runtimeVersion = undefined;
        this._audioFileTranscriptionEnabled = false;
        this._runtimeMode = RUNTIME_MODE_SSE;
        this._intelligence = undefined;
        this._threadEndpoints = undefined;
        this._singleRouteResourceOperations = false;
        this._suggestions = undefined;
        this._inspectorLearning = false;
        this._generativeUIEnabled = false;
        this._generativeUIAgents = undefined;
        this._openGenerativeUIEnabled = false;
        // A failed bounded retry must settle the authority that caused it. Keep
        // that retryable result so consumers can distinguish terminal denial
        // from the initial loading window. Other connection failures still
        // clear stale Runtime authority.
        if (!boundedEntitlementRetryFailed) {
          this._licenseStatus = undefined;
          this._runtimeEntitlements = undefined;
        }
        this.remoteAgents = {};
        this._agents = this.localAgents;

        await this.notifyRuntimeStatusChanged(
          CopilotKitCoreRuntimeConnectionStatus.Error,
        );
        await this.notifyAgentsChanged();
      }

      const message =
        error instanceof Error ? error.message : JSON.stringify(error);
      logger.warn(
        `Failed to load runtime info (${runtimeUrl}/info): ${message}`,
      );
      const runtimeError =
        error instanceof Error ? error : new Error(String(error));
      await this.coreFriends.emitError({
        error: runtimeError,
        code: CopilotKitCoreErrorCode.RUNTIME_INFO_FETCH_FAILED,
        context: {
          runtimeUrl,
        },
      });
    }
  }

  /** The core's internal API, for the `/info` error reports. */
  private get coreFriends(): CopilotKitCoreFriendsAccess {
    return this.core as unknown as CopilotKitCoreFriendsAccess;
  }

  /**
   * A 1.x runtime sends A2UI v0.9 surfaces, which this client cannot render,
   * so generative UI stays off. Say so, instead of leaving it off silently.
   */
  private async reportCopilotKit1Runtime(runtimeUrl: string): Promise<void> {
    const message =
      `The runtime at ${runtimeUrl} is CopilotKit 1.x, and this client is ` +
      "CopilotKit 2.0, so generative UI is off. Upgrade the runtime to 2.0 " +
      "(npm install @copilotkit/runtime@next). See " +
      "https://docs.copilotkit.ai/v2/migrate/v2";
    logger.warn(message);
    await this.coreFriends.emitError({
      error: new Error(message),
      code: CopilotKitCoreErrorCode.RUNTIME_VERSION_MISMATCH,
      context: { runtimeUrl, runtimeMajorVersion: 1 },
    });
  }

  private async fetchRuntimeInfo(
    runtimeUrl: string,
    runtimeTransport: CopilotRuntimeTransport,
    signal?: AbortSignal,
  ): Promise<RuntimeInfoFetchResult> {
    const friends = this.core as unknown as CopilotKitCoreFriendsAccess;
    const credentials = friends.credentials;
    // Resolution is synchronous for a record or a sync builder — only await
    // when it's actually async, so a sync source never pays an extra
    // microtask tick here.
    const resolved = friends.resolveHeaders();
    const resolvedHeaders = isPromiseLike(resolved)
      ? await abortable(resolved, signal)
      : resolved;
    const headers: Record<string, string> = {
      ...resolvedHeaders,
    };

    if (runtimeTransport === "single") {
      return {
        runtimeInfo: await this.fetchRuntimeInfoSingle(
          this.singleEndpointUrlFor(runtimeUrl),
          headers,
          credentials,
          signal,
        ),
        resolvedTransport: "single",
      };
    }

    if (runtimeTransport === "auto") {
      return this.fetchRuntimeInfoAutoDetect(
        runtimeUrl,
        headers,
        credentials,
        signal,
      );
    }

    // REST transport
    const response = await fetch(`${runtimeUrl}/info`, {
      headers,
      ...(credentials ? { credentials } : {}),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      throw await runtimeInfoError(response);
    }
    return {
      runtimeInfo: (await response.json()) as RuntimeInfo,
      resolvedTransport: "rest",
    };
  }

  /**
   * The URL a single-route request targets: the runtime URL as the caller
   * supplied it. `runtimeUrl` is the slash-stripped form used for path joins;
   * a trailing slash can select a different proxy location, so the endpoint
   * itself keeps it.
   */
  private singleEndpointUrlFor(runtimeUrl: string): string {
    return this._runtimeEndpointUrl !== undefined &&
      this._runtimeUrl === runtimeUrl
      ? this._runtimeEndpointUrl
      : runtimeUrl;
  }

  private async fetchRuntimeInfoSingle(
    runtimeUrl: string,
    headers: Record<string, string>,
    credentials: RequestCredentials | undefined,
    signal?: AbortSignal,
  ): Promise<RuntimeInfo> {
    const response = await fetch(runtimeUrl, {
      method: "POST",
      headers: withJsonContentType(headers),
      body: JSON.stringify({ method: "info" }),
      ...(credentials ? { credentials } : {}),
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) {
      throw await runtimeInfoError(response);
    }
    return (await response.json()) as RuntimeInfo;
  }

  /**
   * Auto-detect transport by trying REST first, then falling back to single-endpoint.
   * The caller commits the detected transport only after confirming this
   * connection attempt is still current.
   */
  private async fetchRuntimeInfoAutoDetect(
    runtimeUrl: string,
    headers: Record<string, string>,
    credentials: RequestCredentials | undefined,
    signal?: AbortSignal,
  ): Promise<RuntimeInfoFetchResult> {
    // Try REST first (GET /info)
    try {
      const response = await fetch(`${runtimeUrl}/info`, {
        headers: { ...headers },
        ...(credentials ? { credentials } : {}),
        ...(signal ? { signal } : {}),
      });
      // Only treat a successful (2xx) response as a valid REST runtime.
      // 404/405 means the endpoint doesn't exist; other non-2xx errors
      // (500, 403, etc.) should also fall through to single-endpoint.
      if (response.status >= 200 && response.status < 300) {
        return {
          runtimeInfo: (await response.json()) as RuntimeInfo,
          resolvedTransport: "rest",
        };
      }
      // Non-2xx — try single-endpoint below
    } catch {
      // REST failed (network error, etc.) — fall through to single-endpoint attempt
    }

    const runtimeInfo = await this.fetchRuntimeInfoSingle(
      this.singleEndpointUrlFor(runtimeUrl),
      { ...headers },
      credentials,
      signal,
    );
    return { runtimeInfo, resolvedTransport: "single" };
  }

  /**
   * Assign agent IDs to a record of agents
   */
  private assignAgentIds(
    agents: Record<string, AbstractAgent>,
  ): Record<string, AbstractAgent> {
    Object.entries(agents).forEach(([id, agent]) => {
      if (agent) {
        this.validateAndAssignAgentId(id, agent);
      }
    });
    return agents;
  }

  /**
   * Validate and assign an agent ID
   */
  private validateAndAssignAgentId(
    registrationId: string,
    agent: AbstractAgent,
  ): void {
    if (agent.agentId && agent.agentId !== registrationId) {
      throw new Error(
        `Agent registration mismatch: Agent with ID "${agent.agentId}" cannot be registered under key "${registrationId}". ` +
          `The agent ID must match the registration key or be undefined.`,
      );
    }
    if (!agent.agentId) {
      agent.agentId = registrationId;
    }
  }

  /**
   * Notify subscribers of runtime status changes
   */
  private async notifyRuntimeStatusChanged(
    status: CopilotKitCoreRuntimeConnectionStatus,
  ): Promise<void> {
    await (
      this.core as unknown as CopilotKitCoreFriendsAccess
    ).notifySubscribers(
      (subscriber) =>
        subscriber.onRuntimeConnectionStatusChanged?.({
          copilotkit: this.core,
          status,
        }),
      "Error in CopilotKitCore subscriber (onRuntimeConnectionStatusChanged):",
    );
  }

  /**
   * Notify subscribers of agent changes
   */
  private async notifyAgentsChanged(): Promise<void> {
    this.agentsPublished = true;
    await (
      this.core as unknown as CopilotKitCoreFriendsAccess
    ).notifySubscribers(
      (subscriber) =>
        subscriber.onAgentsChanged?.({
          copilotkit: this.core,
          agents: this._agents,
        }),
      "Subscriber onAgentsChanged error:",
    );
  }

  private async notifyInspectorMetadataChanged(
    inspectorMetadata: InspectorMetadataV1 | undefined,
  ): Promise<void> {
    await (
      this.core as unknown as CopilotKitCoreFriendsAccess
    ).notifySubscribers(
      (subscriber) =>
        subscriber.onInspectorMetadataChanged?.({
          copilotkit: this.core,
          inspectorMetadata,
        }),
      "Subscriber onInspectorMetadataChanged error:",
    );
  }
}

/**
 * A 1.x runtime always sends `a2uiEnabled` (and `a2ui` when it is on) in
 * `/info`, and never `generativeUI`. A 2.0 runtime always sends
 * `generativeUI`.
 */
function isCopilotKit1RuntimeInfo(info: object): boolean {
  return !("generativeUI" in info) && ("a2uiEnabled" in info || "a2ui" in info);
}
