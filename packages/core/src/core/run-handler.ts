import { EventType } from "@ag-ui/client";
import type {
  AbstractAgent,
  AgentSubscriber,
  BaseEvent,
  Message,
  RunAgentResult,
  ResumeEntry,
  Tool,
  ToolCall,
  ContentPart,
} from "@ag-ui/client";
import type { Observable } from "rxjs";
import { tap } from "rxjs/operators";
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

interface AsyncContextStore<T> {
  getStore(): T | undefined;
  run<R>(store: T, callback: () => R): R;
}

interface ReentryInitToken {
  active: boolean;
}

interface ReentryStartToken {
  active: boolean;
  release: () => void;
}

interface ReentryContext {
  readonly initTokens: ReadonlyMap<AbstractAgent, ReentryInitToken>;
  readonly startTokens: ReadonlyMap<AbstractAgent, ReentryStartToken>;
}

interface DetachSubjectLike {
  next: () => void;
  complete: () => void;
}

interface TrackedAgentPipeline {
  isSettled: () => boolean;
  isIdleAfterInitialize: () => boolean;
  retireIfIdle: () => Promise<void>;
  waitForDetachOrSettle: () => Promise<void>;
}

interface PendingAgentError {
  error: Error;
  code: CopilotKitCoreErrorCode;
  context: Record<string, any>;
}

/**
 * Wrap an `AgentSubscriber` with hook overrides while preserving the original
 * subscriber instance as the `this` receiver for every unwrapped method,
 * getter, setter, and property access (including ES private fields `#...` and
 * frozen objects).
 *
 * Uses an empty extensible shadow target so Proxy invariants never throw even
 * when `sub` itself is frozen or defines non-configurable own properties.
 */
function createSubscriberProxy(
  sub: AgentSubscriber,
  overrides: ReadonlyMap<PropertyKey, unknown>,
): AgentSubscriber {
  const boundMethods = new WeakMap<Function, Function>();
  const bindMethod = (fn: Function): Function => {
    let bound = boundMethods.get(fn);
    if (!bound) {
      bound = function (...args: unknown[]) {
        return fn.apply(sub, args);
      };
      boundMethods.set(fn, bound);
    }
    return bound;
  };

  return new Proxy(Object.create(null) as AgentSubscriber, {
    get(_shadow, prop) {
      if (overrides.has(prop)) {
        return overrides.get(prop);
      }
      const value = Reflect.get(sub, prop, sub);
      return typeof value === "function" ? bindMethod(value) : value;
    },
    set(_shadow, prop, value) {
      return Reflect.set(sub, prop, value, sub);
    },
    has(_shadow, prop) {
      return overrides.has(prop) || Reflect.has(sub, prop);
    },
    deleteProperty(_shadow, prop) {
      return Reflect.deleteProperty(sub, prop);
    },
    getPrototypeOf() {
      return Reflect.getPrototypeOf(sub);
    },
    ownKeys() {
      const keys = new Set<string | symbol>(Reflect.ownKeys(sub));
      for (const key of overrides.keys()) {
        if (typeof key === "string" || typeof key === "symbol") {
          keys.add(key);
        }
      }
      return Array.from(keys);
    },
    getOwnPropertyDescriptor(_shadow, prop) {
      if (overrides.has(prop)) {
        return {
          configurable: true,
          enumerable: true,
          writable: true,
          value: overrides.get(prop),
        };
      }
      const desc = Reflect.getOwnPropertyDescriptor(sub, prop);
      if (!desc) {
        return undefined;
      }
      if ("value" in desc) {
        return {
          ...desc,
          configurable: true,
          value:
            typeof desc.value === "function"
              ? bindMethod(desc.value)
              : desc.value,
        };
      }
      return {
        configurable: true,
        enumerable: desc.enumerable,
        get: desc.get ? () => desc.get!.call(sub) : undefined,
        set: desc.set ? (v: unknown) => desc.set!.call(sub, v) : undefined,
      };
    },
  });
}

/**
 * Create a runtime-native async context store without static `node:*` imports
 * so browser/UMD bundles stay dependency-free while Node/Deno/Bun/TC39
 * runtimes preserve callback-owned reentry tracking across `await` boundaries.
 */
function createAsyncContextStorage<T>(): AsyncContextStore<T> | undefined {
  const globalObj = globalThis as unknown as {
    AsyncContext?: {
      Variable?: new <V>() => {
        get(): V | undefined;
        run<R>(value: V, fn: () => R): R;
      };
    };
    process?: {
      getBuiltinModule?: (id: string) => unknown;
    };
  };
  const AsyncContextVariable = globalObj.AsyncContext?.Variable;
  if (typeof AsyncContextVariable === "function") {
    const variable = new AsyncContextVariable<T>();
    return {
      getStore: () => variable.get(),
      run: (store, callback) => variable.run(store, callback),
    };
  }
  try {
    const asyncHooks = globalObj.process?.getBuiltinModule?.(
      "node:async_hooks",
    ) as { AsyncLocalStorage?: new <V>() => AsyncContextStore<V> } | undefined;
    if (typeof asyncHooks?.AsyncLocalStorage === "function") {
      return new asyncHooks.AsyncLocalStorage<T>();
    }
  } catch {
    // Ignore runtimes where getBuiltinModule is unavailable or restricted.
  }
  return undefined;
}

let reentryContextStorage = createAsyncContextStorage<ReentryContext>();

function getReentryContextStorage():
  | AsyncContextStore<ReentryContext>
  | undefined {
  if (!reentryContextStorage) {
    reentryContextStorage = createAsyncContextStorage<ReentryContext>();
  }
  return reentryContextStorage;
}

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
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private _hookTools: Map<string, FrontendTool<any>> = new Map();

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

  private _connectionGenerations = new WeakMap<AbstractAgent, object>();
  private _runGenerations = new WeakMap<AbstractAgent, object>();

  /**
   * FIFO serialization tail for in-flight `runAgent` calls per agent.
   *
   * `@ag-ui/client`'s `AbstractAgent.runAgent` sets `isRunning = true`
   * synchronously and then yields at `await this.onInitialize(...)` before
   * creating `activeRunDetach$` and `activeRunCompletionPromise`. Serializing
   * `runAgent` per agent prevents a second send during that window (or before
   * `agent.runAgent` starts) from seeing a no-op `detachActiveRun()` and
   * overlapping or pre-empting the in-flight run.
   *
   * Each slot releases as soon as `agent.runAgent(...)` settles — before
   * `processAgentResult` runs frontend tool handlers or recursive follow-ups —
   * so follow-ups never deadlock and a new run after Stop is never blocked on
   * a lingering tool handler.
   */
  private _runQueueTails = new WeakMap<
    AbstractAgent,
    {
      promise: Promise<void>;
      notifySuccessorWaiting: () => void;
    }
  >();

  /**
   * Release hook for an agent while a subscriber's `onAgentRunStarted`
   * callback is synchronously executing on the call stack. Paired with
   * `reentryContextStorage` (which tracks callback-owned reentry across
   * `await` boundaries) so reentrant `core.runAgent` calls release the outer
   * slot without deadlock while independent submissions arriving during
   * unrelated async work preserve strict FIFO.
   */
  private _runStartedNotifiers = new WeakMap<AbstractAgent, () => void>();

  /**
   * Synchronous call-stack depth of `onInitialize` / `onRunInitialized`
   * callbacks currently executing for each agent. Paired with
   * `reentryContextStorage` to reject same-agent reentry into `runAgent` /
   * `connectAgent` from within `onRunInitialized` (both synchronously and
   * across `await` boundaries) while still serializing independent callers
   * that arrive during an async `onRunInitialized` await (#6937).
   */
  private _onRunInitializedSyncDepth = new WeakMap<AbstractAgent, number>();

  /**
   * Tracks the active underlying `agent.runAgent` / `agent.connectAgent`
   * pipeline on each agent across `@ag-ui/client`'s `await this.onInitialize`
   * window so `detachActivePipeline` can wait for `activeRunDetach$` to be
   * published and tear it down before starting a replacement pipeline.
   */
  private _activePipelines = new WeakMap<AbstractAgent, TrackedAgentPipeline>();

  private _interactionAbortControllers = new WeakMap<
    AbstractAgent,
    {
      threadId: string | null;
      controllers: Set<AbortController>;
    }
  >();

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
    for (const [key, tool] of this._hookTools) {
      merged.set(key, tool);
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
  }

  /**
   * Add a tool to the registry. Survives provider re-syncs ({@link setTools}),
   * and shadows a provider tool of the same name + agentId.
   */
  addTool<T extends Record<string, unknown> = Record<string, unknown>>(
    tool: FrontendTool<T>,
  ): void {
    const key = this.capabilityKey(tool.name, tool.agentId);

    // Only a competing imperative registration is a conflict. A provider tool
    // of the same name is shadowed rather than treated as a duplicate — hooks
    // mount after the provider and are the more specific registration.
    if (this._hookTools.has(key)) {
      logger.warn(
        `Tool already exists: '${tool.name}' for agent '${tool.agentId || "global"}', skipping.`,
      );
      return;
    }

    this._hookTools.set(key, tool);
    this._cachedMergedTools = null;
    this.warnOnMissingToolParameters([tool]);
    this.syncWebMCP();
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
   * Remove a tool by name and optionally by agentId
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

  private runWithInitContext<R>(
    agent: AbstractAgent,
    token: ReentryInitToken,
    fn: () => R,
  ): R {
    const storage = getReentryContextStorage();
    if (!storage) {
      return fn();
    }
    const current = storage.getStore();
    const initTokens = new Map(current?.initTokens);
    initTokens.set(agent, token);
    return storage.run(
      {
        initTokens,
        startTokens: current?.startTokens ?? new Map(),
      },
      fn,
    );
  }

  private runWithStartContext<R>(
    agent: AbstractAgent,
    token: ReentryStartToken,
    fn: () => R,
  ): R {
    const storage = getReentryContextStorage();
    if (!storage) {
      return fn();
    }
    const current = storage.getStore();
    const startTokens = new Map(current?.startTokens);
    startTokens.set(agent, token);
    return storage.run(
      {
        initTokens: current?.initTokens ?? new Map(),
        startTokens: startTokens,
      },
      fn,
    );
  }

  isInOnRunInitialized(agent: AbstractAgent): boolean {
    if ((this._onRunInitializedSyncDepth.get(agent) ?? 0) > 0) {
      return true;
    }
    return (
      getReentryContextStorage()?.getStore()?.initTokens.get(agent)?.active ===
      true
    );
  }

  private releaseStartForReentry(agent: AbstractAgent): void {
    this._runStartedNotifiers.get(agent)?.();
    const startToken = getReentryContextStorage()
      ?.getStore()
      ?.startTokens.get(agent);
    if (startToken?.active) {
      startToken.release();
    }
  }

  /**
   * Detach any active pipeline on `agent`, including one suspended inside
   * `@ag-ui/client`'s `await this.onInitialize(...)` window before
   * `activeRunDetach$` and `activeRunCompletionPromise` are assigned.
   *
   * On the common path with no tracked pipeline, returns `agent.detachActiveRun()`
   * directly without wrapping it in an extra `async` microtask so existing
   * mount/run timing (e.g. Vue `nextTick` tests) matches `await agent.detachActiveRun()`.
   */
  private detachActivePipeline(agent: AbstractAgent): Promise<void> {
    const activeBefore = this._activePipelines.get(agent);
    if (!activeBefore || activeBefore.isSettled()) {
      if (typeof agent.detachActiveRun !== "function") {
        return Promise.resolve();
      }
      return agent.detachActiveRun();
    }
    return this.detachTrackedPipeline(agent, activeBefore);
  }

  private async detachTrackedPipeline(
    agent: AbstractAgent,
    targetPipeline: TrackedAgentPipeline,
  ): Promise<void> {
    const wasRunningBeforeDetach = Boolean(agent.isRunning);
    if (typeof agent.detachActiveRun === "function") {
      await agent.detachActiveRun();
    }
    if (
      this._activePipelines.get(agent) === targetPipeline &&
      !targetPipeline.isSettled()
    ) {
      await targetPipeline.waitForDetachOrSettle();
      if (
        wasRunningBeforeDetach &&
        this._activePipelines.get(agent) === targetPipeline &&
        !targetPipeline.isSettled() &&
        !agent.isRunning
      ) {
        // Let the detached invoke() microtask run its finally block so
        // `_activePipelines` is cleared before the next invocation starts.
        await Promise.resolve();
      }
    }
  }

  /**
   * Executes `invoke` (`agent.runAgent` or `agent.connectAgent`) while tracking
   * its initialization and settlement lifecycle in `_activePipelines`.
   *
   * When `publishCompletion` is true (`runAgent`), also publishes a provisional
   * `activeRunCompletionPromise` on `agent` before `invoke` begins so external
   * serialization guards (`isRunCompletionAware`, e.g. React and Angular chat
   * composers) observe the in-flight run during `@ag-ui/client`'s
   * `await this.onInitialize(...)` window before `AbstractAgent` assigns its
   * own completion promise.
   */
  private async trackAgentPipeline<T>(
    agent: AbstractAgent,
    publishCompletion: boolean,
    invoke: () => Promise<T>,
    onPipelineCreated?: (pipeline: TrackedAgentPipeline) => void,
    onIdle?: () => void,
  ): Promise<T> {
    let settled = false;
    let resolveSettled!: () => void;
    const settledPromise = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });

    let enteredOnInitialize = false;
    let observedRunning = false;
    let initialized = false;
    let resolveInitialized!: () => void;
    const initializedPromise = new Promise<void>((resolve) => {
      resolveInitialized = resolve;
    });

    const markInitialized = () => {
      if (initialized) return;
      initialized = true;
      resolveInitialized();
    };

    const enterInitSync = () => {
      const depth = this._onRunInitializedSyncDepth.get(agent) ?? 0;
      this._onRunInitializedSyncDepth.set(agent, depth + 1);
    };
    const leaveInitSync = () => {
      const remaining = (this._onRunInitializedSyncDepth.get(agent) ?? 1) - 1;
      if (remaining <= 0) {
        this._onRunInitializedSyncDepth.delete(agent);
      } else {
        this._onRunInitializedSyncDepth.set(agent, remaining);
      }
    };

    // Intercept `onInitialize` for the duration of this call so we observe the
    // end of `@ag-ui/client`'s `await this.onInitialize(...)` even when a
    // subscriber returns `{ stopPropagation: true }` or throws, and detect
    // same-agent reentry from inside `onRunInitialized` callbacks (both
    // synchronously and across `await` boundaries).
    const agentInternals = agent as unknown as {
      onInitialize?: (...args: unknown[]) => Promise<unknown>;
      apply?: (
        input: unknown,
        events$: Observable<BaseEvent>,
        subscribers: unknown,
        options?: unknown,
      ) => unknown;
      activeRunDetach$?: unknown;
      activeRunCompletionPromise?: Promise<void>;
    };
    const hadOwnOnInitialize = Object.prototype.hasOwnProperty.call(
      agent,
      "onInitialize",
    );
    const originalOnInitialize = agentInternals.onInitialize;
    let wrappedOnInitialize:
      | ((...args: unknown[]) => Promise<unknown>)
      | undefined;
    if (typeof originalOnInitialize === "function") {
      wrappedOnInitialize = async (...args: unknown[]) => {
        enteredOnInitialize = true;
        if (agent.isRunning) {
          observedRunning = true;
        }
        const outerInitToken: ReentryInitToken = { active: true };
        let callArgs = args;
        if (Array.isArray(args[1])) {
          const wrappedSubscribers = args[1].map((sub) => {
            if (!sub || typeof sub !== "object") {
              return sub;
            }
            const original = (sub as AgentSubscriber).onRunInitialized;
            if (typeof original !== "function") {
              return sub;
            }
            const wrappedOnRunInitialized = (
              params: Parameters<
                NonNullable<AgentSubscriber["onRunInitialized"]>
              >[0],
            ) => {
              const subInitToken: ReentryInitToken = { active: true };
              let isAsync = false;
              try {
                const subResult = this.runWithInitContext(
                  agent,
                  subInitToken,
                  () => {
                    enterInitSync();
                    try {
                      return original.call(sub, params);
                    } finally {
                      leaveInitSync();
                    }
                  },
                );
                if (
                  subResult &&
                  typeof (subResult as PromiseLike<unknown>).then === "function"
                ) {
                  isAsync = true;
                  return Promise.resolve(subResult).finally(() => {
                    subInitToken.active = false;
                  });
                }
                return subResult;
              } finally {
                if (!isAsync) {
                  subInitToken.active = false;
                }
              }
            };
            return createSubscriberProxy(
              sub as AgentSubscriber,
              new Map<PropertyKey, unknown>([
                ["onRunInitialized", wrappedOnRunInitialized],
              ]),
            );
          });
          callArgs = [args[0], wrappedSubscribers, ...args.slice(2)];
        }
        try {
          let initResult: unknown;
          enterInitSync();
          try {
            initResult = this.runWithInitContext(agent, outerInitToken, () =>
              originalOnInitialize.apply(agent, callArgs),
            );
          } finally {
            leaveInitSync();
          }
          return await initResult;
        } finally {
          outerInitToken.active = false;
          markInitialized();
        }
      };
      try {
        agentInternals.onInitialize = wrappedOnInitialize;
      } catch {
        wrappedOnInitialize = undefined;
        markInitialized();
      }
    } else {
      markInitialized();
    }

    const ownCompletionDescriptor = Object.getOwnPropertyDescriptor(
      agent,
      "activeRunCompletionPromise",
    );
    let publishedProvisionalCompletion = false;
    let provisionalCompletionActive = false;
    if (
      publishCompletion &&
      agentInternals.activeRunCompletionPromise === undefined
    ) {
      try {
        // Expose the provisional completion promise to independent callers
        // while hiding it from reentrant callers inside `onRunInitialized` so
        // completion-aware composers cannot deadlock on their own init. Once
        // `AbstractAgent` assigns its own completion promise, convert back to a
        // normal own data property.
        Object.defineProperty(agent, "activeRunCompletionPromise", {
          configurable: true,
          enumerable: true,
          get: () =>
            this.isInOnRunInitialized(agent) ? undefined : settledPromise,
          set: (value: Promise<void> | undefined) => {
            provisionalCompletionActive = false;
            Object.defineProperty(agent, "activeRunCompletionPromise", {
              value,
              writable: true,
              configurable: true,
              enumerable: true,
            });
          },
        });
        publishedProvisionalCompletion = true;
        provisionalCompletionActive = true;
      } catch {
        try {
          agentInternals.activeRunCompletionPromise = settledPromise;
          publishedProvisionalCompletion = true;
        } catch {
          // Non-writable property on a custom or mocked agent — degrade safely.
        }
      }
    }

    const isIdleAfterInitialize = () =>
      !settled &&
      enteredOnInitialize &&
      initialized &&
      observedRunning &&
      !agent.isRunning;

    let idleSubscription: { unsubscribe?: () => void } | undefined;
    let idleNotified = false;
    const triggerIdle = () => {
      if (idleNotified || !isIdleAfterInitialize()) return;
      idleNotified = true;
      idleSubscription?.unsubscribe?.();
      onIdle?.();
    };
    const scheduleIdleCheck = () => {
      if (idleNotified || !onIdle) return;
      // Schedule via microtask so `applyInOrder` enqueues the terminal event
      // synchronously and emitters that flip `isRunning = false` right after
      // emitting RUN_FINISHED/RUN_ERROR are observed consistently.
      queueMicrotask(triggerIdle);
    };

    let ownDetachSubject: DetachSubjectLike | undefined;
    let ownCompletionPromise: Promise<void> | undefined;
    let ownCompletionSettled = false;

    // Intercept `apply` for the duration of this call to:
    //  1. Capture this pipeline's own `AbstractAgent` detach/completion handles
    //     so we can distinguish them from any later pipeline's handles and tell
    //     whether `AbstractAgent`'s `finalize()` has already run.
    //  2. Observe RUN_FINISHED / RUN_ERROR on the internal event stream before
    //     application subscribers run, so `{ stopPropagation: true }` cannot
    //     suppress the idle-queue wakeup while preserving exact subscriber order.
    const hadOwnApply = Object.prototype.hasOwnProperty.call(agent, "apply");
    const originalApply = agentInternals.apply;
    let wrappedApply: typeof agentInternals.apply | undefined;
    if (typeof originalApply === "function") {
      wrappedApply = (
        input: unknown,
        events$: Observable<BaseEvent>,
        subscribers: unknown,
        options?: unknown,
      ) => {
        if (
          ownDetachSubject === undefined &&
          agentInternals.activeRunDetach$ !== undefined
        ) {
          ownDetachSubject =
            agentInternals.activeRunDetach$ as DetachSubjectLike;
        }
        if (
          ownCompletionPromise === undefined &&
          agentInternals.activeRunCompletionPromise !== undefined &&
          agentInternals.activeRunCompletionPromise !== settledPromise
        ) {
          ownCompletionPromise = agentInternals.activeRunCompletionPromise;
          void ownCompletionPromise.then(() => {
            ownCompletionSettled = true;
          });
        }
        const observedEvents$ =
          onIdle && events$ && typeof events$.pipe === "function"
            ? events$.pipe(
                tap((event) => {
                  if (
                    event?.type === EventType.RUN_FINISHED ||
                    event?.type === EventType.RUN_ERROR
                  ) {
                    scheduleIdleCheck();
                  }
                }),
              )
            : events$;
        let wrappedSubscribers = subscribers;
        if (onIdle && Array.isArray(subscribers)) {
          wrappedSubscribers = subscribers.map((sub) => {
            if (!sub || typeof sub !== "object") {
              return sub;
            }
            const typedSub = sub as AgentSubscriber;
            const originalFinished = typedSub.onRunFinishedEvent;
            const originalError = typedSub.onRunErrorEvent;
            const originalEvent = typedSub.onEvent;
            const hasFinished = typeof originalFinished === "function";
            const hasError = typeof originalError === "function";
            const hasEvent = typeof originalEvent === "function";
            if (!hasFinished && !hasError && !hasEvent) {
              return sub;
            }
            const wrapLifecycleHook = <Args extends unknown[], R>(
              original: (...args: Args) => R,
              shouldCheck: (...args: Args) => boolean,
            ) => {
              return (...args: Args): R => {
                const check = shouldCheck(...args);
                let isAsync = false;
                try {
                  const res = original.apply(sub, args);
                  if (
                    check &&
                    res &&
                    typeof (res as unknown as PromiseLike<unknown>).then ===
                      "function"
                  ) {
                    isAsync = true;
                    return Promise.resolve(res).finally(
                      scheduleIdleCheck,
                    ) as unknown as R;
                  }
                  return res;
                } finally {
                  if (check && !isAsync) {
                    scheduleIdleCheck();
                  }
                }
              };
            };
            const overrides = new Map<PropertyKey, unknown>();
            if (hasFinished) {
              overrides.set(
                "onRunFinishedEvent",
                wrapLifecycleHook(originalFinished, () => true),
              );
            }
            if (hasError) {
              overrides.set(
                "onRunErrorEvent",
                wrapLifecycleHook(originalError, () => true),
              );
            }
            if (hasEvent) {
              overrides.set(
                "onEvent",
                wrapLifecycleHook(originalEvent, (params) => {
                  const eventType = params?.event?.type;
                  return (
                    eventType === EventType.RUN_FINISHED ||
                    eventType === EventType.RUN_ERROR
                  );
                }),
              );
            }
            return createSubscriberProxy(typedSub, overrides);
          });
        }
        return originalApply.call(
          agent,
          input,
          observedEvents$,
          wrappedSubscribers,
          options,
        );
      };
      try {
        agentInternals.apply = wrappedApply;
      } catch {
        wrappedApply = undefined;
      }
    }

    if (
      onIdle &&
      wrappedApply === undefined &&
      typeof agent.subscribe === "function"
    ) {
      try {
        idleSubscription = agent.subscribe({
          onRunFinishedEvent: scheduleIdleCheck,
          onRunErrorEvent: scheduleIdleCheck,
          onRunFinalized: scheduleIdleCheck,
          onRunFailed: scheduleIdleCheck,
        });
      } catch {
        // Custom/mocked agent with incompatible subscribe — degrade safely.
      }
    }

    const retireOwnDetachHandle = async (): Promise<void> => {
      if (
        settled ||
        !isIdleAfterInitialize() ||
        ownDetachSubject === undefined ||
        agentInternals.activeRunDetach$ !== ownDetachSubject ||
        typeof ownDetachSubject.next !== "function" ||
        typeof ownDetachSubject.complete !== "function"
      ) {
        return;
      }
      const completion =
        ownCompletionPromise !== undefined &&
        ownCompletionPromise !== settledPromise &&
        agentInternals.activeRunCompletionPromise === ownCompletionPromise
          ? ownCompletionPromise
          : undefined;
      ownDetachSubject.next();
      ownDetachSubject.complete();
      if (completion) {
        await completion;
      }
      if (!settled) {
        await Promise.resolve();
      }
    };

    let retirePromise: Promise<void> | undefined;
    const retireIfIdle = (): Promise<void> => {
      if (settled || !isIdleAfterInitialize()) {
        return Promise.resolve();
      }
      if (retirePromise) {
        return retirePromise;
      }
      retirePromise = (async () => {
        try {
          if (typeof agent.detachActiveRun === "function") {
            await agent.detachActiveRun();
          }
          if (!settled) {
            await Promise.resolve();
          }
          if (!settled && isIdleAfterInitialize()) {
            await retireOwnDetachHandle();
          }
        } catch {
          // If detach rejects, keep queued waiters serialized until settlement.
        } finally {
          retirePromise = undefined;
        }
      })();
      return retirePromise;
    };

    const pipeline: TrackedAgentPipeline = {
      isSettled: () => settled,
      isIdleAfterInitialize,
      retireIfIdle,
      waitForDetachOrSettle: async () => {
        if (settled) return;
        // If this pipeline is suspended inside `await onInitialize(...)` — or
        // just finished `onInitialize` before `AbstractAgent` published
        // `activeRunDetach$` — `detachActiveRun()` above returned early as a
        // no-op. Wait for `onInitialize` to finish (or the pipeline to settle),
        // yield until `AbstractAgent` publishes `activeRunDetach$`, then detach
        // it cleanly.
        let detachedAfterInit = false;
        if (
          enteredOnInitialize &&
          !ownCompletionSettled &&
          (!initialized || agentInternals.activeRunDetach$ === undefined)
        ) {
          if (!initialized) {
            await Promise.race([settledPromise, initializedPromise]);
          }
          if (settled || ownCompletionSettled) return;
          for (let tick = 0; tick < 5; tick++) {
            if (
              settled ||
              ownCompletionSettled ||
              agentInternals.activeRunDetach$ !== undefined
            ) {
              break;
            }
            await Promise.resolve();
          }
          if (settled || ownCompletionSettled) return;
          if (
            agentInternals.activeRunDetach$ !== undefined &&
            typeof agent.detachActiveRun === "function"
          ) {
            detachedAfterInit = true;
            await agent.detachActiveRun();
          }
        }
        if (!settled && !ownCompletionSettled && isIdleAfterInitialize()) {
          await retireOwnDetachHandle();
        }
        if (
          !settled &&
          (agent.isRunning ||
            (ownCompletionPromise !== undefined && !ownCompletionSettled))
        ) {
          if (detachedAfterInit) {
            await Promise.resolve();
          }
          if (!settled) {
            await (ownCompletionPromise !== undefined && !agent.isRunning
              ? Promise.race([settledPromise, ownCompletionPromise])
              : settledPromise);
          }
        } else if (!settled && detachedAfterInit) {
          // Allow the just-detached invoke() microtask to run its finally
          // block and clear `_activePipelines` before the next invocation.
          await Promise.resolve();
        }
      },
    };
    this._activePipelines.set(agent, pipeline);
    onPipelineCreated?.(pipeline);

    try {
      return await invoke();
    } finally {
      settled = true;
      idleSubscription?.unsubscribe?.();
      markInitialized();
      if (
        wrappedOnInitialize !== undefined &&
        agentInternals.onInitialize === wrappedOnInitialize
      ) {
        if (hadOwnOnInitialize) {
          agentInternals.onInitialize = originalOnInitialize;
        } else {
          delete agentInternals.onInitialize;
        }
      }
      if (wrappedApply !== undefined && agentInternals.apply === wrappedApply) {
        if (hadOwnApply) {
          agentInternals.apply = originalApply;
        } else {
          delete agentInternals.apply;
        }
      }
      if (publishedProvisionalCompletion) {
        if (provisionalCompletionActive) {
          provisionalCompletionActive = false;
          try {
            if (ownCompletionDescriptor) {
              Object.defineProperty(
                agent,
                "activeRunCompletionPromise",
                ownCompletionDescriptor,
              );
            } else {
              delete agentInternals.activeRunCompletionPromise;
            }
          } catch {
            // Non-configurable or non-writable property — ignore.
          }
        } else if (
          agentInternals.activeRunCompletionPromise === settledPromise
        ) {
          try {
            if (ownCompletionDescriptor) {
              agentInternals.activeRunCompletionPromise = undefined;
            } else {
              delete agentInternals.activeRunCompletionPromise;
            }
          } catch {
            // Non-configurable or non-writable property — ignore.
          }
        }
      }
      if (this._activePipelines.get(agent) === pipeline) {
        this._activePipelines.delete(agent);
      }
      resolveSettled();
    }
  }

  /**
   * Connect an agent (establish initial connection)
   */
  async connectAgent({
    agent,
  }: CopilotKitCoreConnectAgentParams): Promise<RunAgentResult> {
    if (this.isInOnRunInitialized(agent)) {
      throw new Error(
        "Cannot call core.connectAgent() for the same agent from inside onRunInitialized; defer the connect until after initialization completes.",
      );
    }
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
      await this.detachActivePipeline(agent);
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
        agent.setMessages([]);
        agent.setState({});
        if (
          previousThreadId !== undefined &&
          previousThreadId !== incomingThreadId
        ) {
          agent.pendingInterrupts = [];
        }
        const cursorAware = agent as {
          clearReconnectCursor?: (id: string) => void;
          clearReplayCursor?: (id: string) => void;
        };
        if (incomingThreadId) {
          if (typeof cursorAware.clearReplayCursor === "function") {
            cursorAware.clearReplayCursor(incomingThreadId);
          }
          if (typeof cursorAware.clearReconnectCursor === "function") {
            cursorAware.clearReconnectCursor(incomingThreadId);
          }
        }
      }

      // Re-apply current headers (merged on top of the agent's own headers)
      // so the token in effect right now is what this connect carries — not
      // a value resolved earlier (#1937).
      const headersApplied = this._internal.prepareAgentHeadersForRun(
        agent,
        !(agent.agentId && incomingThreadId),
      );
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

      const seenPipelines = new Set<object>();
      while (true) {
        if (
          this._connectionGenerations.get(agent) !== connection ||
          (agent.threadId ?? null) !== incomingThreadId
        ) {
          return { result: undefined, newMessages: [] };
        }
        const activePipeline = this._activePipelines.get(agent);
        if (
          !activePipeline ||
          activePipeline.isSettled() ||
          seenPipelines.has(activePipeline)
        ) {
          break;
        }
        seenPipelines.add(activePipeline);
        await this.detachActivePipeline(agent);
      }

      const deferredConnectFailedErrors: PendingAgentError[] = [];
      const flushDeferredConnectErrors = async (): Promise<void> => {
        while (deferredConnectFailedErrors.length > 0) {
          const next = deferredConnectFailedErrors.shift()!;
          await this._internal.emitError(next);
        }
      };
      let runAgentResult: RunAgentResult;
      try {
        runAgentResult = await this.trackAgentPipeline(agent, false, () =>
          agent.connectAgent(
            {
              forwardedProps: this._internal.getPropertiesForAgent(
                agent.agentId,
              ),
              tools: this.buildFrontendTools(agent.agentId),
              context: this._internal.getContextForAgent(
                agent.agentId,
                agent.threadId,
              ),
            },
            this.createAgentErrorSubscriber(agent, "connect", undefined, {
              onRunFailed: (payload) => {
                deferredConnectFailedErrors.push(payload);
              },
            }),
          ),
        );
      } catch (error) {
        await flushDeferredConnectErrors();
        throw error;
      }
      await flushDeferredConnectErrors();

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
    if (this.isInOnRunInitialized(agent)) {
      continuationHandoff?.cancel();
      throw new Error(
        "Cannot call core.runAgent() for the same agent from inside onRunInitialized; defer the follow-up run until after initialization completes.",
      );
    }

    // Capture the thread this run was requested for before waiting in the
    // queue so a thread switch during the wait cancels the stale queued run
    // instead of dispatching its arguments against the new thread.
    const queuedThreadId = agent.threadId ?? null;

    // Every run that is not a recursive follow-up gets its own controller upon
    // entering the queue; follow-ups share the controller of the run they
    // continue. Whether a call is a follow-up is passed explicitly rather than
    // inferred from the depth, because a run started after Stop, while the
    // stopped run's tool handlers are still settling, must not inherit the
    // aborted controller. Registering the controller before awaiting
    // `previousRun` ensures `stopAgent()` cancels already-queued runs while
    // requests submitted after Stop receive a fresh controller.
    const isFollowUp = followUpOf !== undefined;
    const controller = followUpOf ?? new AbortController();
    let controllerReleased = false;
    const releaseController = () => {
      if (controllerReleased || isFollowUp) return;
      controllerReleased = true;
      const controllers = this._runAbortControllers.get(agent);
      controllers?.delete(controller);
      if (controllers?.size === 0) this._runAbortControllers.delete(agent);
    };

    if (isFollowUp && controller.signal.aborted) {
      continuationHandoff?.cancel();
      return { result: undefined, newMessages: [] };
    }

    if (!isFollowUp) {
      const controllers =
        this._runAbortControllers.get(agent) ?? new Set<AbortController>();
      controllers.add(controller);
      this._runAbortControllers.set(agent, controllers);
    }

    // If this call originates from an `onAgentRunStarted` subscriber for the
    // same agent (synchronously or across an `await` boundary), release the
    // outer run's queue slot so the nested run can complete instead of
    // deadlocking while independent submissions preserve strict FIFO.
    this.releaseStartForReentry(agent);

    let activeRunPipeline: TrackedAgentPipeline | undefined;
    let hasWaitingSuccessor = false;
    const retireActiveRunIfIdle = () => {
      if (hasWaitingSuccessor) {
        void activeRunPipeline?.retireIfIdle();
      }
    };
    let releaseRunSlot!: () => void;
    const acquireRunSlot = (): Promise<void> | undefined => {
      hasWaitingSuccessor = false;
      const previousRun = this._runQueueTails.get(agent);
      previousRun?.notifySuccessorWaiting();
      let resolveSlot!: () => void;
      const promise = new Promise<void>((resolve) => {
        resolveSlot = resolve;
      });
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        if (this._runQueueTails.get(agent) === slotEntry) {
          this._runQueueTails.delete(agent);
        }
        resolveSlot();
      };
      const slotEntry = {
        promise,
        notifySuccessorWaiting: () => {
          hasWaitingSuccessor = true;
          retireActiveRunIfIdle();
        },
      };
      this._runQueueTails.set(agent, slotEntry);
      releaseRunSlot = release;
      return previousRun?.promise;
    };

    const previousRun = acquireRunSlot();

    try {
      if (previousRun) {
        await previousRun;
      }

      if (
        controller.signal.aborted ||
        (agent.threadId ?? null) !== queuedThreadId
      ) {
        continuationHandoff?.cancel();
        return { result: undefined, newMessages: [] };
      }

      this._connectionGenerations.set(agent, {});
      this._runGenerations.set(agent, {});
      ɵclearAgentInterruptState(agent);
      // Agent ID is guaranteed to be set by validateAndAssignAgentId
      if (agent.agentId) {
        void this._internal.suggestionEngine.clearSuggestions(agent.agentId);
      }

      // Re-apply current headers (merged on top of the agent's own headers) so
      // the token in effect right now is what this run carries — not a value
      // resolved earlier (#1937).
      const originatingThreadId = agent.threadId;
      try {
        const headersApplied = this._internal.prepareAgentHeadersForRun(
          agent,
          !(agent.agentId && originatingThreadId),
        );
        if (headersApplied) await headersApplied;
      } catch (error) {
        continuationHandoff?.cancel();
        releaseController();
        releaseRunSlot();
        await this._internal.emitError({
          error: error instanceof Error ? error : new Error(String(error)),
          code: CopilotKitCoreErrorCode.AGENT_RUN_FAILED,
          context: {
            agentId: agent.agentId,
            threadId: originatingThreadId,
          },
        });
        return { result: undefined, newMessages: [] };
      }

      if (
        controller.signal.aborted ||
        (agent.threadId ?? null) !== queuedThreadId
      ) {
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
      if (
        typeof agent.detachActiveRun === "function" ||
        this._activePipelines.has(agent)
      ) {
        try {
          await this.detachActivePipeline(agent);
        } catch (error) {
          continuationHandoff?.cancel();
          throw error;
        }
      }

      if (
        controller.signal.aborted ||
        (agent.threadId ?? null) !== queuedThreadId
      ) {
        continuationHandoff?.cancel();
        return { result: undefined, newMessages: [] };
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

      if (depth === 0) {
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

      let runStateCleanedUp = false;
      const cleanupRunState = () => {
        if (runStateCleanedUp) return;
        runStateCleanedUp = true;
        const remainingDepth = (this._runDepths.get(agent) ?? 1) - 1;
        this._runDepths.set(agent, remainingDepth);
        // Drop this chain's controller once the chain ends, so a finished,
        // aborted run does not mark later errors as user-aborted.
        releaseController();
        // Restore the original abortRun only once none of the agent's runs is
        // in flight: an overlapping run on the same agent still needs it.
        if (remainingDepth === 0) {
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
      };

      const deferredErrors: PendingAgentError[] = [];
      let flushDeferredErrorsPromise: Promise<void> | undefined;
      const flushDeferredErrors = async (): Promise<void> => {
        while (deferredErrors.length > 0 || flushDeferredErrorsPromise) {
          if (flushDeferredErrorsPromise) {
            await flushDeferredErrorsPromise;
            continue;
          }
          const runFlush = (async () => {
            while (deferredErrors.length > 0) {
              const next = deferredErrors.shift()!;
              await this._internal.emitError(next);
            }
          })();
          flushDeferredErrorsPromise = runFlush;
          try {
            await runFlush;
          } finally {
            if (flushDeferredErrorsPromise === runFlush) {
              flushDeferredErrorsPromise = undefined;
            }
          }
        }
      };
      let runFailedObserved = false;
      const enqueueDeferredError = (payload: PendingAgentError) => {
        runFailedObserved = true;
        deferredErrors.push(payload);
      };
      const enqueueDeferredRunErrorEvent = (payload: PendingAgentError) => {
        deferredErrors.push(payload);
        // On an open-observable stream that goes idle after RUN_ERROR without
        // completing, flush buffered errors once the event turn settles so
        // `onError` fires (and any retry it starts can retire the idle run).
        queueMicrotask(() => {
          queueMicrotask(() => {
            if (
              !runFailedObserved &&
              deferredErrors.length > 0 &&
              activeRunPipeline?.isIdleAfterInitialize()
            ) {
              void flushDeferredErrors();
            }
          });
        });
      };

      try {
        if (depth === 0) {
          // Notify subscribers (e.g. the inspector) about the agent that is
          // about to run. Per-thread clones are not in the agent registry, so
          // onAgentsChanged never fires for them and they would otherwise be
          // invisible to subscribers. Fired once while the agent has runs in
          // flight; follow-ups and overlapping runs reuse the same instance and
          // need no re-notification.
          //
          // If a subscriber re-enters `core.runAgent({ agent })` inside
          // `onAgentRunStarted` (either synchronously or across an `await`)
          // and awaits it, `releaseForReentry` frees this run's queue slot so
          // the nested run can complete instead of deadlocking, and we
          // re-acquire a queue slot once notification finishes. Tracking is
          // scoped to each subscriber invocation's callback-owned execution
          // context so independent submissions arriving while a subscriber
          // awaits unrelated async work preserve strict FIFO.
          let releasedForRunStarted = false;
          const releaseForReentry = () => {
            releasedForRunStarted = true;
            releaseRunSlot();
          };
          await this._internal.notifySubscribers((subscriber) => {
            if (!subscriber.onAgentRunStarted) return;
            const startToken: ReentryStartToken = {
              active: true,
              release: releaseForReentry,
            };
            let isAsync = false;
            try {
              const result = this.runWithStartContext(agent, startToken, () => {
                this._runStartedNotifiers.set(agent, releaseForReentry);
                try {
                  return subscriber.onAgentRunStarted!({
                    copilotkit: this.core,
                    agent,
                  });
                } finally {
                  if (
                    this._runStartedNotifiers.get(agent) === releaseForReentry
                  ) {
                    this._runStartedNotifiers.delete(agent);
                  }
                }
              });
              if (
                result &&
                typeof (result as PromiseLike<void>).then === "function"
              ) {
                isAsync = true;
                return Promise.resolve(result).finally(() => {
                  startToken.active = false;
                });
              }
              return result;
            } finally {
              if (!isAsync) {
                startToken.active = false;
              }
            }
          }, "Subscriber onAgentRunStarted error:");

          if (
            controller.signal.aborted ||
            (agent.threadId ?? null) !== queuedThreadId
          ) {
            logicalHandoff?.cancel();
            return { result: undefined, newMessages: [] };
          }

          if (releasedForRunStarted) {
            const previousBeforeResume = acquireRunSlot();
            if (previousBeforeResume) {
              await previousBeforeResume;
            }
            if (
              controller.signal.aborted ||
              (agent.threadId ?? null) !== queuedThreadId
            ) {
              logicalHandoff?.cancel();
              return { result: undefined, newMessages: [] };
            }
            this._connectionGenerations.set(agent, {});
            this._runGenerations.set(agent, {});
          }
        }

        const seenPipelines = new Set<object>();
        while (true) {
          if (
            controller.signal.aborted ||
            (agent.threadId ?? null) !== queuedThreadId
          ) {
            logicalHandoff?.cancel();
            return { result: undefined, newMessages: [] };
          }
          const activePipeline = this._activePipelines.get(agent);
          if (
            !activePipeline ||
            activePipeline.isSettled() ||
            seenPipelines.has(activePipeline)
          ) {
            break;
          }
          seenPipelines.add(activePipeline);
          await this.detachActivePipeline(agent);
        }

        let logicalRunId = resumedRunId ?? runId;
        const agentSubscriber = this.createAgentErrorSubscriber(
          agent,
          "run",
          controller.signal,
          {
            onRunFailed: enqueueDeferredError,
            onRunErrorEvent: enqueueDeferredRunErrorEvent,
          },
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
        let finishedCleanly = false;
        let leftCallsOpen = false;
        const onRunFinishedEvent = agentSubscriber.onRunFinishedEvent;
        const onRunErrorEvent = agentSubscriber.onRunErrorEvent;
        const onCustomEvent = agentSubscriber.onCustomEvent;
        agentSubscriber.onRunFinishedEvent = (params) => {
          const outcome = params.event.outcome?.type;
          if (outcome === undefined || outcome === "success") {
            finishedCleanly = true;
          } else {
            leftCallsOpen = true;
          }
          return onRunFinishedEvent?.(params);
        };
        agentSubscriber.onRunErrorEvent = (params) => {
          leftCallsOpen = true;
          return onRunErrorEvent?.(params);
        };
        agentSubscriber.onCustomEvent = (params) => {
          if (params.event.name === "on_interrupt") leftCallsOpen = true;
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
        const runAgentResult = await this.trackAgentPipeline(
          agent,
          true,
          () => agent.runAgent(agentRunInput, agentSubscriber),
          (pipeline) => {
            activeRunPipeline = pipeline;
          },
          () => {
            retireActiveRunIfIdle();
            if (!runFailedObserved && deferredErrors.length > 0) {
              queueMicrotask(() => {
                if (
                  !runFailedObserved &&
                  deferredErrors.length > 0 &&
                  activeRunPipeline?.isIdleAfterInitialize()
                ) {
                  void flushDeferredErrors();
                }
              });
            }
          },
        );
        activeRunPipeline = undefined;
        if (!started) {
          logicalHandoff?.cancel();
        }
        if (logicalRunId !== undefined) {
          this.rememberRequestId(logicalRunId, requestId);
        }
        releaseRunSlot();
        await flushDeferredErrors();
        return await this.processAgentResult({
          runAgentResult,
          agent,
          runId: logicalRunId,
          runController: controller,
          advertisedToolNames:
            finishedCleanly && !leftCallsOpen
              ? new Set(tools.map((tool) => tool.name))
              : undefined,
        });
      } catch (error) {
        logicalHandoff?.cancel();
        cleanupRunState();
        releaseRunSlot();
        await flushDeferredErrors();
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
        cleanupRunState();
      }
    } finally {
      releaseController();
      releaseRunSlot();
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
            const abortInteraction = () => {
              if (!interactionController) return;
              const stopConnectionGeneration =
                this._connectionGenerations.get(agent);
              liveHITLStops.set(
                interactionController.signal,
                () =>
                  this._connectionGenerations.get(agent) ===
                    stopConnectionGeneration && agent.threadId === threadId,
              );
              interactionController.abort();
            };
            if (interactionController) {
              interactions.controllers.add(interactionController);
              this._interactionAbortControllers.set(agent, interactions);
              signal?.addEventListener("abort", abortInteraction, {
                once: true,
              });
              if (signal?.aborted) abortInteraction();
            }
            const executionSignal = interactionController?.signal ?? signal;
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
              if (interactionController) {
                signal?.removeEventListener("abort", abortInteraction);
                interactions.controllers.delete(interactionController);
                if (
                  interactions.controllers.size === 0 &&
                  this._interactionAbortControllers.get(agent) === interactions
                ) {
                  this._interactionAbortControllers.delete(agent);
                }
              }
            }
            if (interactionController?.signal.aborted) return runAgentResult;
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

    void this._internal.suggestionEngine.reloadSuggestions(agentId);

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
        const result = await tool.handler!(parsedArgs as any, {
          toolCall: toolCall as any,
          agent,
          signal,
          ...(isReplay ? { isReplay } : {}),
        });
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
          const result = await wildcardTool.handler(wildcardArgs as any, {
            toolCall,
            agent,
            // Use the same execution signal as named tools, including the
            // replay-specific signal when restoring a wildcard HITL handler.
            signal,
            ...(isReplay ? { isReplay } : {}),
          });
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
      editAgentMessages(agent, (messages) => messages.push(toolResultMessage));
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
  private isWebMCPTool(tool: FrontendTool<any>): boolean {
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
    deferredHandlers?: {
      onRunFailed?: (payload: PendingAgentError) => void;
      onRunErrorEvent?: (payload: PendingAgentError) => void;
    },
  ): AgentSubscriber {
    const emitAgentError = (
      error: Error,
      code: CopilotKitCoreErrorCode,
      extraContext: Record<string, any> = {},
      defer?: (payload: PendingAgentError) => void,
    ): void | Promise<void> => {
      const context: Record<string, any> = { ...extraContext };
      if (agent.agentId) {
        context.agentId = agent.agentId;
      }
      const payload: PendingAgentError = {
        error,
        code,
        context,
      };
      if (defer) {
        defer(payload);
        return;
      }
      return this._internal.emitError(payload);
    };

    return {
      onRunFailed: ({ error }: { error: Error }) => {
        const code =
          error instanceof AgentThreadLockedError
            ? CopilotKitCoreErrorCode.AGENT_THREAD_LOCKED
            : CopilotKitCoreErrorCode.AGENT_RUN_FAILED_EVENT;
        return emitAgentError(
          error,
          code,
          {
            source: "onRunFailed",
          },
          deferredHandlers?.onRunFailed,
        );
      },
      onRunErrorEvent: ({ event }) => {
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
          return emitAgentError(
            new AgentThreadLockedError(agent.threadId),
            CopilotKitCoreErrorCode.AGENT_THREAD_LOCKED,
            { source: "onRunErrorEvent", event },
            deferredHandlers?.onRunErrorEvent,
          );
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

        return emitAgentError(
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
          deferredHandlers?.onRunErrorEvent,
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
