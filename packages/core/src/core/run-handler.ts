import type {
  AbstractAgent,
  AgentSubscriber,
  Message,
  RunAgentResult,
  ResumeEntry,
  Tool,
  ToolCall,
  ContentPart,
} from "@ag-ui/client";
import {
  randomUUID,
  logger,
  THREAD_ALREADY_RUNNING_ERROR_CODE,
} from "@copilotkit/shared";
import type { CopilotKitCore, CopilotKitCoreFriendsAccess } from "./core";
import { CopilotKitCoreErrorCode } from "./core";
import { AgentThreadLockedError } from "../intelligence-agent";
import type { FrontendTool } from "../types";
import { isAbortError } from "../utils/abort-error";
import { ɵgetConnectRunErrorPhase } from "../utils/connect-replay";
import type { CopilotKitCoreContinuationHandoff } from "./state-manager";
import {
  isForwardedToClientPlaceholder,
  toToolResultContent,
} from "./tool-result-content";
import { createToolSchema } from "./tool-schema";
import { ɵresetAgentThreadBaseline } from "./thread-baseline";
import {
  ɵgetAgentInterruptState,
  ɵclearAgentInterruptState,
} from "../interrupt-state";
import { WebMCPRegistry } from "./webmcp";

/**
 * Live approvals cancelled by stopping their own run, keyed by the handler's
 * signal. The value reports whether that stop is still current: no reconnect
 * has started and the thread is unchanged, so nothing will restore the call.
 *
 * Kept here rather than in `AbortSignal.reason`: React Native's global
 * `AbortController` is the `abort-controller@3` polyfill, whose `abort()`
 * takes no reason and whose signals never expose one.
 */
const liveHITLStops = new WeakMap<AbortSignal, () => boolean>();

/**
 * Edits `agent.messages` by replacing the array instead of changing it in
 * place. The current array may be the one the agent emitted with its last
 * update, which subscribers and stored snapshots still hold. Like the in-place
 * edit it replaces, this notifies no subscriber.
 */
function editAgentMessages(
  agent: AbstractAgent,
  edit: (messages: Message[]) => void,
): void {
  const messages = [...agent.messages];
  edit(messages);
  agent.messages = messages;
}

// Explicitly stopping a live approval must retain its error result. History
// restoration and thread-switch cancellation instead discard the old result.
/**
 * The message a failed tool call reports. An error thrown with an empty
 * message still means the call failed, so it gets a fallback rather than an
 * empty string, which everything downstream reads as success.
 */
function toolFailureMessage(error: Error): string {
  return error.message || "Tool call failed";
}

function discardAbortedResult(
  signal: AbortSignal | undefined,
  discardOnAbort: boolean,
  errorMessage?: string,
): boolean {
  return !!(
    discardOnAbort &&
    signal?.aborted &&
    !(liveHITLStops.get(signal)?.() && errorMessage)
  );
}

export interface CopilotKitCoreRunAgentParams {
  agent: AbstractAgent;
  forwardedProps?: Record<string, unknown>;
  /**
   * Optional caller-supplied run identifier forwarded to the underlying AG-UI
   * agent. When omitted, the agent creates one.
   */
  runId?: string;
  /**
   * Per-interrupt responses addressing every open AG-UI interrupt from the
   * previous run. Forwarded to the agent as the standard `resume` array.
   */
  resume?: ResumeEntry[];
}

export interface CopilotKitCoreConnectAgentParams {
  agent: AbstractAgent;
}

export interface CopilotKitCoreGetToolParams {
  toolName: string;
  agentId?: string;
}

/**
 * Parameters for programmatic tool execution via `copilotkit.runTool()`.
 */
export interface CopilotKitCoreRunToolParams {
  /** Name of the registered frontend tool to execute. */
  name: string;
  /** Optional agent ID. If omitted, uses the default agent lookup. */
  agentId?: string;
  /** Parameters to pass to the tool handler. */
  parameters?: Record<string, unknown>;
  /**
   * Whether to trigger an LLM follow-up after tool execution.
   * - `false` (default): execute tool, add messages to history, done.
   * - `"generate"`: after execution, trigger another agent run so the LLM responds to the tool result.
   * - Any other string: add a user message with this text, then trigger another agent run.
   */
  followUp?: string | false;
}

/**
 * Result of programmatic tool execution via `copilotkit.runTool()`.
 */
export interface CopilotKitCoreRunToolResult {
  /** The unique ID of the tool call. */
  toolCallId: string;
  /** The stringified result from the tool handler. */
  result: string;
  /** Error message if the handler failed. */
  error?: string;
}

/**
 * Internal result from the shared tool handler execution logic.
 */
interface ExecuteToolHandlerResult {
  /** The tool message content: a string, or content parts from the handler. */
  content: string | ContentPart[];
  /** The string form of `content`, for surfaces typed as `result: string`. */
  result: string;
  error?: string;
  isArgumentError: boolean;
}

/**
 * A registered A2UI catalog component, as exposed to the inspector via
 * `CopilotKitCore.catalogComponents`. `schema` is an opaque JSON-schema-ish
 * value (the built catalog's Zod schema or a serialized form); the inspector
 * treats it as unknown. `description` is optional because the built
 * `ComponentApi` does not carry descriptions.
 */
export interface CopilotKitCoreCatalogComponent {
  name: string;
  description?: string;
  schema: unknown;
}

/** How many recent runs keep their request ID for a later approval resume. */
const MAX_REMEMBERED_REQUEST_IDS = 100;

/**
 * Absolute safety cap on the depth of recursive follow-up runs triggered by
 * `processAgentResult`. Without this, any scenario that keeps
 * `needsFollowUp = true` (e.g. the LLM repeatedly calling the same tool, a
 * backend that errors after receiving tool results, or input processors that
 * reprocess tool messages) would loop indefinitely, silently consuming API
 * quota and potentially DOS'ing the backend.
 *
 * The cap is deliberately high so that legitimate multi-step agent workflows
 * (search → fill form → confirm → update → send email, etc.) are never
 * affected; it only trips on runaway recursion.
 */
const MAX_FOLLOW_UP_DEPTH = 100;

/** One `addTool` call. Its identity is what the unregister function removes. */
interface HookToolRegistration {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tool: FrontendTool<any>;
}

/**
 * Name of the catch-all frontend tool. A tool registered under this name
 * handles any tool call that has no exact match (see `executeWildcardTool`),
 * and is never advertised to the agent.
 */
const WILDCARD_TOOL_NAME = "*";

/**
 * Handles agent execution, tool calling, and agent connectivity for CopilotKitCore.
 * Manages the complete lifecycle of agent runs including tool execution and follow-ups.
 */
export class RunHandler {
  /**
   * Tools owned by the framework provider, replaced wholesale by
   * {@link initialize} and {@link setTools} whenever the provider re-syncs its
   * props or runtime feature flags.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private _propTools: FrontendTool<any>[] = [];

  /**
   * Tools registered imperatively via {@link addTool} — `useFrontendTool`,
   * `useHumanInTheLoop`, and direct `core.addTool()` callers. Held separately
   * from {@link _propTools} so a provider re-sync cannot wipe them: they shared
   * one array before, so the `/info` response flipping `openGenerativeUI` (or
   * any other provider-prop change) silently dropped every hook-registered
   * tool (#4952). Key = `capabilityKey(name, agentId)`.
   *
   * Each key holds a stack of registrations. The last one is the active tool;
   * removing it (via the function `addTool` returns) brings back the one
   * below, and an empty stack lets the provider tool of that key show again.
   * A registration is its own object, so removing one never removes another
   * registration of the same tool object.
   */
  private _hookTools: Map<string, HookToolRegistration[]> = new Map();

  /**
   * Memoized merge of both buckets, invalidated on every registry write.
   *
   * This is about identity, not speed: `tools` is public and used to return the
   * same array instance until something mutated the registry, so consumers can
   * hold it or use it as an effect dependency. Rebuilding the merge on every
   * read would hand out a new array each time.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private _cachedMergedTools: FrontendTool<any>[] | null = null;

  /**
   * The full list of A2UI catalog components registered by the provider.
   * Order is preserved for display in the inspector.
   */
  private _catalogComponents: CopilotKitCoreCatalogComponent[] = [];

  /**
   * Names of catalog components the caller has explicitly disabled. A name
   * absent from this set is enabled (default). Survives re-registration so a
   * catalog identity change does not silently re-enable a disabled component.
   */
  private _disabledCatalogComponents: Set<string> = new Set();

  /**
   * Keys of frontend tools explicitly disabled at runtime via the Inspector's
   * Capabilities tool (`setToolEnabled`). Kept independently of each tool's own
   * `available` flag so a hook re-registering the tool (which resets
   * `available`) does not clobber the override. Key = `capabilityKey(name, agentId)`.
   */
  private _disabledToolKeys = new Set<string>();

  /**
   * Registry keys already reported by {@link warnOnMissingToolParameters}.
   * Development only, and per instance rather than per module so tests and
   * multiple cores stay independent. Deliberately NOT cleared by
   * {@link removeTool}: `useFrontendTool` tears down and re-registers on every
   * dependency change, so clearing it would turn one warning into one per
   * render. Key = `capabilityKey(name, agentId)`.
   */
  private _warnedMissingToolParameters = new Set<string>();

  /**
   * Abort controllers of each agent's in-flight run chains (a run plus its
   * recursive follow-ups), recording whether a chain, including its tool
   * execution, was aborted via `stopAgent()` or `agent.abortRun()`. Every run
   * that is not a follow-up gets a fresh controller, so a run started after
   * Stop is not born aborted while the stopped chain is still settling. Keyed
   * by agent so that stopping one agent never cancels another agent's run on
   * the same core.
   */
  private _runAbortControllers = new WeakMap<
    AbstractAgent,
    Set<AbortController>
  >();

  /**
   * Per-agent `runAgent` depth (in-flight runs plus their recursive
   * follow-ups), so that the `agent.abortRun()` intercept is installed while
   * any of the agent's runs is in flight and removed once none is, and so
   * that runaway follow-up chains trip `MAX_FOLLOW_UP_DEPTH`.
   */
  private _runDepths = new WeakMap<AbstractAgent, number>();

  /**
   * Agents with at least one run in flight (depth above 0), so
   * {@link dispose} can stop them. Removed when the last run ends.
   */
  private _runningAgents = new Set<AbstractAgent>();

  /** Set by {@link dispose}. Stops WebMCP from registering tools again. */
  private _disposed = false;

  /**
   * Each agent's own `abortRun`, saved while RunHandler's intercept is
   * installed. Restored only once none of the agent's runs is in flight, so an
   * overlapping run keeps the intercept after an earlier run finishes.
   */
  private _originalAbortRuns = new WeakMap<AbstractAgent, () => void>();

  /**
   * The request each agent's in-flight run belongs to. Its follow-up runs
   * send the same ID, so Intelligence counts the chain as one request.
   */
  private _activeRequestIds = new WeakMap<AbstractAgent, string>();

  /**
   * Request IDs of recent logical runs, so an approval that resumes a paused
   * run sends the ID of the request that paused. Oldest entries go first.
   */
  private _requestIdByRun = new Map<string, string>();

  /**
   * Keeps tools that opt in via `webmcp` registered on the page's WebMCP model
   * context (`document.modelContext`), in addition to the normal agent
   * registration. Reconciled on every tool registry mutation.
   */
  private _webmcpRegistry = new WebMCPRegistry();

  /**
   * Whether this core keeps its tools registered with WebMCP. While stopped,
   * every registration is released and registry changes register nothing.
   */
  private _webmcpStarted = true;

  /**
   * Whether tools that do not set `webmcp` themselves are registered with
   * WebMCP. See `CopilotKitCoreConfig.defaultWebMCPTools`.
   */
  private _defaultWebMCPTools = false;

  /**
   * Tracks the threadId of the most recent `connectAgent` call so we
   * can distinguish a fresh thread restore (different threadId than
   * last time — chat is rebuilding state from scratch, must clear
   * messages/state and ask the gateway for a full replay) from a
   * same-thread churn re-connect (effect-dep churn or transient
   * disconnect — local messages/state are still meaningful, must
   * preserve them and let the gateway resume from
   * `lastSeenEventId`).
   *
   * Tyler's bug fired because every `connectAgent` was treated as a
   * fresh restore, which forced the gateway to replay the full
   * thread history on every churn re-connect and amplified the
   * downstream churn into duplicate `cpki_event_id` rows in the
   * inspector and intermittent "Message not found" toasts.
   */
  private _lastConnectedThreadIdsByAgent = new Map<string, string | null>();
  private _lastActiveThreadIdsByAgent = new Map<string, string | null>();
  private _anonymousAgentIds = new WeakMap<AbstractAgent, string>();
  private _nextAnonymousAgentId = 0;

  /** Prevent reconnects from starting an interaction already executing locally. */
  private _executingToolCalls = new WeakMap<AbstractAgent, Set<string>>();

  /**
   * Ids of the tool calls whose handler runs now, across every agent. Each
   * change makes a new set, so callers can compare snapshots by identity.
   */
  private _executingToolCallIds: ReadonlySet<string> = new Set();

  private _connectionGenerations = new WeakMap<AbstractAgent, object>();
  private _runGenerations = new WeakMap<AbstractAgent, object>();

  // A Map, not a WeakMap, so `dispose` can reach every agent's interactions.
  // Entries are deleted when their interactions settle or are aborted.
  private _interactionAbortControllers = new Map<
    AbstractAgent,
    {
      threadId: string | null;
      controllers: Set<AbortController>;
    }
  >();

  /**
   * Live human-in-the-loop calls, keyed by the `capabilityKey` of the tool
   * that runs them. Each value aborts its call the way an explicit stop does.
   * When no tool with that key is registered any more, the call is aborted, so
   * its wait rejects instead of holding the run open forever.
   */
  private _liveHITLCalls = new Map<string, Set<() => void>>();
  private _orphanedHITLCheckScheduled = false;

  constructor(private core: CopilotKitCore) {}

  /**
   * Abort the current run. Called by `CopilotKitCore.stopAgent()` to signal
   * that in-flight tool handlers should stop and `processAgentResult` should
   * not start a follow-up run.
   */
  abortCurrentRun(agent: AbstractAgent): void {
    this.abortAgentRuns(agent);
    const replay = this._interactionAbortControllers.get(agent);
    if (replay) {
      for (const controller of replay.controllers) controller.abort();
      this._interactionAbortControllers.delete(agent);
      // Cancellation is cooperative: an old handler may never settle. Let a
      // reconnect restore it without waiting for its execution marker to clear.
      this._executingToolCalls.delete(agent);
    }
  }

  /**
   * Stop every run chain and tool interaction this handler tracks, and every
   * agent in `agents` that reports a run in flight, the same way `stopAgent`
   * does. Then unregister all WebMCP tools. Called by `CopilotKitCore.dispose`.
   */
  dispose(agents: Iterable<AbstractAgent>): void {
    this._disposed = true;
    const candidates = new Set([
      ...agents,
      ...this._runningAgents,
      ...this._interactionAbortControllers.keys(),
    ]);
    for (const agent of candidates) {
      const hasActiveRun = agent.isRunning || this._runningAgents.has(agent);
      try {
        this.abortCurrentRun(agent);
        if (hasActiveRun) agent.abortRun();
      } catch (error) {
        logger.error(
          `Failed to stop agent '${agent.agentId ?? "(unknown agent)"}' on dispose:`,
          error,
        );
      }
    }
    this._webmcpRegistry.sync(new Map());
  }

  private abortAgentRuns(agent: AbstractAgent): void {
    for (const controller of this._runAbortControllers.get(agent) ?? []) {
      controller.abort();
    }
  }

  /** Signal of the agent's most recently started in-flight run, if any. */
  private latestRunSignal(agent: AbstractAgent): AbortSignal | undefined {
    let latest: AbortController | undefined;
    for (const controller of this._runAbortControllers.get(agent) ?? []) {
      latest = controller;
    }
    return latest?.signal;
  }

  /**
   * Typed access to CopilotKitCore's internal ("friend") methods.
   * Centralises the single unavoidable cast so call-sites stay clean.
   */
  private get _internal(): CopilotKitCoreFriendsAccess {
    return this.core as unknown as CopilotKitCoreFriendsAccess;
  }

  /**
   * Return a stable restore-tracking key for the logical agent being
   * connected. Named agents share their last-thread marker across proxy
   * instances; anonymous agents fall back to object identity.
   */
  private getConnectRestoreKey(agent: AbstractAgent): string {
    if (agent.agentId) {
      return `agent:${agent.agentId}`;
    }

    const existing = this._anonymousAgentIds.get(agent);
    if (existing) {
      return existing;
    }

    const anonymousId = `anonymous:${this._nextAnonymousAgentId}`;
    this._nextAnonymousAgentId += 1;
    this._anonymousAgentIds.set(agent, anonymousId);
    return anonymousId;
  }

  /**
   * Get all tools as a readonly array: provider-owned tools in registration
   * order, with imperatively-added tools appended and taking precedence over a
   * provider tool of the same name + agentId.
   */
  get tools(): Readonly<FrontendTool<any>[]> {
    if (this._hookTools.size === 0) {
      return this._propTools;
    }
    if (this._cachedMergedTools) {
      return this._cachedMergedTools;
    }
    // Merge: hook entries override prop entries with the same key. Overriding
    // an existing key keeps the prop entry's position, so provider order is
    // preserved and only genuinely new hook tools land at the end.
    const merged = new Map<string, FrontendTool<any>>();
    for (const tool of this._propTools) {
      merged.set(this.capabilityKey(tool.name, tool.agentId), tool);
    }
    for (const [key, stack] of this._hookTools) {
      const active = stack[stack.length - 1];
      if (active) merged.set(key, active.tool);
    }
    this._cachedMergedTools = Array.from(merged.values());
    return this._cachedMergedTools;
  }

  /**
   * Initialize with tools
   */
  initialize(
    tools: FrontendTool<any>[],
    options: { defaultWebMCPTools?: boolean; deferWebMCP?: boolean } = {},
  ): void {
    this._defaultWebMCPTools = options.defaultWebMCPTools ?? false;
    this._webmcpStarted = !options.deferWebMCP;
    // Copied, like `setTools` does: the merged view is memoized, so holding the
    // caller's array would let an in-place mutation of it go unnoticed. (It
    // also used to be mutated from this side — `addTool` pushed straight onto
    // the array the provider passed in.)
    this._propTools = [...tools];
    this._cachedMergedTools = null;
    this.warnOnMissingToolParameters(this._propTools);
    this.syncWebMCP();
    this.abortOrphanedHITLCalls();
  }

  /**
   * Add a tool to the registry. Survives provider re-syncs ({@link setTools}),
   * and shadows a provider tool of the same name + agentId.
   *
   * Registrations of the same name + agentId stack: the most recent one is
   * active. Call the returned function to remove exactly this registration;
   * the previous registration (or the provider tool) becomes active again.
   * Calling it more than once does nothing.
   */
  addTool<T extends Record<string, unknown> = Record<string, unknown>>(
    tool: FrontendTool<T>,
  ) {
    const key = this.capabilityKey(tool.name, tool.agentId);
    const registration: HookToolRegistration = { tool };
    const stack = this._hookTools.get(key);

    // A provider tool of the same name is shadowed silently: hooks mount after
    // the provider and are the more specific registration. Two imperative
    // registrations of one key are usually two mounted components, so say so.
    if (stack) {
      if (process.env.NODE_ENV !== "production") {
        logger.warn(
          `Tool already exists: '${tool.name}' for agent '${tool.agentId || "global"}'. ` +
            `The new registration shadows it until the new one is removed.`,
        );
      }
      stack.push(registration);
    } else {
      this._hookTools.set(key, [registration]);
    }

    this._cachedMergedTools = null;
    this.warnOnMissingToolParameters([tool]);
    this.syncWebMCP();

    return () => this.unregisterHookTool(key, registration);
  }

  /** Remove one `addTool` registration. Unknown registrations are ignored. */
  private unregisterHookTool(
    key: string,
    registration: HookToolRegistration,
  ): void {
    const stack = this._hookTools.get(key);
    const index = stack?.indexOf(registration) ?? -1;
    if (!stack || index === -1) return;

    stack.splice(index, 1);
    if (stack.length === 0) this._hookTools.delete(key);
    this._cachedMergedTools = null;
    this.syncWebMCP();
    this.abortOrphanedHITLCalls();
  }

  /**
   * Report, once per tool and at development time only, a tool registered with
   * no `parameters` schema.
   *
   * `createToolSchema` substitutes `{ type: "object", properties: {} }` for a
   * missing `parameters` and returns silently, and `parameters` is optional on
   * `FrontendTool`, so nothing — not the compiler, not the runtime — tells the
   * developer that the model was handed a tool with nothing to fill in. It then
   * calls the tool with no arguments. `useComponent`, `useFrontendTool` and
   * `useHumanInTheLoop` all funnel into {@link addTool}; the provider's `tools`
   * prop funnels into {@link initialize} and {@link setTools}.
   *
   * A parameterless tool is legitimate (a HITL confirm dialog, say), so this
   * stays a warning rather than an error. An explicit empty schema
   * (`parameters: z.object({})`) is the way to say "takes none on purpose": it
   * satisfies the check below and `createToolSchema` reduces it to the same
   * advertised `{ type: "object", properties: {} }` that omitting `parameters`
   * produces, so silencing the warning costs nothing on the wire.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private warnOnMissingToolParameters(tools: FrontendTool<any>[]): void {
    if (process.env.NODE_ENV === "production") {
      return;
    }

    for (const tool of tools) {
      if (tool.parameters) {
        continue;
      }
      const key = this.capabilityKey(tool.name, tool.agentId);
      if (this._warnedMissingToolParameters.has(key)) {
        continue;
      }
      this._warnedMissingToolParameters.add(key);
      logger.warn(
        `Tool has no parameters schema: '${tool.name}' for agent '${tool.agentId || "global"}'. ` +
          `The model is told it takes no arguments and will call it with none. ` +
          `Add \`parameters\` (a Zod or Standard Schema object) if it should ` +
          `receive arguments, or \`parameters: z.object({})\` to declare that it ` +
          `takes none and silence this warning.`,
      );
    }
  }

  /**
   * Remove a tool by name and optionally by agentId: every `addTool`
   * registration of that key and the provider tool of that key. Without an
   * agentId only global tools are removed. To remove one `addTool`
   * registration and keep the others, call the function `addTool` returned.
   */
  removeTool(id: string, agentId?: string): void {
    this._hookTools.delete(this.capabilityKey(id, agentId));
    this._propTools = this._propTools.filter((tool) => {
      // Remove tool if both name and agentId match
      if (agentId !== undefined) {
        return !(tool.name === id && tool.agentId === agentId);
      }
      // If no agentId specified, only remove global tools with matching name
      return !(tool.name === id && !tool.agentId);
    });
    this._cachedMergedTools = null;
    this.syncWebMCP();
    this.abortOrphanedHITLCalls();
  }

  /**
   * Get a tool by name and optionally by agentId.
   * If agentId is provided, it will first look for an agent-specific tool,
   * then fall back to a global tool with the same name.
   */
  getTool(params: CopilotKitCoreGetToolParams): FrontendTool<any> | undefined {
    const { toolName, agentId } = params;
    const tools = this.tools;

    // If agentId is provided, first look for agent-specific tool
    if (agentId) {
      const agentTool = tools.find(
        (tool) => tool.name === toolName && tool.agentId === agentId,
      );
      if (agentTool) {
        return agentTool;
      }
    }

    // Fall back to global tool (no agentId)
    return tools.find((tool) => tool.name === toolName && !tool.agentId);
  }

  /**
   * Set all provider-owned tools at once. Replaces the previous provider set;
   * tools registered via {@link addTool} are unaffected.
   */
  setTools(tools: FrontendTool<any>[]): void {
    this._propTools = [...tools];
    this._cachedMergedTools = null;
    this.warnOnMissingToolParameters(this._propTools);
    this.syncWebMCP();
    this.abortOrphanedHITLCalls();
  }

  /**
   * After a tool is removed, abort each live human-in-the-loop call whose
   * tool key has no registration left. The wait rejects with the
   * human-in-the-loop abort error and the run settles, so work queued behind
   * it (a new message, for example) can start.
   *
   * The check runs in a microtask: a framework that tears a tool down and
   * registers it again in one pass (a dependency change, a keyed remount)
   * keeps its call alive. A call aborted here is gone for good; registering
   * the tool again later does not bring the wait back.
   */
  private abortOrphanedHITLCalls(): void {
    if (this._orphanedHITLCheckScheduled || this._liveHITLCalls.size === 0) {
      return;
    }
    this._orphanedHITLCheckScheduled = true;
    queueMicrotask(() => {
      this._orphanedHITLCheckScheduled = false;
      for (const [key, aborts] of this._liveHITLCalls) {
        if (this.isToolKeyRegistered(key)) continue;
        this._liveHITLCalls.delete(key);
        for (const abort of aborts) abort();
      }
    });
  }

  /** True while any registration (hook or provider) holds this tool key. */
  private isToolKeyRegistered(key: string): boolean {
    return (
      this._hookTools.has(key) ||
      this._propTools.some(
        (tool) => this.capabilityKey(tool.name, tool.agentId) === key,
      )
    );
  }

  /**
   * Return the registered A2UI catalog components (readonly).
   */
  get catalogComponents(): ReadonlyArray<CopilotKitCoreCatalogComponent> {
    return this._catalogComponents;
  }

  /**
   * Replace the registered catalog component list. Preserves the disabled set
   * (by name) so re-registration does not re-enable disabled components.
   */
  setCatalogComponents(components: CopilotKitCoreCatalogComponent[]): void {
    this._catalogComponents = [...components];
  }

  /**
   * Enable or disable a catalog component by name.
   */
  setCatalogComponentEnabled(name: string, enabled: boolean): void {
    if (enabled) {
      this._disabledCatalogComponents.delete(name);
    } else {
      this._disabledCatalogComponents.add(name);
    }
  }

  /**
   * Whether a catalog component is enabled. Unknown names default to enabled.
   */
  isCatalogComponentEnabled(name: string): boolean {
    return !this._disabledCatalogComponents.has(name);
  }

  /**
   * Connect an agent (establish initial connection)
   */
  async connectAgent({
    agent,
  }: CopilotKitCoreConnectAgentParams): Promise<RunAgentResult> {
    const connection = {};
    this._connectionGenerations.set(agent, connection);
    const incomingThreadId = agent.threadId ?? null;
    // Suggestions generated for the thread the agent leaves must not show in
    // the one it connects to.
    if (agent.agentId) {
      this._internal.suggestionEngine.syncThread(agent.agentId);
    }
    const previousReplay = this._interactionAbortControllers.get(agent);
    if (previousReplay && previousReplay.threadId !== incomingThreadId) {
      for (const controller of previousReplay.controllers) controller.abort();
      this._interactionAbortControllers.delete(agent);
      // Old handlers retain their own set until they settle. They must not
      // prevent a fresh restoration when navigating back to this thread.
      this._executingToolCalls.delete(agent);
    }
    try {
      const restoreKey = this.getConnectRestoreKey(agent);
      const previousThreadId = this._lastActiveThreadIdsByAgent.get(restoreKey);
      const isFreshRestore =
        incomingThreadId !==
        (previousThreadId ??
          this._lastConnectedThreadIdsByAgent.get(restoreKey) ??
          null);

      // Detach any active run before connecting to avoid previous runs
      // interfering. This stays unconditional — both fresh restores and
      // churn re-connects need the previous socket torn down before a new
      // one can open.
      await agent.detachActiveRun();
      if (
        this._connectionGenerations.get(agent) !== connection ||
        (agent.threadId ?? null) !== incomingThreadId
      ) {
        return { result: undefined, newMessages: [] };
      }
      this._lastConnectedThreadIdsByAgent.set(restoreKey, incomingThreadId);
      this._lastActiveThreadIdsByAgent.set(restoreKey, incomingThreadId);

      // State reset + replay-cursor clear are gated on actually moving
      // to a different thread. On same-thread churn, the local
      // messages/state are still the right view of the thread, and the
      // gateway can resume from `lastSeenEventId` instead of replaying
      // the full history.
      if (isFreshRestore) {
        ɵresetAgentThreadBaseline(agent, {
          cursorThreadId: incomingThreadId,
          clearPendingInterrupts:
            previousThreadId !== undefined &&
            previousThreadId !== incomingThreadId,
        });
      }

      // Re-apply current headers (merged on top of the agent's own headers)
      // so the token in effect right now is what this connect carries — not
      // a value resolved earlier (#1937).
      const headersApplied = this._internal.prepareAgentHeadersForRun(agent);
      if (headersApplied) await headersApplied;

      // Notify subscribers (e.g. the inspector) about the agent that is about
      // to run. Per-thread clones are not in the agent registry, so
      // onAgentsChanged never fires for them and they would otherwise be
      // invisible to subscribers.
      await this._internal.notifySubscribers(
        (subscriber) =>
          subscriber.onAgentRunStarted?.({
            copilotkit: this.core,
            agent,
          }),
        "Subscriber onAgentRunStarted error:",
      );
      if (
        this._connectionGenerations.get(agent) !== connection ||
        (agent.threadId ?? null) !== incomingThreadId
      ) {
        return { result: undefined, newMessages: [] };
      }

      const runAgentResult = await agent.connectAgent(
        {
          forwardedProps: this._internal.getPropertiesForAgent(agent.agentId),
          tools: this.buildFrontendTools(agent.agentId),
          context: this._internal.getContextForAgent(
            agent.agentId,
            agent.threadId,
          ),
        },
        this.createAgentErrorSubscriber(agent, "connect"),
      );

      // Connecting ends when history is restored, not when a human answers.
      // Keeping this promise open would block run-activity reconnects while
      // another client answers the same interaction.
      if (
        this._connectionGenerations.get(agent) !== connection ||
        (agent.threadId ?? null) !== incomingThreadId
      )
        return runAgentResult;
      const controller = new AbortController();
      const replay = this._interactionAbortControllers.get(agent) ?? {
        threadId: incomingThreadId,
        controllers: new Set<AbortController>(),
      };
      replay.controllers.add(controller);
      this._interactionAbortControllers.set(agent, replay);
      void this.processAgentResult({
        runAgentResult,
        agent,
        toolExecutionMode: "restore",
        connectionGeneration: connection,
        signal: controller.signal,
      })
        .catch(async (error: unknown) => {
          await this._internal.emitError({
            error: error instanceof Error ? error : new Error(String(error)),
            code: CopilotKitCoreErrorCode.AGENT_CONNECT_FAILED,
            context: { agentId: agent.agentId, threadId: incomingThreadId },
          });
        })
        .finally(() => {
          replay.controllers.delete(controller);
          if (
            replay.controllers.size === 0 &&
            this._interactionAbortControllers.get(agent) === replay
          ) {
            this._interactionAbortControllers.delete(agent);
          }
        });
      return runAgentResult;
    } catch (error) {
      const connectError =
        error instanceof Error ? error : new Error(String(error));
      // Silently ignore abort errors (e.g. from navigation during active
      // requests).
      if (!isAbortError(connectError)) {
        const context: Record<string, any> = {};
        if (agent.agentId) {
          context.agentId = agent.agentId;
        }
        if (incomingThreadId) {
          context.threadId = incomingThreadId;
        }
        await this._internal.emitError({
          error: connectError,
          code: CopilotKitCoreErrorCode.AGENT_CONNECT_FAILED,
          context,
        });
      }
      return { result: undefined, newMessages: [] };
    }
  }

  /**
   * Run an agent
   */
  async runAgent(
    { agent, forwardedProps, resume, runId }: CopilotKitCoreRunAgentParams,
    continuationHandoff?: CopilotKitCoreContinuationHandoff,
    /**
     * Set only by `processAgentResult` for a recursive follow-up: the
     * controller of the run being followed up, which the follow-up shares.
     */
    followUpOf?: AbortController,
  ): Promise<RunAgentResult> {
    this._connectionGenerations.set(agent, {});
    this._runGenerations.set(agent, {});
    ɵclearAgentInterruptState(agent);
    // Agent ID is guaranteed to be set by validateAndAssignAgentId
    if (agent.agentId) {
      this._internal.suggestionEngine.clearSuggestions(agent.agentId);
    }

    // Re-apply current headers (merged on top of the agent's own headers) so
    // the token in effect right now is what this run carries — not a value
    // resolved earlier (#1937).
    try {
      const headersApplied = this._internal.prepareAgentHeadersForRun(agent);
      if (headersApplied) await headersApplied;
    } catch {
      // Already reported as HEADER_RESOLUTION_FAILED by the resolver.
      continuationHandoff?.cancel();
      return { result: undefined, newMessages: [] };
    }

    // Detach any active run (e.g. a long-lived connectAgent pipeline) before
    // starting a new run.  We await the detach to ensure the previous pipeline
    // has fully finalized — its activeRunCompletionPromise resolves once the
    // observable finalize block runs, which happens synchronously after the
    // takeUntil signal completes the chain.  This prevents a race where the new
    // runAgent() overwrites activeRunDetach$ / activeRunCompletionPromise before
    // the old pipeline can clean up, causing dropped runs.
    //
    // Historical note: an earlier version used fire-and-forget (`void`) here
    // because awaiting caused a deadlock when connectAgent's
    // ConnectNotImplementedError cleanup was still in-flight.  That deadlock
    // was resolved in @ag-ui/client ≥0.0.42 where the catchError path
    // (ConnectNotImplementedError → EMPTY) always runs the finalize block,
    // so the completion promise now resolves reliably.
    if (agent.detachActiveRun) {
      try {
        await agent.detachActiveRun();
      } catch (error) {
        continuationHandoff?.cancel();
        throw error;
      }
    }

    const resumedRunId = this._internal.stateManager.getContinuationRunId(
      agent,
      {
        threadId: agent.threadId,
        resume,
        forwardedProps,
      },
    );
    const logicalHandoff =
      continuationHandoff ??
      (resumedRunId
        ? this._internal.stateManager.markNextRunAsContinuation(
            agent,
            resumedRunId,
          )
        : undefined);

    // Every run that is not a recursive follow-up gets its own controller;
    // follow-ups share the controller of the run they continue. Whether a
    // call is a follow-up is passed explicitly rather than inferred from the
    // depth, because a run started after Stop, while the stopped run's tool
    // handlers are still settling, must not inherit the aborted controller.
    const isFollowUp = followUpOf !== undefined;
    const controller = followUpOf ?? new AbortController();
    // The depth is claimed in the same synchronous step as the intercept
    // decision, so two runs started in one tick cannot both see depth 0.
    const depth = this._runDepths.get(agent) ?? 0;
    this._runDepths.set(agent, depth + 1);

    // A follow-up or a resume continues the request that started it. Anything
    // else is a new request.
    const continuedRunId =
      resumedRunId ?? (continuationHandoff ? runId : undefined);
    const requestId =
      (continuationHandoff ? this._activeRequestIds.get(agent) : undefined) ??
      (continuedRunId !== undefined
        ? this._requestIdByRun.get(continuedRunId)
        : undefined) ??
      randomUUID();

    if (!isFollowUp) {
      const controllers =
        this._runAbortControllers.get(agent) ?? new Set<AbortController>();
      controllers.add(controller);
      this._runAbortControllers.set(agent, controllers);
    }

    if (depth === 0) {
      this._runningAgents.add(agent);
      // Intercept agent.abortRun() so that calling it directly (not via
      // stopAgent) also aborts in-flight tool execution and prevents
      // follow-up runs.
      const originalAbortRun = agent.abortRun;
      this._originalAbortRuns.set(agent, originalAbortRun);
      agent.abortRun = () => {
        this.abortAgentRuns(agent);
        originalAbortRun.call(agent);
      };
    }

    const previousRequestId = this._activeRequestIds.get(agent);
    this._activeRequestIds.set(agent, requestId);

    try {
      if (depth === 0) {
        // Notify subscribers (e.g. the inspector) about the agent that is
        // about to run. Per-thread clones are not in the agent registry, so
        // onAgentsChanged never fires for them and they would otherwise be
        // invisible to subscribers. Fired once while the agent has runs in
        // flight; follow-ups and overlapping runs reuse the same instance and
        // need no re-notification.
        await this._internal.notifySubscribers(
          (subscriber) =>
            subscriber.onAgentRunStarted?.({
              copilotkit: this.core,
              agent,
            }),
          "Subscriber onAgentRunStarted error:",
        );
      }

      let logicalRunId = resumedRunId ?? runId;
      const agentSubscriber = this.createAgentErrorSubscriber(
        agent,
        "run",
        controller.signal,
      );
      let started = false;
      const onRunStartedEvent = agentSubscriber.onRunStartedEvent;
      const onRunInitialized = agentSubscriber.onRunInitialized;
      agentSubscriber.onRunInitialized = async (params) => {
        this._lastActiveThreadIdsByAgent.set(
          this.getConnectRestoreKey(agent),
          params.input.threadId,
        );
        logicalHandoff?.bind(params.input);
        return onRunInitialized?.(params);
      };
      agentSubscriber.onRunStartedEvent = async (params) => {
        started = true;
        // A continuation keeps reporting under the run it continues; only an
        // ordinary run adopts the id the transport assigned it.
        if (!logicalHandoff) {
          logicalRunId = params.input.runId;
        }
        return onRunStartedEvent?.(params);
      };
      // Only a run that finished cleanly can leave an advertised call open by
      // mistake. An interrupted run leaves its calls for the interrupt's
      // answer, a stopped run ends with a `cancelled` outcome, and a failed
      // run never finished. The state manager tracks interrupts too, but only
      // for registered agents, not the per-thread clones that runs use. A
      // stream can carry more than one run, so one that ends any other way
      // keeps every call open, even if a later run finishes cleanly.
      // Written by the handlers below, so a plain `let` would read as a
      // constant `false` where the run's result is processed.
      const runEnd = { finishedCleanly: false, leftCallsOpen: false };
      const onRunFinishedEvent =
        agentSubscriber.onRunFinishedEvent?.bind(agentSubscriber);
      const onRunErrorEvent =
        agentSubscriber.onRunErrorEvent?.bind(agentSubscriber);
      const onCustomEvent =
        agentSubscriber.onCustomEvent?.bind(agentSubscriber);
      agentSubscriber.onRunFinishedEvent = (params) => {
        const outcome = params.event.outcome?.type;
        if (outcome === undefined || outcome === "success") {
          runEnd.finishedCleanly = true;
        } else {
          runEnd.leftCallsOpen = true;
        }
        return onRunFinishedEvent?.(params);
      };
      agentSubscriber.onRunErrorEvent = (params) => {
        runEnd.leftCallsOpen = true;
        return onRunErrorEvent?.(params);
      };
      agentSubscriber.onCustomEvent = (params) => {
        if (params.event.name === "on_interrupt") runEnd.leftCallsOpen = true;
        return onCustomEvent?.(params);
      };
      // An internal continuation (a human-in-the-loop tool resolved and this is
      // the recursive follow-up) deliberately does NOT pin the originating run
      // id on the wire. Pinning it made the transport treat the follow-up as a
      // resumption of a run it had already completed: it re-delivered that
      // run's applied half — duplicating every tool call already on the
      // message, each duplicate carrying empty arguments — and the follow-up's
      // own tool call never reached client state, so its card never rendered.
      //
      // One logical run is still what everything downstream sees: the state
      // manager re-stamps the continuation's events onto `runId` (passed to
      // markNextRunAsContinuation), and `logicalRunId` below keeps the result
      // reported under it. So external tracing still gets a single run without
      // the wire having to lie about which invocation this is.
      const pinRunIdOnWire = runId !== undefined && !continuationHandoff;
      const tools = this.buildFrontendTools(agent.agentId);
      const agentRunInput = {
        forwardedProps: {
          ...this._internal.getPropertiesForAgent(agent.agentId),
          ...forwardedProps,
          __copilotkitRequestId: requestId,
        },
        ...(resume !== undefined ? { resume } : {}),
        ...(pinRunIdOnWire ? { runId } : {}),
        tools,
        // The thread actually run: a per-thread clone carries its own.
        context: this._internal.getContextForAgent(
          agent.agentId,
          agent.threadId,
        ),
      };
      const runAgentResult = await agent.runAgent(
        agentRunInput,
        agentSubscriber,
      );
      if (!started) {
        logicalHandoff?.cancel();
      }
      if (logicalRunId !== undefined) {
        this.rememberRequestId(logicalRunId, requestId);
      }
      return await this.processAgentResult({
        runAgentResult,
        agent,
        runId: logicalRunId,
        runController: controller,
        advertisedToolNames:
          runEnd.finishedCleanly && !runEnd.leftCallsOpen
            ? new Set(tools.map((tool) => tool.name))
            : undefined,
      });
    } catch (error) {
      logicalHandoff?.cancel();
      const runError =
        error instanceof Error ? error : new Error(String(error));
      const context: Record<string, any> = {};
      if (agent.agentId) {
        context.agentId = agent.agentId;
      }
      await this._internal.emitError({
        error: runError,
        code: CopilotKitCoreErrorCode.AGENT_RUN_FAILED,
        context,
      });
      return { result: undefined, newMessages: [] };
    } finally {
      const remainingDepth = (this._runDepths.get(agent) ?? 1) - 1;
      this._runDepths.set(agent, remainingDepth);
      // Drop this chain's controller once the chain ends, so a finished,
      // aborted run does not mark later errors as user-aborted.
      if (!isFollowUp) {
        const controllers = this._runAbortControllers.get(agent);
        controllers?.delete(controller);
        if (controllers?.size === 0) this._runAbortControllers.delete(agent);
      }
      // Restore the original abortRun only once none of the agent's runs is
      // in flight: an overlapping run on the same agent still needs it.
      if (remainingDepth === 0) {
        this._runningAgents.delete(agent);
        const originalAbortRun = this._originalAbortRuns.get(agent);
        if (originalAbortRun) {
          agent.abortRun = originalAbortRun;
          this._originalAbortRuns.delete(agent);
        }
      }
      if (previousRequestId === undefined) {
        this._activeRequestIds.delete(agent);
      } else {
        this._activeRequestIds.set(agent, previousRequestId);
      }
    }
  }

  private rememberRequestId(runId: string, requestId: string): void {
    this._requestIdByRun.delete(runId);
    this._requestIdByRun.set(runId, requestId);
    if (this._requestIdByRun.size > MAX_REMEMBERED_REQUEST_IDS) {
      const oldest = this._requestIdByRun.keys().next().value;
      if (oldest !== undefined) this._requestIdByRun.delete(oldest);
    }
  }

  /**
   * Process agent result and execute tools
   */
  private async processAgentResult({
    runAgentResult,
    agent,
    runId,
    toolExecutionMode = "all",
    runController,
    signal = runController?.signal,
    advertisedToolNames,
    connectionGeneration,
  }: {
    runAgentResult: RunAgentResult;
    agent: AbstractAgent;
    runId?: string;
    toolExecutionMode?: "all" | "restore";
    /** Controller of the run that produced this result; follow-ups share it. */
    runController?: AbortController;
    signal?: AbortSignal;
    /**
     * Tools the run was offered, set only when it finished cleanly. A call to
     * one of them that nothing handles any more is answered with an error.
     */
    advertisedToolNames?: ReadonlySet<string>;
    connectionGeneration?: object;
  }): Promise<RunAgentResult> {
    const { newMessages } = runAgentResult;
    // Agent ID is guaranteed to be set by validateAndAssignAgentId
    const agentId = agent.agentId!;

    let needsFollowUp = false;
    // Same-thread reconnects leave an executing handler in charge of its
    // eventual follow-up; a new explicit run still supersedes that ownership.
    let ownsHandlerFollowUp = false;
    const runGeneration = this._runGenerations.get(agent);

    const threadId = agent.threadId;
    const interruptState = agent.pendingInterrupts?.length
      ? ɵgetAgentInterruptState(agent)
      : undefined;
    interruptState?.validateToolCalls(agent.messages);
    const executing = this._executingToolCalls.get(agent) ?? new Set<string>();
    this._executingToolCalls.set(agent, executing);

    // Reconnect deltas omit messages hydrated by earlier replays. Restore only
    // the latest user turn: an unanswered call before a later user message is
    // historical, not permission to resume work. Keep every assistant message
    // in that turn, and snapshot because handlers insert results.
    const messagesToProcess =
      toolExecutionMode === "restore"
        ? agent.messages.filter(
            (message) =>
              message.role === "assistant" &&
              this.isInLatestUserTurn(agent.messages, message.id),
          )
        : newMessages;

    // One restoration pass owns the pending sequence. Skipping only the first
    // executing call would start later calls concurrently and replace a HITL
    // hook's response resolver. A saved remote answer releases this barrier.
    if (
      toolExecutionMode === "restore" &&
      messagesToProcess.some(
        (message) =>
          message.role === "assistant" &&
          message.toolCalls?.some(
            (call) =>
              executing.has(JSON.stringify([threadId, call.id])) &&
              !agent.messages.some(
                (result) =>
                  result.role === "tool" &&
                  result.toolCallId === call.id &&
                  !this.isFrontendPlaceholderResult(result),
              ),
          ),
      )
    ) {
      return runAgentResult;
    }

    for (const message of messagesToProcess) {
      if (message.role === "assistant") {
        for (const toolCall of message.toolCalls || []) {
          const tool = this.getTool({
            toolName: toolCall.function.name,
            agentId: agent.agentId,
          });

          let wildcardTool: FrontendTool<any> | undefined;
          const getWildcardTool = () => {
            if (tool || wildcardTool) {
              return wildcardTool;
            }
            wildcardTool = this.getTool({
              toolName: WILDCARD_TOOL_NAME,
              agentId: agent.agentId,
            });
            return wildcardTool;
          };

          const executableTool = tool ?? getWildcardTool();
          const executionKey = JSON.stringify([threadId, toolCall.id]);
          if (
            signal?.aborted ||
            agent.threadId !== threadId ||
            (toolExecutionMode === "restore" &&
              !this.isInLatestUserTurn(agent.messages, message.id)) ||
            executing.has(executionKey)
          ) {
            continue;
          }

          const existingResultIndex = newMessages.findIndex(
            (m) => m.role === "tool" && m.toolCallId === toolCall.id,
          );
          // Live messages may contain a remote answer received while an
          // earlier handler awaited input; never replace it with stale replay.
          let existingResult =
            agent.messages.find(
              (m) => m.role === "tool" && m.toolCallId === toolCall.id,
            ) ?? newMessages[existingResultIndex];

          // Reusing a completed result is not handler execution. Passive tools
          // may resume saved successes but must keep unanswered placeholders.
          if (
            existingResult &&
            !this.isFrontendPlaceholderResult(existingResult)
          ) {
            if (
              executableTool &&
              executableTool.followUp !== false &&
              agent.pendingInterrupts?.some(
                (interrupt) =>
                  interrupt.reason === "tool_call" &&
                  interrupt.toolCallId === toolCall.id,
              )
            )
              needsFollowUp = true;
            continue;
          }
          // Handlerless frontend tools (e.g. chart components) must recreate
          // missing empty results using their original call IDs. Handlers still
          // run only for HITL prompts or an explicit "resume-pending" opt-in,
          // so restoring history never repeats other tools' side effects.
          if (
            toolExecutionMode === "restore" &&
            (!executableTool ||
              (executableTool.handler &&
                executableTool.type !== "human-in-the-loop" &&
                executableTool.reconnectBehavior !== "resume-pending"))
          ) {
            continue;
          }

          // An advertised tool that is gone can never replace the
          // placeholder, so clear every placeholder for the not-found answer
          // below, unless a run result already carries a real answer. A
          // placeholder left behind would stay the call's only result.
          const runResults = newMessages.filter(
            (m) => m.role === "tool" && m.toolCallId === toolCall.id,
          );
          const answersRemovedTool =
            !executableTool &&
            !!advertisedToolNames?.has(toolCall.function.name) &&
            runResults.every((m) => this.isFrontendPlaceholderResult(m));

          if (
            existingResult &&
            this.isFrontendPlaceholderResult(existingResult) &&
            (toolExecutionMode === "restore" ||
              executableTool?.handler ||
              answersRemovedTool)
          ) {
            if (answersRemovedTool) {
              // All placeholders go; the arms below remove only the first.
              // One left behind would stay the call's only result.
              this.removePlaceholderResults(newMessages, toolCall.id);
              editAgentMessages(agent, (messages) =>
                this.removePlaceholderResults(messages, toolCall.id),
              );
            } else {
              if (existingResultIndex !== -1)
                newMessages.splice(existingResultIndex, 1);

              const agentMsgIdx = agent.messages.findIndex(
                (m) => m.role === "tool" && m.toolCallId === toolCall.id,
              );
              if (agentMsgIdx !== -1) {
                editAgentMessages(agent, (messages) =>
                  messages.splice(agentMsgIdx, 1),
                );
              }
            }
            existingResult = undefined;
          }

          if (!existingResult) {
            executing.add(executionKey);
            // Live HITL handlers need the same thread-switch cancellation as
            // restored ones, so returning to this thread can open a fresh UI.
            const interactionController =
              toolExecutionMode === "all" &&
              executableTool?.type === "human-in-the-loop"
                ? new AbortController()
                : undefined;
            const interactions = this._interactionAbortControllers.get(
              agent,
            ) ?? {
              threadId: threadId ?? null,
              controllers: new Set<AbortController>(),
            };
            // Every human-in-the-loop call gets its own controller, so removing
            // its tool can cancel this call alone. A restored call follows the
            // replay signal as before; only a live call is stopped like Stop.
            const hitlController =
              executableTool?.type === "human-in-the-loop"
                ? (interactionController ?? new AbortController())
                : undefined;
            const followReplayAbort = () => hitlController?.abort();
            const abortInteraction = () => {
              if (!hitlController) return;
              const stopConnectionGeneration =
                this._connectionGenerations.get(agent);
              liveHITLStops.set(
                hitlController.signal,
                () =>
                  this._connectionGenerations.get(agent) ===
                    stopConnectionGeneration && agent.threadId === threadId,
              );
              hitlController.abort();
            };
            const onParentAbort = interactionController
              ? abortInteraction
              : followReplayAbort;
            if (interactionController) {
              interactions.controllers.add(interactionController);
              this._interactionAbortControllers.set(agent, interactions);
            }
            let toolUnregistered = false;
            const abortUnregistered = () => {
              toolUnregistered = true;
              abortInteraction();
            };
            const hitlKey = executableTool
              ? this.capabilityKey(executableTool.name, executableTool.agentId)
              : "";
            if (hitlController) {
              signal?.addEventListener("abort", onParentAbort, { once: true });
              if (signal?.aborted) onParentAbort();
              const liveCalls = this._liveHITLCalls.get(hitlKey) ?? new Set();
              liveCalls.add(abortUnregistered);
              this._liveHITLCalls.set(hitlKey, liveCalls);
            }
            const executionSignal = hitlController?.signal ?? signal;
            const discardOnAbort =
              toolExecutionMode === "restore" || !!interactionController;
            try {
              if (tool) {
                const followUp = await this.executeSpecificTool(
                  tool,
                  toolCall,
                  message,
                  agent,
                  agentId,
                  executionSignal,
                  discardOnAbort,
                  toolExecutionMode === "restore",
                );
                if (followUp) {
                  ownsHandlerFollowUp ||= !!tool.handler;
                  needsFollowUp = true;
                }
              } else {
                const fallbackTool = getWildcardTool();
                if (fallbackTool) {
                  const followUp = await this.executeWildcardTool(
                    fallbackTool,
                    toolCall,
                    message,
                    agent,
                    agentId,
                    executionSignal,
                    discardOnAbort,
                    toolExecutionMode === "restore",
                  );
                  if (followUp) {
                    ownsHandlerFollowUp ||= !!fallbackTool.handler;
                    needsFollowUp = true;
                  }
                } else if (advertisedToolNames?.has(toolCall.function.name)) {
                  await this.rejectUnregisteredTool(
                    toolCall,
                    message,
                    agent,
                    agentId,
                  );
                }
              }
            } finally {
              executing.delete(executionKey);
              if (hitlController) {
                signal?.removeEventListener("abort", onParentAbort);
                const liveCalls = this._liveHITLCalls.get(hitlKey);
                liveCalls?.delete(abortUnregistered);
                if (liveCalls?.size === 0) this._liveHITLCalls.delete(hitlKey);
              }
              this.clearToolCallExecuting(toolCall.id);
              if (interactionController) {
                interactions.controllers.delete(interactionController);
                if (
                  interactions.controllers.size === 0 &&
                  this._interactionAbortControllers.get(agent) === interactions
                ) {
                  this._interactionAbortControllers.delete(agent);
                }
              }
            }
            if (interactionController?.signal.aborted || toolUnregistered)
              return runAgentResult;
          }
        }
      }
    }

    if (needsFollowUp && agent.threadId === threadId && !signal?.aborted) {
      // Circuit breaker: bail out instead of recursing once the follow-up
      // chain exceeds an absolute safety cap. `_runDepths` holds this agent's
      // current depth of nested runAgent calls (it is incremented in runAgent and
      // decremented in its finally block), so a runaway loop — repeated
      // identical tool calls, a backend that keeps erroring after tool
      // results, reprocessed tool messages, etc. — eventually trips this
      // guard rather than looping forever and exhausting API quota.
      if ((this._runDepths.get(agent) ?? 0) >= MAX_FOLLOW_UP_DEPTH) {
        logger.warn(
          `[CopilotKit] Follow-up depth limit (${MAX_FOLLOW_UP_DEPTH}) reached for agent "${agentId}". ` +
            `Stopping recursive follow-up runs to prevent an infinite loop. ` +
            `This usually indicates a tool that keeps requesting a follow-up (e.g. the LLM repeatedly ` +
            `calling the same tool). Consider setting "followUp: false" on the offending tool.`,
        );
      } else {
        // Yield to the framework scheduler before the follow-up run so that any
        // deferred state updates (e.g. React useEffect in useAgentContext) can
        // complete and write fresh values into the context store before runAgent
        // reads it. The base implementation is a no-op; React overrides this.
        await this._internal.waitForPendingFrameworkUpdates();
        if (
          signal?.aborted ||
          agent.threadId !== threadId ||
          this._runGenerations.get(agent) !== runGeneration ||
          (connectionGeneration &&
            !ownsHandlerFollowUp &&
            this._connectionGenerations.get(agent) !== connectionGeneration) ||
          (interruptState && ɵgetAgentInterruptState(agent) !== interruptState)
        )
          return runAgentResult;

        if (
          toolExecutionMode === "restore" &&
          !messagesToProcess.some((message) =>
            this.isInLatestUserTurn(agent.messages, message.id),
          )
        ) {
          return runAgentResult;
        }
        let resume: ResumeEntry[] | undefined;
        if (agent.pendingInterrupts?.length) {
          // The shared state requires an explicit decision for failed results,
          // including Stop, while retaining decisions made before handlers finish.
          const decision = ɵgetAgentInterruptState(agent).resumeWithToolResults(
            agent.messages,
          );
          // A completed frontend call is not permission to answer a native
          // approval or a child question. Keep the full interrupt set pending.
          if (decision.kind !== "resume") return runAgentResult;
          resume = decision.resume;
          for (const result of decision.toolResults) {
            agent.addMessage({ id: randomUUID(), role: "tool", ...result });
          }
        }
        const continuationHandoff =
          this._internal.stateManager.markNextRunAsContinuation(agent, runId);
        return await this.runAgent(
          {
            agent,
            ...(runId !== undefined ? { runId } : {}),
            ...(resume ? { resume } : {}),
          },
          continuationHandoff,
          runController,
        );
      }
    }

    this._internal.suggestionEngine.reloadSuggestions(agentId);

    return runAgentResult;
  }

  /** A later user message supersedes pending work from an older turn. */
  private isInLatestUserTurn(messages: Message[], messageId: string): boolean {
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index];
      if (message?.role === "user") return false;
      if (message?.id === messageId) return true;
    }
    return false;
  }

  /** Locate a missing result before saved results for later calls in its batch. */
  private toolResultInsertionIndex(
    messages: Message[],
    messageIndex: number,
    toolCallId: string,
  ): number {
    const parent = messages[messageIndex];
    const calls = parent?.role === "assistant" ? (parent.toolCalls ?? []) : [];
    const callIndex = calls.findIndex((call) => call.id === toolCallId);
    let insertAt = messageIndex + 1;
    while (insertAt < messages.length) {
      const result = messages[insertAt];
      if (result?.role !== "tool") break;
      const resultIndex = calls.findIndex(
        (call) => call.id === result.toolCallId,
      );
      // Results from earlier batches may follow this assistant in replayed
      // history. Preserve their position; only stop for a later sibling call.
      if (resultIndex > callIndex) break;
      insertAt++;
    }
    return insertAt;
  }

  /** Removes, in place, every placeholder result for `toolCallId`. */
  private removePlaceholderResults(
    messages: Message[],
    toolCallId: string,
  ): void {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      if (
        m.role === "tool" &&
        m.toolCallId === toolCallId &&
        this.isFrontendPlaceholderResult(m)
      ) {
        messages.splice(i, 1);
      }
    }
  }

  /** Identify transport placeholders that must not count as completed answers. */
  /**
   * Ids of the tool calls whose handler runs now. An id joins the set right
   * after the handler is called (after `onToolExecutionStart`) and leaves it
   * once the handler's result is in `agent.messages` (or the result was
   * discarded). So a renderer that sees a call as executing always finds its
   * handler waiting, and never sees a finished call without its result.
   */
  get executingToolCallIds() {
    return this._executingToolCallIds;
  }

  private markToolCallExecuting(toolCallId: string) {
    if (this._executingToolCallIds.has(toolCallId)) return;
    this.replaceExecutingToolCallIds(
      new Set([...this._executingToolCallIds, toolCallId]),
    );
  }

  private clearToolCallExecuting(toolCallId: string) {
    if (!this._executingToolCallIds.has(toolCallId)) return;
    const next = new Set(this._executingToolCallIds);
    next.delete(toolCallId);
    this.replaceExecutingToolCallIds(next);
  }

  private replaceExecutingToolCallIds(next: ReadonlySet<string>) {
    this._executingToolCallIds = next;
    void this._internal.notifySubscribers(
      (subscriber) =>
        subscriber.onExecutingToolCallsChanged?.({
          copilotkit: this.core,
          executingToolCallIds: next,
        }),
      "Subscriber onExecutingToolCallsChanged error:",
    );
  }

  private isFrontendPlaceholderResult(message: Message): boolean {
    return (
      message.role === "tool" && isForwardedToClientPlaceholder(message.content)
    );
  }

  /**
   * Shared handler execution logic used by executeSpecificTool, executeWildcardTool, and runTool.
   * Handles arg parsing, subscriber notifications, handler invocation, result stringification,
   * and error handling.
   */
  private async executeToolHandler({
    tool,
    toolCall,
    agent,
    agentId,
    handlerArgs,
    toolType,
    messageId,
    signal = this.latestRunSignal(agent),
    discardOnAbort = false,
    isReplay = false,
  }: {
    tool: FrontendTool<any>;
    toolCall: { id: string; function: { name: string; arguments: string } };
    agent: AbstractAgent;
    agentId: string;
    handlerArgs: unknown;
    toolType: string;
    messageId?: string;
    signal?: AbortSignal;
    discardOnAbort?: boolean;
    isReplay?: boolean;
  }): Promise<ExecuteToolHandlerResult> {
    let toolCallResult: string | ContentPart[] = "";
    let toolCallText = "";
    let errorMessage: string | undefined;
    let isArgumentError = false;

    let parsedArgs: unknown;
    try {
      parsedArgs = parseToolArguments(handlerArgs, toolCall.function.name);
    } catch (error) {
      const parseError =
        error instanceof Error ? error : new Error(String(error));
      errorMessage = toolFailureMessage(parseError);
      isArgumentError = true;
      await this._internal.emitError({
        error: parseError,
        code: CopilotKitCoreErrorCode.TOOL_ARGUMENT_PARSE_FAILED,
        context: {
          agentId,
          toolCallId: toolCall.id,
          toolName: toolCall.function.name,
          rawArguments: handlerArgs,
          toolType,
          ...(messageId ? { messageId } : {}),
        },
      });
    }

    await this._internal.notifySubscribers(
      (subscriber) =>
        subscriber.onToolExecutionStart?.({
          copilotkit: this.core,
          toolCallId: toolCall.id,
          agentId,
          toolName: toolCall.function.name,
          args: parsedArgs,
        }),
      "Subscriber onToolExecutionStart error:",
    );

    if (!errorMessage) {
      try {
        const pending = tool.handler!(parsedArgs as any, {
          toolCall: toolCall as any,
          agent,
          signal,
          ...(isReplay ? { isReplay } : {}),
        });
        // Mark once the handler is called, so a renderer that sees
        // "executing" (and offers a HITL `respond`) finds the handler waiting.
        this.markToolCallExecuting(toolCall.id);
        const result = await pending;
        ({ content: toolCallResult, text: toolCallText } =
          toToolResultContent(result));
      } catch (error) {
        const handlerError =
          error instanceof Error ? error : new Error(String(error));
        errorMessage = toolFailureMessage(handlerError);
        if (!discardAbortedResult(signal, discardOnAbort, errorMessage)) {
          await this._internal.emitError({
            error: handlerError,
            code: CopilotKitCoreErrorCode.TOOL_HANDLER_FAILED,
            context: {
              agentId,
              toolCallId: toolCall.id,
              toolName: toolCall.function.name,
              parsedArgs,
              toolType,
              ...(messageId ? { messageId } : {}),
            },
          });
        }
      }
    }

    if (errorMessage) {
      toolCallResult = toolCallText = `Error: ${errorMessage}`;
    }

    await this._internal.notifySubscribers(
      (subscriber) =>
        subscriber.onToolExecutionEnd?.({
          copilotkit: this.core,
          toolCallId: toolCall.id,
          agentId,
          toolName: toolCall.function.name,
          result: errorMessage ? "" : toolCallText,
          error: errorMessage,
        }),
      "Subscriber onToolExecutionEnd error:",
    );

    return {
      content: toolCallResult,
      result: toolCallText,
      error: errorMessage,
      isArgumentError,
    };
  }

  /**
   * Execute a specific tool
   */
  private async executeSpecificTool(
    tool: FrontendTool<any>,
    toolCall: ToolCall,
    message: Message,
    agent: AbstractAgent,
    agentId: string,
    signal?: AbortSignal,
    discardOnAbort = false,
    isReplay = false,
  ): Promise<boolean> {
    const threadId = agent.threadId;
    // Check if tool is constrained to a specific agent
    if (tool?.agentId && tool.agentId !== agent.agentId) {
      // Tool is not available for this agent, skip it
      return false;
    }

    let handlerResult: ExecuteToolHandlerResult = {
      content: "",
      result: "",
      error: undefined,
      isArgumentError: false,
    };

    if (tool?.handler) {
      handlerResult = await this.executeToolHandler({
        tool,
        toolCall,
        agent,
        agentId,
        handlerArgs: toolCall.function.arguments,
        toolType: "specific",
        messageId: message.id,
        signal,
        discardOnAbort,
        isReplay,
      });
    }

    {
      const messageIndex = agent.messages.findIndex((m) => m.id === message.id);
      if (
        discardAbortedResult(signal, discardOnAbort, handlerResult.error) ||
        agent.threadId !== threadId ||
        messageIndex === -1 ||
        (isReplay && !this.isInLatestUserTurn(agent.messages, message.id)) ||
        agent.messages.some(
          (m) =>
            m.role === "tool" &&
            m.toolCallId === toolCall.id &&
            !this.isFrontendPlaceholderResult(m),
        )
      ) {
        // The interaction was removed, the thread changed, or another client
        // already answered. Do not insert a stale answer or start a follow-up.
        return false;
      }
      const insertAt = this.toolResultInsertionIndex(
        agent.messages,
        messageIndex,
        toolCall.id,
      );
      const toolMessage = {
        id: randomUUID(),
        role: "tool" as const,
        toolCallId: toolCall.id,
        content: handlerResult.content,
        ...(handlerResult.error ? { error: handlerResult.error } : {}),
      };
      editAgentMessages(agent, (messages) =>
        messages.splice(insertAt, 0, toolMessage),
      );

      if (!handlerResult.error && tool?.followUp !== false) {
        return true; // Needs follow-up
      }
    }

    return false;
  }

  /**
   * Execute a wildcard tool.
   * Wildcard tools receive args wrapped as `{toolName, args}`, which differs from
   * specific tools, so this method keeps its own arg-wrapping logic rather than
   * delegating to `executeToolHandler`.
   */
  private async executeWildcardTool(
    wildcardTool: FrontendTool<any>,
    toolCall: ToolCall,
    message: Message,
    agent: AbstractAgent,
    agentId: string,
    signal?: AbortSignal,
    discardOnAbort = false,
    isReplay = false,
  ): Promise<boolean> {
    const threadId = agent.threadId;
    // Check if wildcard tool is constrained to a specific agent
    if (wildcardTool?.agentId && wildcardTool.agentId !== agent.agentId) {
      // Wildcard tool is not available for this agent, skip it
      return false;
    }

    let toolCallResult: string | ContentPart[] = "";
    let toolCallText = "";
    let errorMessage: string | undefined;

    if (wildcardTool?.handler) {
      let parsedArgs: unknown;
      try {
        parsedArgs = parseToolArguments(
          toolCall.function.arguments,
          toolCall.function.name,
        );
      } catch (error) {
        const parseError =
          error instanceof Error ? error : new Error(String(error));
        errorMessage = toolFailureMessage(parseError);
        await this._internal.emitError({
          error: parseError,
          code: CopilotKitCoreErrorCode.TOOL_ARGUMENT_PARSE_FAILED,
          context: {
            agentId: agentId,
            toolCallId: toolCall.id,
            toolName: toolCall.function.name,
            rawArguments: toolCall.function.arguments,
            toolType: "wildcard",
            messageId: message.id,
          },
        });
      }

      const wildcardArgs = {
        toolName: toolCall.function.name,
        args: parsedArgs,
      };

      await this._internal.notifySubscribers(
        (subscriber) =>
          subscriber.onToolExecutionStart?.({
            copilotkit: this.core,
            toolCallId: toolCall.id,
            agentId: agentId,
            toolName: toolCall.function.name,
            args: wildcardArgs,
          }),
        "Subscriber onToolExecutionStart error:",
      );

      if (!errorMessage) {
        try {
          const pending = wildcardTool.handler(wildcardArgs as any, {
            toolCall,
            agent,
            // Use the same execution signal as named tools, including the
            // replay-specific signal when restoring a wildcard HITL handler.
            signal,
            ...(isReplay ? { isReplay } : {}),
          });
          this.markToolCallExecuting(toolCall.id);
          const result = await pending;
          ({ content: toolCallResult, text: toolCallText } =
            toToolResultContent(result));
        } catch (error) {
          const handlerError =
            error instanceof Error ? error : new Error(String(error));
          errorMessage = toolFailureMessage(handlerError);
          if (!discardAbortedResult(signal, discardOnAbort, errorMessage)) {
            await this._internal.emitError({
              error: handlerError,
              code: CopilotKitCoreErrorCode.TOOL_HANDLER_FAILED,
              context: {
                agentId: agentId,
                toolCallId: toolCall.id,
                toolName: toolCall.function.name,
                parsedArgs: wildcardArgs,
                toolType: "wildcard",
                messageId: message.id,
              },
            });
          }
        }
      }

      if (errorMessage) {
        toolCallResult = toolCallText = `Error: ${errorMessage}`;
      }

      await this._internal.notifySubscribers(
        (subscriber) =>
          subscriber.onToolExecutionEnd?.({
            copilotkit: this.core,
            toolCallId: toolCall.id,
            agentId: agentId,
            toolName: toolCall.function.name,
            result: errorMessage ? "" : toolCallText,
            error: errorMessage,
          }),
        "Subscriber onToolExecutionEnd error:",
      );
    }

    {
      const messageIndex = agent.messages.findIndex((m) => m.id === message.id);
      if (
        discardAbortedResult(signal, discardOnAbort, errorMessage) ||
        agent.threadId !== threadId ||
        messageIndex === -1 ||
        (isReplay && !this.isInLatestUserTurn(agent.messages, message.id)) ||
        agent.messages.some(
          (m) =>
            m.role === "tool" &&
            m.toolCallId === toolCall.id &&
            !this.isFrontendPlaceholderResult(m),
        )
      ) {
        // The interaction was removed, the thread changed, or another client
        // already answered. Do not insert a stale answer or start a follow-up.
        return false;
      }
      const insertAt = this.toolResultInsertionIndex(
        agent.messages,
        messageIndex,
        toolCall.id,
      );
      const toolMessage = {
        id: randomUUID(),
        role: "tool" as const,
        toolCallId: toolCall.id,
        content: toolCallResult,
        ...(errorMessage ? { error: errorMessage } : {}),
      };
      editAgentMessages(agent, (messages) =>
        messages.splice(insertAt, 0, toolMessage),
      );

      if (!errorMessage && wildcardTool?.followUp !== false) {
        return true; // Needs follow-up
      }
    }

    return false;
  }

  /**
   * Answer a call to a tool the run was offered but that no frontend tool (and
   * no wildcard) handles any more, e.g. because its component unmounted. Left
   * open, the call has no result, and providers reject every later request in
   * the thread. Like a failed handler, the error result starts no follow-up:
   * the model sees it on the next turn.
   */
  private async rejectUnregisteredTool(
    toolCall: ToolCall,
    message: Message,
    agent: AbstractAgent,
    agentId: string,
  ): Promise<void> {
    const messageIndex = agent.messages.findIndex((m) => m.id === message.id);
    if (
      messageIndex === -1 ||
      agent.messages.some(
        (m) => m.role === "tool" && m.toolCallId === toolCall.id,
      )
    ) {
      return;
    }

    const error = new Error(`Tool not found: ${toolCall.function.name}`);
    const errorMessage = toolFailureMessage(error);
    editAgentMessages(agent, (messages) =>
      messages.splice(
        this.toolResultInsertionIndex(messages, messageIndex, toolCall.id),
        0,
        {
          id: randomUUID(),
          role: "tool",
          toolCallId: toolCall.id,
          content: `Error: ${errorMessage}`,
          error: errorMessage,
        },
      ),
    );
    await this._internal.emitError({
      error,
      code: CopilotKitCoreErrorCode.TOOL_NOT_FOUND,
      context: {
        agentId,
        toolCallId: toolCall.id,
        toolName: toolCall.function.name,
        messageId: message.id,
      },
    });
  }

  /**
   * Programmatically execute a registered frontend tool without going through an LLM turn.
   * The handler runs, render components show up in the UI, and both the tool call and
   * result messages are added to `agent.messages`.
   */
  async runTool(
    params: CopilotKitCoreRunToolParams,
  ): Promise<CopilotKitCoreRunToolResult> {
    const { name, agentId, parameters = {}, followUp = false } = params;

    // 1. Look up the tool
    const tool = this.getTool({ toolName: name, agentId });
    if (!tool) {
      const error = new Error(`Tool not found: ${name}`);
      await this._internal.emitError({
        error,
        code: CopilotKitCoreErrorCode.TOOL_NOT_FOUND,
        context: { toolName: name, agentId },
      });
      throw error;
    }

    // 2. Look up the agent
    const resolvedAgentId = agentId ?? "default";
    const agent = this._internal.getAgent(resolvedAgentId);
    if (!agent) {
      const error = new Error(`Agent not found: ${resolvedAgentId}`);
      await this._internal.emitError({
        error,
        code: CopilotKitCoreErrorCode.AGENT_NOT_FOUND,
        context: { agentId: resolvedAgentId },
      });
      throw error;
    }

    // 3. Create assistant message with tool call
    const toolCallId = randomUUID();
    const assistantToolCall = {
      id: toolCallId,
      type: "function" as const,
      function: {
        name,
        arguments: JSON.stringify(parameters),
      },
    };
    const assistantMessage: Message = {
      id: randomUUID(),
      role: "assistant",
      content: "",
      toolCalls: [assistantToolCall],
    };

    // 4. Push assistant message into agent's messages
    editAgentMessages(agent, (messages) => messages.push(assistantMessage));

    // 5. Execute the tool handler (if it has one)
    let handlerResult: ExecuteToolHandlerResult = {
      content: "",
      result: "",
      error: undefined,
      isArgumentError: false,
    };

    try {
      if (tool.handler) {
        handlerResult = await this.executeToolHandler({
          tool,
          toolCall: assistantToolCall,
          agent,
          agentId: resolvedAgentId,
          handlerArgs: parameters,
          toolType: "runTool",
        });
      }

      // 6. Create and insert tool result message
      const toolResultMessage: Message = {
        id: randomUUID(),
        role: "tool",
        toolCallId,
        content: handlerResult.content,
        ...(handlerResult.error ? { error: handlerResult.error } : {}),
      };

      const assistantIndex = agent.messages.findIndex(
        (m) => m.id === assistantMessage.id,
      );
      if (assistantIndex !== -1) {
        editAgentMessages(agent, (messages) =>
          messages.splice(assistantIndex + 1, 0, toolResultMessage),
        );
      } else {
        // Fallback: push to end if assistant message was removed
        editAgentMessages(agent, (messages) =>
          messages.push(toolResultMessage),
        );
      }
    } finally {
      this.clearToolCallExecuting(toolCallId);
    }

    // 7. Handle followUp (only if no error)
    if (!handlerResult.error && followUp !== false) {
      if (typeof followUp === "string" && followUp !== "generate") {
        // Custom text: add a user message first
        const userMessage: Message = {
          id: randomUUID(),
          role: "user",
          content: followUp,
        };
        editAgentMessages(agent, (messages) => messages.push(userMessage));
      }
      // Yield to the framework scheduler so deferred state updates (e.g. React
      // useEffect in useAgentContext) can complete before the follow-up run reads
      // the context store. Mirrors the same yield in processAgentResult.
      await this._internal.waitForPendingFrameworkUpdates();
      // Trigger agent run for both "generate" and custom text
      await this.runAgent({ agent });
    }

    // 8. Return result
    return {
      toolCallId,
      result: handlerResult.result,
      error: handlerResult.error,
    };
  }

  /** Stable identity for a tool override: agent-scope + name (NUL-separated). */
  private capabilityKey(name: string, agentId?: string): string {
    return `${agentId ?? ""}\u0000${name}`;
  }

  /**
   * Enable/disable a registered frontend tool at runtime without unregistering
   * it. A disabled tool is omitted from {@link buildFrontendTools}, so the agent
   * never receives it. Unlike the per-tool `available` flag, this override
   * survives the tool being re-registered.
   */
  setToolEnabled(name: string, enabled: boolean, agentId?: string): void {
    const key = this.capabilityKey(name, agentId);
    if (enabled) {
      this._disabledToolKeys.delete(key);
    } else {
      this._disabledToolKeys.add(key);
    }
    this.syncWebMCP();
  }

  /** Whether a tool is currently enabled (not overridden off). Defaults true. */
  isToolEnabled(name: string, agentId?: string): boolean {
    return !this._disabledToolKeys.has(this.capabilityKey(name, agentId));
  }

  /**
   * Build frontend tools for an agent
   */
  buildFrontendTools(agentId?: string): Tool[] {
    return this.tools
      .filter(
        (tool) =>
          // A wildcard tool is a local catch-all handler (see
          // `executeWildcardTool`), not something the model can call —
          // advertising it would offer the agent a tool named `*`.
          tool.name !== WILDCARD_TOOL_NAME &&
          tool.available !== false &&
          (tool.available as boolean | string | undefined) !== "disabled" &&
          (!tool.agentId || tool.agentId === agentId) &&
          this.isToolEnabled(tool.name, tool.agentId),
      )
      .map((tool) => ({
        name: tool.name,
        description: tool.description ?? "",
        parameters: createToolSchema(tool),
      }));
  }

  get defaultWebMCPTools(): boolean {
    return this._defaultWebMCPTools;
  }

  setDefaultWebMCPTools(enabled: boolean): void {
    if (this._defaultWebMCPTools === enabled) {
      return;
    }
    this._defaultWebMCPTools = enabled;
    this.syncWebMCP();
  }

  startWebMCP(): void {
    if (this._webmcpStarted) {
      return;
    }
    this._webmcpStarted = true;
    this.syncWebMCP();
  }

  stopWebMCP(): void {
    this._webmcpStarted = false;
    this._webmcpRegistry.sync(new Map());
  }

  /**
   * Whether a tool is exposed through WebMCP. A tool's own `webmcp` value
   * wins. Without one, the tool follows `defaultWebMCPTools`, which covers
   * only tools a browser agent can call on its own: a tool with a handler (a
   * display-only tool would do nothing) and a description (WebMCP requires
   * one), and not a human-in-the-loop tool (its handler waits for a response
   * from UI that only the chat renders).
   */
  private isWebMCPTool<T extends Record<string, unknown>>(
    tool: FrontendTool<T>,
  ): boolean {
    if (tool.webmcp !== undefined) {
      return !!tool.webmcp;
    }
    return (
      this._defaultWebMCPTools &&
      !!tool.handler &&
      !!tool.description &&
      tool.type !== "human-in-the-loop"
    );
  }

  /**
   * Reconcile the WebMCP registrations with the current tool registry. Tools
   * opt in via `webmcp: true` or `webmcp: { annotations }`, or through
   * `defaultWebMCPTools` (see `isWebMCPTool`); the same availability rules as
   * `buildFrontendTools` apply. WebMCP tools are page-level, so unlike the
   * agent tool list they are not filtered by agentId. On a name collision
   * across agentIds, the first tool that opted in with `webmcp` itself wins; without
   * one, the first registration wins.
   */
  private syncWebMCP(): void {
    if (this._disposed) return;
    const desired = new Map<string, FrontendTool<any>>();
    if (!this._webmcpStarted) {
      this._webmcpRegistry.sync(desired);
      return;
    }
    const warnedCollisions = new Set<string>();
    for (const tool of this.tools) {
      if (!this.isWebMCPTool(tool)) {
        continue;
      }
      if (tool.name === WILDCARD_TOOL_NAME) {
        continue;
      }
      if (
        tool.available === false ||
        (tool.available as boolean | string | undefined) === "disabled"
      ) {
        continue;
      }
      if (!this.isToolEnabled(tool.name, tool.agentId)) {
        continue;
      }
      const existing = desired.get(tool.name);
      if (existing) {
        // A tool that opted in itself wins over one that only follows
        // defaultWebMCPTools, so explicit annotations are never dropped.
        if (tool.webmcp && existing.webmcp === undefined) {
          desired.set(tool.name, tool);
          continue;
        }
        // Same-named tools scoped to different agents are normal; warn only
        // when the tool left out asked for WebMCP itself.
        if (tool.webmcp && !warnedCollisions.has(tool.name)) {
          warnedCollisions.add(tool.name);
          logger.warn(
            `[CopilotKit] Multiple WebMCP tools share the name '${tool.name}'. ` +
              `Only the first registration is exposed to browser agents.`,
          );
        }
        continue;
      }
      desired.set(tool.name, tool);
    }
    this._webmcpRegistry.sync(desired);
  }

  /**
   * Create an agent error subscriber
   */
  private createAgentErrorSubscriber(
    agent: AbstractAgent,
    stream: "run" | "connect",
    runSignal?: AbortSignal,
  ): AgentSubscriber {
    const emitAgentError = async (
      error: Error,
      code: CopilotKitCoreErrorCode,
      extraContext: Record<string, any> = {},
    ) => {
      const context: Record<string, any> = { ...extraContext };
      if (agent.agentId) {
        context.agentId = agent.agentId;
      }
      await this._internal.emitError({
        error,
        code,
        context,
      });
    };

    return {
      onRunFailed: async ({ error }: { error: Error }) => {
        const code =
          error instanceof AgentThreadLockedError
            ? CopilotKitCoreErrorCode.AGENT_THREAD_LOCKED
            : CopilotKitCoreErrorCode.AGENT_RUN_FAILED_EVENT;
        await emitAgentError(error, code, {
          source: "onRunFailed",
        });
      },
      onRunErrorEvent: async ({ event }) => {
        // A user-initiated stop (stopAgent / agent.abortRun) makes the agent
        // emit a terminal RUN_ERROR — often code "abort" — as its cancellation
        // signal. That is expected, not a failure: surfacing it would pop an
        // error banner on Stop (#5966, follow-up to #5812). Mirror the
        // local-abort suppression on the runAgent/connectAgent paths and skip
        // it. Prefer the abort controller (the client's own record that it
        // initiated the stop) over the agent-supplied `code`, which is not
        // standardized across agents.
        // Only this run's own signal counts: a connect has none, and another
        // run on the same agent being stopped says nothing about this error.
        const runWasAborted = runSignal?.aborted ?? false;
        if (runWasAborted || event?.code === "abort") {
          return;
        }

        // The SSE runtime rejected the run because the thread already has
        // one in flight. Report it like Intelligence's 409 so one onError
        // branch covers both transports.
        if (event?.code === THREAD_ALREADY_RUNNING_ERROR_CODE) {
          await emitAgentError(
            new AgentThreadLockedError(agent.threadId),
            CopilotKitCoreErrorCode.AGENT_THREAD_LOCKED,
            { source: "onRunErrorEvent", event },
          );
          return;
        }

        const eventError =
          event?.rawEvent instanceof Error
            ? event.rawEvent
            : event?.rawEvent?.error instanceof Error
              ? event.rawEvent.error
              : undefined;

        const errorMessage =
          typeof event?.rawEvent?.error === "string"
            ? event.rawEvent.error
            : (event?.message ?? "Agent run error");

        const rawError = eventError ?? new Error(errorMessage);

        if (event?.code && !(rawError as any).code) {
          (rawError as any).code = event.code;
        }

        await emitAgentError(
          rawError,
          CopilotKitCoreErrorCode.AGENT_RUN_ERROR_EVENT,
          {
            source: "onRunErrorEvent",
            event,
            runtimeErrorCode: event?.code,
            // A connect replays stored history, so an old run's RUN_ERROR
            // arrives here too. `phase` tells it apart from a live failure;
            // a run stream only carries the run it started.
            phase: stream === "run" ? "live" : ɵgetConnectRunErrorPhase(event),
          },
        );
      },
    };
  }
}

/**
 * Ensures parsed tool arguments are a plain object.
 * Throws for non-object values so the caller's catch block can emit
 * a structured TOOL_ARGUMENT_PARSE_FAILED error.
 *
 * @internal Exported for testing only.
 */
export function ensureObjectArgs(
  parsed: unknown,
  toolName: string,
): Record<string, unknown> {
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  throw new Error(
    `Tool arguments for ${toolName} parsed to non-object (${typeof parsed})`,
  );
}

/**
 * Parses raw tool call arguments into a validated object.
 *
 * Some LLM providers (e.g. @ai-sdk/openai-compatible) may send empty string "",
 * null, or undefined instead of "{}". This function normalises those cases to an
 * empty object so callers don't crash on JSON.parse("").
 *
 * A debug-level warning is emitted when the fallback triggers so silent coercion
 * is observable in logs.
 *
 * @internal Exported for testing only.
 */
export function parseToolArguments(
  rawArgs: unknown,
  toolName: string,
): Record<string, unknown> {
  if (rawArgs === "" || rawArgs === null || rawArgs === undefined) {
    logger.debug(
      `[parseToolArguments] Tool "${toolName}" received empty/null/undefined arguments — defaulting to {}`,
    );
    return {};
  }
  const parsed = typeof rawArgs === "string" ? JSON.parse(rawArgs) : rawArgs;
  return ensureObjectArgs(parsed, toolName);
}
