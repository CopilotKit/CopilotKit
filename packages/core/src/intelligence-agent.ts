import {
  httpThreadReplaySession,
  ThreadReplayHttpError,
} from "./utils/http-thread-replay";
import type {
  HttpThreadReplayRequest,
  ThreadReplaySession,
} from "./utils/http-thread-replay";
import type { ConnectionReplayLifecycle } from "./utils/connect-replay";
import type {
  RunAgentInput,
  RunAgentParameters,
  RunAgentResult,
  AgentSubscriber,
  BaseEvent,
  ActivityDeltaEvent,
  ActivitySnapshotEvent,
  Message,
} from "@ag-ui/client";
import {
  AbstractAgent,
  defaultApplyEvents,
  EventType,
  structuredClone_,
} from "@ag-ui/client";

import {
  EMPTY,
  Notification,
  Subject,
  combineLatest,
  defer,
  dematerialize,
  firstValueFrom,
  from,
  fromEvent,
  merge,
  of,
  switchMap,
  throwError,
  timer,
} from "rxjs";
import type {
  MonoTypeOperatorFunction,
  ObservableNotification,
  Observable,
} from "rxjs";
import {
  catchError,
  endWith,
  filter,
  finalize,
  ignoreElements,
  map,
  mergeMap,
  startWith,
  share,
  shareReplay,
  switchMap as switchMapOperator,
  take,
  takeUntil,
  tap,
} from "rxjs/operators";
import {
  COPILOTKIT_VERSION,
  phoenixExponentialBackoff,
  stripIntelligenceRoutingFields,
  randomUUID,
} from "@copilotkit/shared";
import { ɵconnectWithoutEventVerification } from "./utils/connect-replay";
import {
  RunHistoryStore,
  readRunHistoryPage,
} from "./intelligence-run-history";
import type {
  IntelligenceRunHistory,
  RunHistoryPage,
} from "./intelligence-run-history";
import { ReplayHold } from "./utils/replay-hold";
import {
  ɵphoenixChannel$,
  ɵphoenixSocket$,
  ɵjoinPhoenixChannel$,
  ɵobservePhoenixSocketSignals$,
  ɵobservePhoenixSocketHealth$,
  ɵobservePhoenixEvent$,
} from "./utils/phoenix-observable";
import type {
  ɵPhoenixChannelLike,
  ɵPhoenixChannelSession,
  ɵPhoenixPushLike,
  ɵPhoenixSocketLike,
  ɵPhoenixSocketSession,
} from "./utils/phoenix-observable";

/**
 * Structural Phoenix socket/channel contracts used by this agent, derived from
 * the minimal `*Like` interfaces in {@link ./utils/phoenix-observable}.
 */
type Socket = ɵPhoenixSocketLike;

interface Channel extends ɵPhoenixChannelLike {
  push(event: string, payload: unknown): ɵPhoenixPushLike;
}

const globalFetch: typeof fetch = (...args) => fetch(...args);

const CLIENT_AG_UI_EVENT = "ag_ui_event";
const REPLAY_COMPLETE_EVENT = "replay_complete";
const REPLAY_FAILED_EVENT = "replay_failed";
const STREAM_IDLE_EVENT = "stream_idle";
const STOP_RUN_EVENT = "stop_run";
const CONNECT_STREAM_IDLE_REPLAY_FALLBACK_MS = 100;
const RUN_HISTORY_CHECKPOINT_TIMEOUT_MS = 60_000;
const CONNECT_IDLE_WARNING_MS = 30_000;
// Credential refreshes allowed in a row for sockets that never opened. Past this,
// the run fails instead of waiting on a realtime endpoint that is not answering.
const MAX_UNOPENED_CREDENTIAL_REFRESHES = 2;
// A connect whose history fails to load (`replay_failed`) is tried again from
// the same cursor this many times, waiting 1 s, 2 s and 4 s, then fails.
const MAX_REPLAY_RETRIES = 3;
const replayRetryDelayMs = phoenixExponentialBackoff(1_000, 4_000);

/** A single timer per page. A large replay may keep making progress for longer than one interval. */
class RunHistoryCheckpointDeadline {
  private timer?: ReturnType<typeof setTimeout>;
  private lastProgress = 0;
  constructor(private readonly expired: () => void) {}
  start() {
    this.stop();
    this.lastProgress = performance.now();
    this.timer = setTimeout(this.check, RUN_HISTORY_CHECKPOINT_TIMEOUT_MS);
  }
  progress() {
    if (this.timer !== undefined) this.lastProgress = performance.now();
  }
  stop() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
  private check = () => {
    const remaining =
      this.lastProgress + RUN_HISTORY_CHECKPOINT_TIMEOUT_MS - performance.now();
    if (remaining > 0) this.timer = setTimeout(this.check, remaining);
    else {
      this.timer = undefined;
      this.expired();
    }
  };
}

function replayFailureReason(payload: unknown): string {
  const reason = (payload as { reason?: unknown } | null)?.reason;
  return typeof reason === "string" && reason !== "" ? reason : "unknown";
}

/**
 * Whether loading the history again can succeed. The gateway says so on
 * `replay_failed`; one that does not say is taken to mean it can.
 */
function replayFailureRetryable(payload: unknown): boolean {
  return (payload as { retryable?: unknown } | null)?.retryable !== false;
}

/** The gateway reported that a connect's history failed to load. */
class ReplayFailedError extends Error {
  constructor(
    reason: string,
    readonly retryable: boolean,
  ) {
    super(`Thread history failed to load (${reason}).`);
    this.name = "ReplayFailedError";
  }
}

interface IntelligenceAgentSharedState {
  lastSeenEventIds: Map<string, string>;
  /**
   * Per thread, the run and `cpki_event_seq` of the event that last moved the
   * cursor. Keeps a replayed older event of the same run from moving it back.
   */
  lastSeenEventSeqs?: Map<string, EventSequencePosition>;
}

/** Where an event sits in its run: `cpki_event_seq` is ordered per run. */
interface EventSequencePosition {
  runId: string;
  seq: number;
}

/**
 * Cursor state for one thread session. It lives across same-socket rejoins
 * (phoenix.js rejoins after `phx_error` or a socket reconnect without a new
 * session), and is reset only when the pipeline builds a new session.
 */
interface ThreadSessionCursorState {
  /**
   * The newest durable cursor this session delivered or confirmed. A rejoin
   * resumes from it rather than re-sending the first join's params.
   */
  latest: string | null;
  /**
   * What this session already delivered. A replay after a rejoin that still
   * repeats an event is dropped before it can move the cursor or reach AG-UI
   * verification.
   */
  delivered: DeliveredEvents;
}

/**
 * Delivered events, kept small enough to hold for a whole long run.
 *
 * Numbered events are tracked per run as a contiguous range (every
 * `cpki_event_seq` from `from` through `through`) plus the few numbers
 * delivered above it, and any delivered below the first one seen. Events
 * normally arrive in order, so both sets stay empty and a run of tens of
 * thousands of events costs two numbers. Unnumbered durable events are rare
 * (the gateway's own RUN_ERROR, runs that predate numbering) and are
 * remembered by id, up to `MAX_DELIVERED_UNNUMBERED_IDS`.
 */
interface DeliveredEvents {
  runs: Map<
    string,
    { from: number; through: number; above: Set<number>; below: Set<number> }
  >;
  unnumberedIds: Set<string>;
}

const MAX_DELIVERED_UNNUMBERED_IDS = 1_024;

/** Control-frame cursor state for one channel join. */
interface ControlCursorState {
  /** The last `latestEventId` that this join saved as the reconnect cursor. */
  applied: string | null;
  /** True after `replay_failed`. The gateway then repeats the prior cursor on purpose. */
  replayFailed: boolean;
}

interface HistoryDelivery {
  threadId: string;
  lifecycle: ConnectionReplayLifecycle;
  missedProxyUpdate?: () => boolean;
}

class ContinueRunHistory extends Error {}

interface RealtimeConnectionInfo {
  clientUrl: string;
  topic: string;
}

interface HttpThreadCredentials {
  transport: "http";
  runHistoryVersion: 1;
  threadId: string;
  runId: string | null;
}
type ThreadJoinCredentials = PhoenixThreadCredentials | HttpThreadCredentials;
interface PhoenixThreadCredentials {
  runHistoryVersion?: 1;
  threadId: string;
  runId: string | null;
  joinToken: string;
  realtime: RealtimeConnectionInfo;
}

interface McpResourceReadResponse {
  kind: "mcp-resource-read";
  threadId: string;
  runId: string;
  result: unknown;
}

function isMcpResourceRead(input: RunAgentInput): boolean {
  const forwardedProps = input.forwardedProps as
    | Record<string, unknown>
    | undefined;
  const request = forwardedProps?.__proxiedMCPRequest;
  return (
    forwardedProps?.__copilotkitMcpResourceReadOnly === true &&
    typeof request === "object" &&
    request !== null &&
    (request as { method?: unknown }).method === "resources/read"
  );
}

/** Sending from this saved view requires a fresh connect before a model can run. */
export class IntelligenceThreadHistoryChangedError extends Error {
  constructor(readonly threadId: string) {
    super("Thread history changed. Reopen the thread before sending.");
    this.name = "IntelligenceThreadHistoryChangedError";
  }
}

export class AgentThreadLockedError extends Error {
  constructor(threadId?: string) {
    super(threadId ? `Thread ${threadId} is locked` : "Thread is locked");
    this.name = "AgentThreadLockedError";
  }
}

/**
 * The gateway could not replay a live run's events, so the client cannot
 * verify the run it is following. The run itself may still be going on the
 * server; reconnecting to the thread shows its real state.
 */
export class IntelligenceReplayFailedError extends Error {
  readonly code = "INTELLIGENCE_REPLAY_FAILED";

  constructor(
    readonly threadId: string,
    readonly runId: string | null,
  ) {
    super(
      "The run's events could not be replayed. Reconnect to the thread to check the run's status.",
    );
    this.name = "IntelligenceReplayFailedError";
  }
}

/**
 * Typed contract for agents that expose the completion promise of their
 * currently in-flight run.
 *
 * `IntelligenceAgent` resolves this promise once a run's observable pipeline
 * finalizes (see {@link IntelligenceAgent.connectAgent}). Consumers (e.g. the
 * v2 `CopilotChat` send-serialization path) await it to let an in-flight run —
 * notably an interrupt RESUME — finish before dispatching a new run, instead
 * of pre-empting it.
 *
 * The base `AbstractAgent` from `@ag-ui/client` only declares this property
 * privately, so it is reachable only through this contract plus the
 * {@link isRunCompletionAware} type guard. This keeps callers off `as unknown`
 * casts while still degrading safely for agents that don't implement it.
 */
export interface RunCompletionAware {
  /**
   * Resolves when the active run's pipeline finalizes (completes, errors, or is
   * detached). `undefined` when no run is in flight.
   */
  readonly activeRunCompletionPromise?: Promise<void>;
}

/**
 * Type guard for {@link RunCompletionAware}. Returns true when `agent` exposes
 * an `activeRunCompletionPromise` property, so callers can await an in-flight
 * run without an `as unknown as` cast. Returns false for agents that don't
 * implement the contract, letting the caller skip the await and degrade safely.
 */
export function isRunCompletionAware(
  agent: unknown,
): agent is RunCompletionAware {
  return (
    typeof agent === "object" &&
    agent !== null &&
    "activeRunCompletionPromise" in agent
  );
}

export interface IntelligenceAgentConfig {
  /** Select a paged view for direct connectAgent calls. Defaults to full compact history. */
  intelligenceRunHistory?: "paged" | "full";
  /** Phoenix websocket URL, e.g. "ws://localhost:4000/socket" */
  url?: string;
  /** Select HTTP replay against an explicitly configured gateway-free runtime. */
  threadTransport?: "http" | "phoenix";
  /** Runtime base URL, e.g. "http://localhost:4000" */
  runtimeUrl: string;
  /** HTTP transport for run/connect requests. Defaults to REST. */
  transport?: "rest" | "single";
  /** Agent identifier for REST endpoints */
  agentId: string;
  /** Optional params sent on socket connect (e.g. auth token) */
  socketParams?: Record<string, string>;
  /** Optional headers sent with REST requests */
  headers?: Record<string, string>;
  /** Optional credentials mode for fetch requests */
  credentials?: RequestCredentials;
  fetch?: typeof fetch;
}

export class IntelligenceAgent extends AbstractAgent {
  private config: IntelligenceAgentConfig;
  private socket: Socket | null = null;
  private activeChannel: Channel | null = null;
  // The replay hold of the connect in flight, if any.
  private activeReplayHold: ReplayHold<BaseEvent> | null = null;
  private canonicalRunId: string | null = null;
  private pendingBaselineThreads?: Set<string>;
  private viewOwner: AbstractAgent = this;
  private applyingHistory?: HistoryDelivery;
  private readonly history = new RunHistoryStore(
    () => this.threadId,
    (threadId, before, signal, revision) =>
      this.readOlderPage(threadId, before, signal, revision),
    async (threadId, signal) => {
      const owner = this.viewOwner;
      this.requireFreshBaseline(threadId);
      // A page read owns neither a live run nor its reducer. Finish that run
      // before a fresh connect applies the replacement to the visible agent.
      const completions = ([this, owner] as unknown[]).filter(
        isRunCompletionAware,
      );
      await Promise.all(
        completions.map((agent) => agent.activeRunCompletionPromise),
      );
      if (signal.aborted || owner.threadId !== threadId) return;
      const parameters = {
        intelligenceRunHistory: "paged" as const,
        tools: [],
      };
      await owner.connectAgent(parameters);
      if (!signal.aborted && this.pendingBaselineThreads?.has(threadId)) {
        throw new Error("Run history replacement did not complete");
      }
    },
  );

  /** Older run pages for display. They do not change the running agent. */
  get intelligenceRunHistory(): IntelligenceRunHistory {
    return this.history;
  }

  /** @internal The proxy owns the visible agent and any active run. */
  ɵbindHistoryView(owner: AbstractAgent): void {
    this.viewOwner = owner;
    this.history.select(owner.threadId);
  }

  /**
   * Counts the runs and connects this agent has started. A stop settles later
   * than it is sent, so it compares this to tell whether a newer run has taken
   * over the agent in the meantime.
   */
  private runGeneration = 0;
  private sharedState: IntelligenceAgentSharedState;

  constructor(
    config: IntelligenceAgentConfig,
    sharedState: IntelligenceAgentSharedState = {
      lastSeenEventIds: new Map<string, string>(),
      lastSeenEventSeqs: new Map<string, EventSequencePosition>(),
    },
  ) {
    super();
    this.config = config;
    this.sharedState = sharedState;
  }

  private readonly historyObserver: AgentSubscriber = {
    // AG-UI skips its typed delta callback for IDs outside the live message list.
    onEvent: ({ event, messages, input }) => {
      if (event.type === EventType.ACTIVITY_DELTA)
        return this.applyOlderActivity(
          event as ActivityDeltaEvent,
          messages,
          input,
        );
    },
    onActivitySnapshotEvent: ({ event, messages, input }) =>
      this.applyOlderActivity(event, messages, input),
    onMessagesSnapshotEvent: ({ event, messages, input }) => {
      if (!event.metadata?.cpki_run_history_page)
        this.history.authoritativeMessages(input.threadId, event, messages);
    },
    onRunStartedEvent: ({ event, input }) =>
      this.history.deliveredInput(input.threadId, event.input?.messages),
    onTextMessageStartEvent: ({ event, input }) =>
      this.history.deliveredNewId(input.threadId, event.messageId),
    onToolCallStartEvent: ({ event, input, messages }) => {
      const parent = messages.find(
        (message) => message.id === event.parentMessageId,
      );
      if (
        parent?.role !== "assistant" &&
        !messages.some(
          (message) =>
            message.role === "assistant" &&
            message.toolCalls?.some((call) => call.id === event.toolCallId),
        )
      )
        this.history.deliveredNewId(
          input.threadId,
          parent
            ? event.toolCallId
            : (event.parentMessageId ?? event.toolCallId),
        );
    },
    onNewMessage: ({ message, messages, input }) => {
      if (input && message.role === "tool")
        this.history.deliveredToolResult(input.threadId, message, messages);
    },
    onReasoningMessageStartEvent: ({ event, input }) => {
      this.history.deliveredNewId(input.threadId, event.messageId, "reasoning");
      if (this.history.hasView(input.threadId))
        this.history.deliveredReasoning(event.messageId);
    },
  };

  /** Reduce an activity in its historical position without adding it to bounded model input. */
  private applyOlderActivity(
    event: ActivityDeltaEvent | ActivitySnapshotEvent,
    messages: readonly Message[],
    input: RunAgentInput,
  ) {
    const older = this.history.getSnapshot().olderMessages;
    if (
      !older.length ||
      messages.some((message) => message.id === event.messageId)
    )
      return;
    const original = older.find(
      (message) =>
        message.id === event.messageId && message.role === "activity",
    );
    if (!original) return;
    const scratch = new IntelligenceAgent(this.config);
    scratch.setMessages([original]);
    return firstValueFrom(
      defaultApplyEvents({ ...input, state: {} }, of(event), scratch, []),
      { defaultValue: undefined },
    ).then((update) => {
      const next = update?.messages?.[0];
      if (next)
        this.history.replaceOlderMessage(input.threadId, original, next);
      return { stopPropagation: true as const };
    });
  }

  /** @internal Apply view-only updates during a run that follows a negotiated connection. */
  async ɵwithRunHistoryObserver<T>(
    owner: AbstractAgent,
    run: () => Promise<T>,
  ): Promise<T> {
    if (!this.history.hasView(owner.threadId)) return run();
    const subscription = owner.subscribe(this.historyObserver);
    try {
      return await run();
    } finally {
      subscription.unsubscribe();
    }
  }

  override runAgent(
    parameters?: RunAgentParameters,
    subscriber?: AgentSubscriber,
  ): Promise<RunAgentResult> {
    return this.ɵwithRunHistoryObserver(this, () =>
      super.runAgent(parameters, subscriber),
    );
  }

  /**
   * Headers sent with the REST join requests (`/connect`, `/run`).
   *
   * Deliberately a public accessor pair rather than a plain read of `config`.
   * `ProxiedCopilotRuntimeAgent` builds its delegate once and caches it for the
   * proxy's lifetime, so a header that changes later (a tenant switch, a
   * rotated bearer) would otherwise never reach the gateway. The accessor is
   * what closes that gap: `syncDelegate` refreshes the delegate before every
   * join, and its `hasHeaders` probe is an `"headers" in agent` check — which a
   * prototype accessor satisfies but a `private config` does not.
   *
   * The setter replaces the config object instead of mutating it because
   * `clone()` hands the same config reference to the copy. An in-place write
   * would therefore have a per-thread clone's headers land on the original's
   * config too. The join path itself would survive that (`syncDelegate`
   * rewrites the headers just before every join), but the re-acquisition inside
   * an already-running pipeline does not go through `syncDelegate` — so a
   * clone's tenant could ride out on the original's socket-error refresh. That
   * is the same cross-tenant leak this accessor exists to prevent.
   */
  get headers(): Record<string, string> | undefined {
    return this.config.headers;
  }

  set headers(headers: Record<string, string> | undefined) {
    this.config = { ...this.config, headers };
  }

  /** Credentials mode for the REST join requests. Live for the same reason as {@link headers}. */
  get credentials(): RequestCredentials | undefined {
    return this.config.credentials;
  }

  set credentials(credentials: RequestCredentials | undefined) {
    this.config = { ...this.config, credentials };
  }

  /** @internal True only while this instance still holds the view for the cursor. */
  ɵhasRunHistoryView(
    threadId: string,
    visibleCount = this.messages.length,
  ): boolean {
    return (
      this.history.hasView(threadId) &&
      this.threadId === threadId &&
      (visibleCount > 0 || this.history.knownEmptyView)
    );
  }

  /** Raw reconnect positions must follow the view once a client accepts paged history. */
  private copyCursorState(): IntelligenceAgentSharedState {
    return {
      lastSeenEventIds: new Map(this.sharedState.lastSeenEventIds),
      lastSeenEventSeqs: new Map(this.sharedState.lastSeenEventSeqs),
    };
  }

  clone(): IntelligenceAgent {
    const hasView = this.ɵhasRunHistoryView(this.threadId);
    const applying = this.applyingHistory?.threadId === this.threadId;
    const copy = new IntelligenceAgent(
      this.config,
      hasView || applying || this.pendingBaselineThreads?.has(this.threadId)
        ? this.copyCursorState()
        : this.sharedState,
    );
    if (this.pendingBaselineThreads)
      copy.pendingBaselineThreads = new Set(this.pendingBaselineThreads);
    if (!hasView && !applying) {
      if (
        this.history.hasTruncatedInput(this.threadId) ||
        this.history.hasPendingCatchup(this.threadId)
      )
        copy.requireFreshBaseline(this.threadId);
      return copy;
    }
    copy.threadId = this.threadId;
    copy.setMessages(this.messages);
    copy.setState(this.state);
    copy.pendingInterrupts = structuredClone_(this.pendingInterrupts);
    // AG-UI can still be waiting for an async subscriber after the server has
    // advanced the checkpoint. Keep the displayed rows and restore a baseline
    // on this copy before using it as model input.
    if (applying) copy.requireFreshBaseline(this.threadId);
    else this.history.copyTo(copy.history);
    return copy;
  }

  /**
   * Override of AbstractAgent.connectAgent that removes the `verifyEvents` step.
   *
   * IntelligenceAgent uses long-lived WebSocket connections rather than
   * request-scoped SSE streams. When connecting to replay historical messages
   * for an existing thread, the connection semantics don't map to a single
   * agent run start/stop cycle: the replayed events may omit the
   * RUN_STARTED/RUN_FINISHED bookends, or carry events from several past runs,
   * either of which makes `verifyEvents` stall or error out.
   *
   * See {@link ɵconnectWithoutEventVerification} for the pipeline itself, which
   * the self-hosted `/connect` path shares for the same reason.
   */
  override async connectAgent(
    parameters?: RunAgentParameters & {
      intelligenceRunHistory?: "paged" | "full";
    },
    subscriber?: AgentSubscriber,
  ): Promise<RunAgentResult> {
    // A run already in flight owns the canonical run id; reuse it so the
    // replay is attributed to that run rather than minting a new one.
    const effectiveParameters =
      parameters?.runId || !this.canonicalRunId
        ? parameters
        : {
            ...parameters,
            runId: this.canonicalRunId,
          };

    return ɵconnectWithoutEventVerification(
      this,
      effectiveParameters,
      subscriber,
      (input, lifecycle) =>
        this.connect(input, lifecycle, parameters?.intelligenceRunHistory),
    );
  }

  /**
   * Detaching ends the connect stream. Events its replay hold still holds are
   * dropped: the reconnect cursor only moves for events passed on, so the next
   * connect asks for them again. Passing them on here would not apply them
   * reliably, because a proxy stops mirroring its delegate before it detaches.
   */
  override async detachActiveRun(): Promise<void> {
    this.activeReplayHold?.discard();
    if (this.applyingHistory && this.viewOwner !== this) {
      // A detached proxy no longer mirrors its delegate. A last queued update
      // can still drain into the delegate after this call.
      const { messages, state, pendingInterrupts } = this;
      // The proxy mirrors interrupts at finalize, which a detach skips.
      if (this.viewOwner.threadId === this.applyingHistory.threadId)
        this.viewOwner.pendingInterrupts = structuredClone_(pendingInterrupts);
      this.applyingHistory.missedProxyUpdate = () =>
        this.messages !== messages ||
        this.state !== state ||
        this.pendingInterrupts !== pendingInterrupts;
    }
    return super.detachActiveRun();
  }

  abortRun(): void {
    const channel = this.activeChannel;
    const runId = this.canonicalRunId;
    if (this.config.threadTransport === "http" && runId) {
      const generation = this.runGeneration;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5_000);
      this.postRuntime("stop", { runId }, controller.signal, this.threadId)
        .then((response) => {
          if (!response.ok)
            throw new Error("Thread stop failed (" + response.status + ")");
        })
        .catch((error) =>
          this.debugLogger?.lifecycle("INTELLIGENCE", "HTTP stop failed", {
            error: String(error),
          }),
        )
        .finally(() => {
          clearTimeout(timeout);
          if (generation === this.runGeneration) return this.detachActiveRun();
        });
      return;
    }
    if (!channel || !runId) {
      void this.detachActiveRun();
      this.cleanup();
      return;
    }

    // Defer cleanup until the push is acknowledged so socket.disconnect()
    // doesn't clear the push buffer before the stop signal is sent.
    // The 5-second fallback handles the case where the socket is down and
    // Phoenix never flushes the buffered push (its .receive("timeout") only
    // fires for pushes that were actually sent but not replied to).
    // detachActiveRun() gracefully tears down the connectAgent() pipeline;
    // cleanup() follows as a safety net for the run() path.
    //
    // The stop can settle up to 10 s from now, when a follow-up run may own
    // the agent, so what it tears down is captured here and clear() runs once.
    // Under ProxiedCopilotRuntimeAgent the gateway's reply never reaches this
    // push: the proxy detaches the run right after it, and Phoenix drops a
    // left channel from its socket at once. The fallback settles the stop,
    // and the push's own timeout fires again later.
    const socket = this.socket;
    const generation = this.runGeneration;
    let settled = false;
    const clear = () => {
      if (settled) return;
      settled = true;
      clearTimeout(fallback);
      if (this.runGeneration === generation) {
        // No run has started since the stop, so everything current is the
        // stopped run's.
        void this.detachActiveRun();
        this.cleanup();
      } else {
        this.cleanupOwned(channel, socket, runId);
      }
    };
    const fallback = setTimeout(clear, 5_000);

    channel
      .push(STOP_RUN_EVENT, { run_id: runId })
      .receive("ok", clear)
      .receive("error", clear)
      .receive("timeout", clear);
  }

  /**
   * Trigger the run via REST, then join the realtime thread channel and relay
   * server-pushed AG-UI events to the Observable subscriber.
   */
  run(input: RunAgentInput): Observable<BaseEvent> {
    if (!isMcpResourceRead(input)) {
      this.runGeneration += 1;
      this.threadId = input.threadId;
      this.canonicalRunId = input.runId;
    }

    this.history.select(input.threadId);
    return defer(() => this.requestJoinCredentials$("run", input)).pipe(
      switchMap((credentials) => {
        if (credentials === null) {
          return throwError(
            () => new Error("REST run request returned no credentials"),
          );
        }

        if ("kind" in credentials) {
          return of(
            {
              type: EventType.RUN_STARTED,
              threadId: credentials.threadId,
              runId: credentials.runId,
            } as BaseEvent,
            {
              type: EventType.RUN_FINISHED,
              threadId: credentials.threadId,
              runId: credentials.runId,
              result: credentials.result,
            } as BaseEvent,
          );
        }

        const canonicalInput = this.applyCanonicalRunIdentity(
          input,
          credentials,
          { fallbackToInputRunId: true },
        );

        return this.observeThread$(canonicalInput, credentials, {
          completeOnRunError: false,
          streamMode: "run",
          paged: true,
        });
      }),
    );
  }

  /**
   * Reconnect to an existing thread by fetching websocket credentials and
   * joining the realtime thread channel.
   */
  /**
   * Reconnect to an existing thread by fetching websocket credentials
   * and joining the realtime thread channel.
   *
   * Note: this method does NOT clear the replay cursor. Whether to
   * request a full historical replay vs. resume from
   * `lastSeenEventId` is a decision the caller (typically
   * `RunHandler.connectAgent`) makes by calling
   * {@link clearReconnectCursor} ahead of time on a fresh thread
   * restore. Same-thread churn re-connects preserve the cursor so the
   * gateway only streams events past it instead of replaying the
   * entire history every time the chat re-opens a socket.
   */
  protected connect(
    input: RunAgentInput,
    lifecycle?: ConnectionReplayLifecycle,
    mode = this.config.intelligenceRunHistory ?? "full",
  ): Observable<BaseEvent> {
    this.runGeneration += 1;
    this.threadId = input.threadId;
    this.canonicalRunId = null;
    // A host can reuse the same logical agent after clearing its UI. An
    // incremental cursor cannot reconstruct an empty view.
    if (
      this.history.hasView(input.threadId) &&
      !this.messages.length &&
      !this.history.knownEmptyView
    ) {
      this.requireFreshBaseline(input.threadId);
    }
    if (mode === "full") this.requireFullReplayIfTruncated(input.threadId);
    this.history.select(input.threadId);
    // A server that stops negotiating must send the full legacy baseline.
    // New gateways select the incremental window using run_history itself.
    const replayCursor = this.connectReplayCursor(input);

    return defer(() =>
      this.requestJoinCredentials$("connect", input, replayCursor),
    ).pipe(
      switchMap((credentials) => {
        if (credentials === null) {
          lifecycle?.onReplayStarted?.();
          lifecycle?.onReplayFinished?.();
          return EMPTY;
        }

        const canonicalInput = this.applyCanonicalRunIdentity(
          input,
          credentials,
          { fallbackToInputRunId: false },
        );

        const events$ = this.observeThread$(canonicalInput, credentials, {
          completeOnRunError: false,
          streamMode: "connect",
          paged: mode === "paged",
          replayCursor,
          lifecycle,
        });
        if (
          !lifecycle?.onHistorySourceError ||
          (mode !== "paged" && !this.history.hasView(input.threadId))
        )
          return events$;
        const failAfterApply = lifecycle.onHistorySourceError;
        // A transport error after a confirmed page must let AG-UI finish that
        // page. A reducer/subscriber error still invalidates its checkpoint.
        return events$.pipe(
          catchError((cause) => {
            if (this.applyingHistory?.lifecycle !== lifecycle)
              return throwError(() => cause);
            failAfterApply(cause);
            return EMPTY;
          }),
        );
      }),
    );
  }

  /**
   * Tear down a specific channel + socket pair that belongs to one pipeline.
   * Only nulls instance references when they still point to the owned resource,
   * and the run ID only while it is still the owner's, so a concurrent
   * pipeline's resources are never clobbered.
   */
  private cleanupOwned(
    ownChannel: Channel | null,
    ownSocket: Socket | null,
    ownRunId: string | null,
  ): void {
    if (ownChannel) {
      ownChannel.leave();
      if (this.activeChannel === ownChannel) {
        this.activeChannel = null;
      }
    }
    if (ownSocket) {
      ownSocket.disconnect();
      if (this.socket === ownSocket) {
        this.socket = null;
      }
    }
    if (this.canonicalRunId === ownRunId) {
      this.canonicalRunId = null;
    }
  }

  private cleanup(): void {
    this.cleanupOwned(this.activeChannel, this.socket, this.canonicalRunId);
  }

  private requestJoinCredentials$(
    mode: "run",
    input: RunAgentInput,
  ): Observable<ThreadJoinCredentials | McpResourceReadResponse>;
  private requestJoinCredentials$(
    mode: "connect",
    input: RunAgentInput,
    replayCursor?: string | null,
  ): Observable<ThreadJoinCredentials | null>;
  private requestJoinCredentials$(
    mode: "run" | "connect",
    input: RunAgentInput,
    replayCursor?: string | null,
  ): Observable<ThreadJoinCredentials | McpResourceReadResponse | null> {
    // In HTTP mode the scoped replay operation is the connect request. A
    // separate credential request would add a round trip without issuing a token.
    if (mode === "connect" && this.config.threadTransport === "http")
      return of({
        transport: "http",
        runHistoryVersion: 1,
        threadId: input.threadId,
        runId: null,
      });
    return defer(async () => {
      try {
        if (
          mode === "run" &&
          !isMcpResourceRead(input) &&
          (this.pendingBaselineThreads?.has(input.threadId) ||
            this.history.hasPendingCatchup(input.threadId))
        ) {
          throw new IntelligenceThreadHistoryChangedError(input.threadId);
        }
        const modelHistory =
          mode === "run"
            ? this.history.modelHistory(input.threadId, input.messages)
            : undefined;
        const body = {
          ...input,
          ...(this.config.threadTransport === "http" && {
            threadTransport: "http",
          }),
          ...(mode === "connect" && this.history.getSnapshot().negotiated
            ? { messages: [], state: {}, tools: [], context: [] }
            : {}),
          ...(modelHistory
            ? {
                forwardedProps: {
                  ...input.forwardedProps,
                  __copilotkitRunHistory: modelHistory,
                },
              }
            : {}),
          ...(mode === "connect"
            ? {
                lastSeenEventId:
                  replayCursor === undefined
                    ? this.getReconnectCursor(input)
                    : replayCursor,
              }
            : {}),
        };
        const response = await this.postRuntime(mode, body);
        if (response.status === 204 && mode === "connect") {
          if (!this.history.hasPendingCatchup(input.threadId))
            this.requireFullReplayIfTruncated(input.threadId);
          if (
            this.pendingBaselineThreads?.has(input.threadId) ||
            this.history.hasPendingCatchup(input.threadId)
          )
            throw new Error("Run history replacement did not complete");
          return null;
        }

        if (response.status === 412 && mode === "run" && modelHistory) {
          this.requireFreshBaseline(input.threadId);
          throw new IntelligenceThreadHistoryChangedError(input.threadId);
        }

        if (response.status === 409 && mode === "run") {
          throw new AgentThreadLockedError(input.threadId);
        }

        if (!response.ok) {
          const text = await response.text().catch(() => "");
          throw new Error(
            text || response.statusText || String(response.status),
          );
        }

        const payload: unknown = await response.json();
        if (
          mode === "run" &&
          isMcpResourceRead(input) &&
          typeof payload === "object" &&
          payload !== null &&
          (payload as { kind?: unknown }).kind === "mcp-resource-read"
        ) {
          const resource = payload as Partial<McpResourceReadResponse>;
          if (
            typeof resource.threadId !== "string" ||
            !resource.threadId ||
            typeof resource.runId !== "string" ||
            !resource.runId
          ) {
            throw new Error("invalid MCP resource response identity");
          }
          return {
            kind: "mcp-resource-read" as const,
            threadId: resource.threadId,
            runId: resource.runId,
            result: resource.result,
          };
        }
        const credentials = this.normalizeJoinCredentials(payload, input);
        if (credentials.runHistoryVersion !== 1)
          this.requireFullReplayIfTruncated(credentials.threadId);
        return credentials;
      } catch (error) {
        if (
          error instanceof AgentThreadLockedError ||
          error instanceof IntelligenceThreadHistoryChangedError
        ) {
          throw error;
        }
        throw new Error(
          `REST ${mode} request failed: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    });
  }

  private normalizeJoinCredentials(
    payload: unknown,
    input: RunAgentInput,
  ): ThreadJoinCredentials {
    const envelope =
      payload && typeof payload === "object"
        ? (payload as Record<string, unknown>)
        : null;
    if (this.config.threadTransport === "http") {
      if (
        envelope?.transport !== "http" ||
        envelope.runHistoryVersion !== 1 ||
        typeof envelope.threadId !== "string" ||
        !envelope.threadId ||
        typeof envelope.runId !== "string" ||
        !envelope.runId
      )
        throw new Error("Invalid HTTP run admission");
      return {
        transport: "http",
        runHistoryVersion: 1,
        threadId: envelope.threadId,
        runId: envelope.runId,
      };
    }
    const realtime =
      envelope?.realtime && typeof envelope.realtime === "object"
        ? (envelope.realtime as Record<string, unknown>)
        : null;

    if (typeof envelope?.joinToken !== "string" || !envelope.joinToken) {
      throw new Error("missing joinToken");
    }

    if (typeof realtime?.clientUrl !== "string" || !realtime.clientUrl) {
      throw new Error("missing realtime.clientUrl");
    }

    if (typeof realtime.topic !== "string" || !realtime.topic) {
      throw new Error("missing realtime.topic");
    }

    return {
      threadId:
        typeof envelope.threadId === "string" && envelope.threadId
          ? envelope.threadId
          : input.threadId,
      runId:
        typeof envelope.runId === "string" && envelope.runId
          ? envelope.runId
          : null,
      joinToken: envelope.joinToken,
      ...(envelope.runHistoryVersion === 1
        ? { runHistoryVersion: 1 as const }
        : {}),
      realtime: {
        clientUrl: realtime.clientUrl,
        topic: realtime.topic,
      },
    };
  }

  private observeThread$(
    input: RunAgentInput,
    credentials: ThreadJoinCredentials,
    options: {
      completeOnRunError: boolean;
      paged: boolean;
      streamMode: "run" | "connect";
      lifecycle?: ConnectionReplayLifecycle;
      channelMode?: "run" | "connect";
      replayCursor?: string | null;
      unopenedRefreshes?: number;
      failedReplays?: number;
    },
  ): Observable<BaseEvent> {
    const {
      unopenedRefreshes: previousUnopened = 0,
      failedReplays: previousFailedReplays = 0,
      ...sessionOptions
    } = options;
    // A new session with fresh credentials, joined in connect mode from the
    // saved cursor.
    const rejoin$ = (counts: {
      unopenedRefreshes: number;
      failedReplays: number;
    }): Observable<BaseEvent> => {
      const replayCursor =
        options.streamMode === "run"
          ? this.getReconnectCursor(input)
          : this.connectReplayCursor(input);
      return this.requestJoinCredentials$("connect", input, replayCursor).pipe(
        switchMap((refreshedCredentials) =>
          refreshedCredentials === null
            ? EMPTY
            : this.observeThread$(
                this.applyCanonicalRunIdentity(input, refreshedCredentials, {
                  fallbackToInputRunId: options.streamMode === "run",
                }),
                refreshedCredentials,
                {
                  ...sessionOptions,
                  channelMode: "connect",
                  replayCursor,
                  ...counts,
                },
              ),
        ),
      );
    };
    return defer(() => {
      let socketOpened = false;
      return this.observeThreadSession$(input, credentials, {
        ...sessionOptions,
        onSocketOpen: () => {
          socketOpened = true;
        },
      }).pipe(
        catchError((error) => {
          // The session left the channel and dropped the history it held; the
          // cursor is back where the join started. Load the history again,
          // and fail the connect if it keeps failing.
          if (error instanceof ContinueRunHistory) {
            return rejoin$({
              unopenedRefreshes: 0,
              failedReplays: 0,
            });
          }
          if (error instanceof ReplayFailedError) {
            // A failure the gateway calls permanent (a thread over a history
            // limit, say) fails the same way on every attempt.
            if (!error.retryable) {
              return throwError(() => new Error(error.message));
            }
            const failedReplays = previousFailedReplays + 1;
            if (failedReplays > MAX_REPLAY_RETRIES) {
              return throwError(
                () =>
                  new Error(
                    `${error.message} Gave up after ${failedReplays} attempts.`,
                  ),
              );
            }
            return timer(replayRetryDelayMs(failedReplays)).pipe(
              switchMap(() =>
                rejoin$({ unopenedRefreshes: previousUnopened, failedReplays }),
              ),
            );
          }
          if (
            "transport" in credentials ||
            !this.isSocketReconnectExhaustedError(error)
          ) {
            return throwError(() => error);
          }

          // A session whose socket opened was a real connection that dropped, so
          // it restarts the count. Sessions that never open mean the realtime
          // endpoint is unavailable, and fresh credentials will not fix that.
          // Only a run is capped: a developer is waiting on its turn. A connect
          // restores history in the background, and nothing retries it after it
          // fails, so it keeps reconnecting until the endpoint recovers.
          const unopenedRefreshes = socketOpened ? 0 : previousUnopened + 1;
          if (
            options.streamMode === "run" &&
            unopenedRefreshes > MAX_UNOPENED_CREDENTIAL_REFRESHES
          ) {
            return throwError(
              () =>
                new Error(
                  `Realtime connection to ${credentials.realtime.clientUrl} never opened ` +
                    `in ${unopenedRefreshes} connection attempts. ` +
                    `The realtime endpoint is unavailable.`,
                ),
            );
          }

          return rejoin$({
            unopenedRefreshes,
            failedReplays: previousFailedReplays,
          });
        }),
      );
    });
  }

  private openSocket$(credentials: PhoenixThreadCredentials) {
    return ɵphoenixSocket$({
      url: credentials.realtime.clientUrl,
      options: {
        params: {
          ...this.config.socketParams,
          // Tells the gateway which client it serves, so it can keep
          // older clients on behavior they handle (for example, sending a
          // thread's history only once it has read all of it).
          copilotkit_version: COPILOTKIT_VERSION,
          join_token: credentials.joinToken,
        },
        reconnectAfterMs: phoenixExponentialBackoff(100, 10_000),
        rejoinAfterMs: phoenixExponentialBackoff(1_000, 30_000),
      },
    });
  }

  /** Only the configured customer runtime receives browser headers and cookies. */
  private postRuntime(
    mode: "connect" | "run" | "stop",
    body: Record<string, unknown>,
    signal?: AbortSignal,
    stopThreadId?: string,
  ): Promise<Response> {
    const single = this.config.transport === "single";
    const path = single
      ? this.config.runtimeUrl
      : this.buildRuntimeUrl(mode) +
        (stopThreadId ? "/" + encodeURIComponent(stopThreadId) : "");
    return (this.config.fetch ?? globalFetch)(path, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json", ...this.headers },
      ...(this.credentials ? { credentials: this.credentials } : {}),
      ...(signal && { signal }),
      body: JSON.stringify(
        single
          ? {
              method: "agent/" + mode,
              params: {
                agentId: this.config.agentId,
                ...(stopThreadId && { threadId: stopThreadId }),
              },
              body,
            }
          : body,
      ),
    });
  }

  private async readHttpReplay(
    input: RunAgentInput,
    query: HttpThreadReplayRequest,
    signal: AbortSignal,
  ): Promise<unknown> {
    const response = await this.postRuntime(
      "connect",
      {
        threadId: input.threadId,
        runId: input.runId,
        messages: [],
        state: {},
        tools: [],
        context: [],
        forwardedProps: {},
        threadTransport: "http",
        threadReplay: query,
      },
      signal,
    );
    if (
      (response.status === 404 || response.status === 204) &&
      query.streamMode === "connect" &&
      !query.cursor &&
      !query.lastSeenEventId &&
      !query.runHistory?.after &&
      !query.runHistory?.before &&
      !query.runHistory?.watermark &&
      !this.history.hasView(input.threadId) &&
      !this.pendingBaselineThreads?.has(input.threadId)
    )
      return {
        events: [],
        nextCursor: null,
        latestEventId: null,
        activeRunId: null,
        lockFree: true,
        historyWindow: null,
      };
    if (!response.ok || response.status === 204)
      throw new ThreadReplayHttpError(
        response.status,
        (await response.text()) ||
          "HTTP thread replay failed (" + response.status + ")",
      );
    return response.json();
  }

  private threadSession(
    input: RunAgentInput,
    credentials: ThreadJoinCredentials,
    params: () => Record<string, unknown>,
    own?: {
      socket: (socket: Socket) => void;
      channel: (channel: Channel) => void;
      opened?: () => void;
      active: (runId: string | null) => void;
      httpRequest: (query: HttpThreadReplayRequest) => void;
    },
  ): ThreadReplaySession {
    if ("transport" in credentials)
      return httpThreadReplaySession(
        () => {
          const p = params();
          return {
            streamMode: p.stream_mode === "run" ? "run" : "connect",
            ...(typeof p.run_id === "string" && { runId: p.run_id }),
            ...(typeof p.last_seen_event_id === "string" && {
              lastSeenEventId: p.last_seen_event_id,
            }),
            ...(p.run_history && typeof p.run_history === "object"
              ? { runHistory: p.run_history as Record<string, unknown> }
              : {}),
          };
        },
        (query, signal) => this.readHttpReplay(input, query, signal),
        (runId) => own?.active(runId),
        (query) => own?.httpRequest(query),
        (reason) => {
          if (!own) return;
          if (reason === "invalid") this.requireFreshBaseline(input.threadId);
          else this.history.awaitCatchup(input.threadId);
        },
      );
    const socket$ = this.openSocket$(credentials).pipe(
      tap(({ socket }) => own?.socket(socket as Socket)),
      shareReplay({ bufferSize: 1, refCount: true }),
    );
    const channel$ = ɵphoenixChannel$({
      socket$,
      topic: credentials.realtime.topic,
      params,
    }).pipe(
      tap(({ channel }) => own?.channel(channel as Channel)),
      shareReplay({ bufferSize: 1, refCount: true }),
    );
    return {
      observe: <T>(name: string) =>
        channel$.pipe(
          switchMapOperator(({ channel }) =>
            this.observeChannelEvent$<T>(channel, name),
          ),
        ),
      start$: this.joinThreadChannel$(channel$),
      health$: this.observeSocketHealth$(socket$, own?.opened),
      socketErrors$: ɵobservePhoenixSocketSignals$(socket$).pipe(
        filter((signal) => signal.type === "error"),
      ),
    };
  }

  /** Acquire a fresh read credential and close this independent socket at the page boundary. */
  private async readOlderPage(
    threadId: string,
    before: string,
    signal: AbortSignal,
    revision?: string,
  ) {
    if (signal.aborted) throw new Error("Page request cancelled");
    const input: RunAgentInput = {
      threadId,
      runId: randomUUID(),
      state: {},
      messages: [],
      tools: [],
      context: [],
      forwardedProps: {},
    };
    const credentials = await firstValueFrom(
      this.requestJoinCredentials$("connect", input, null),
    );
    if (
      signal.aborted ||
      !credentials ||
      credentials.threadId !== threadId ||
      credentials.runHistoryVersion !== 1
    ) {
      throw new Error("Run history is unavailable for this thread");
    }
    const session = this.threadSession(input, credentials, () => ({
      stream_mode: "connect",
      last_seen_event_id: null,
      run_history: { version: 1, before, ...(revision ? { revision } : {}) },
    }));
    const events: BaseEvent[] = [];
    const failure$ = new Subject<never>();
    const deadline = new RunHistoryCheckpointDeadline(() =>
      failure$.error(new Error("Gateway did not confirm the run history page")),
    );
    deadline.start();
    const page = await firstValueFrom(
      merge(
        session.observe<BaseEvent>(CLIENT_AG_UI_EVENT).pipe(
          tap((event) => {
            deadline.progress();
            events.push(event);
          }),
          ignoreElements(),
        ),
        session
          .observe(REPLAY_FAILED_EVENT)
          .pipe(
            mergeMap((payload) =>
              throwError(
                () =>
                  new Error(
                    "Run history page failed (" +
                      replayFailureReason(payload) +
                      ")",
                  ),
              ),
            ),
          ),
        session
          .observe("phx_error")
          .pipe(
            mergeMap(() =>
              throwError(() => new Error("Run history page disconnected")),
            ),
          ),
        session.observe(REPLAY_COMPLETE_EVENT).pipe(
          map((payload) => {
            const checkpoint = readRunHistoryPage(payload);
            if (!checkpoint) {
              this.requireFullReplayIfTruncated(threadId);
              throw new Error("Gateway did not confirm the run history page");
            }
            return checkpoint;
          }),
        ),
        failure$,
        session.health$,
        session.start$,
      ).pipe(
        takeUntil(fromEvent(signal, "abort")),
        finalize(() => deadline.stop()),
      ),
    );
    const scratch = new IntelligenceAgent(this.config);
    scratch.threadId = threadId;
    await ɵconnectWithoutEventVerification(
      scratch,
      undefined,
      undefined,
      (_input, lifecycle) => {
        lifecycle.onRunHistory?.(scratch.history.projection);
        return from(events);
      },
    );
    return { page, messages: scratch.messages };
  }

  /** A transport checkpoint becomes safe to clone after the AG-UI apply pipeline drains. */
  private trackHistoryDelivery(
    threadId: string,
    lifecycle?: ConnectionReplayLifecycle,
  ): void {
    if (
      !lifecycle?.onHistoryDelivery ||
      this.applyingHistory?.lifecycle === lifecycle
    )
      return;
    const delivery: HistoryDelivery = {
      threadId,
      lifecycle,
    };
    this.applyingHistory = delivery;
    lifecycle.onHistoryDelivery((applied) => {
      if (this.applyingHistory !== delivery) return;
      if (!applied || delivery.missedProxyUpdate?.())
        this.requireFreshBaseline(threadId);
      this.applyingHistory = undefined;
    });
  }

  private observeThreadSession$(
    input: RunAgentInput,
    credentials: ThreadJoinCredentials,
    options: {
      completeOnRunError: boolean;
      paged: boolean;
      streamMode: "run" | "connect";
      lifecycle?: ConnectionReplayLifecycle;
      channelMode?: "run" | "connect";
      replayCursor?: string | null;
      onSocketOpen?: () => void;
    },
  ): Observable<BaseEvent> {
    return defer(() => {
      options.lifecycle?.onReplayStarted?.();
      // Capture references to the socket and channel created by THIS pipeline
      // so the finalize closure only tears down its own resources.  Without
      // this, a fire-and-forget detachActiveRun() from run-handler can race:
      // the old pipeline's deferred cleanup reads from `this.socket` /
      // `this.activeChannel`, which by then may already point to the NEW
      // pipeline's resources — destroying the live connection and preventing
      // the stop signal from ever reaching the backend.
      let ownSocket: Socket | null = null;
      let ownChannel: Channel | null = null;
      // The canonical run ID this pipeline joined under, set just before it.
      let ownRunId = this.canonicalRunId;
      const generation = this.runGeneration;

      // Silence after replay may mean a long-running agent or an unavailable
      // thread-lock lookup. Diagnose it without declaring an active run idle.
      let replayFinished = false;
      let warnedAboutIdle = false;
      let idleWarning: ReturnType<typeof setTimeout> | undefined;
      const clearIdleWarning = () => {
        clearTimeout(idleWarning);
        idleWarning = undefined;
      };
      const scheduleIdleWarning = () => {
        clearIdleWarning();
        if (
          options.streamMode !== "connect" ||
          !replayFinished ||
          warnedAboutIdle
        )
          return;
        idleWarning = setTimeout(() => {
          warnedAboutIdle = true;
          this.debugLogger?.lifecycle(
            "INTELLIGENCE",
            "No progress or stream_idle for 30 seconds after replay_complete; the run may still be active or its status unavailable.",
            { threadId: input.threadId },
          );
        }, CONNECT_IDLE_WARNING_MS);
      };

      const sessionCursor: ThreadSessionCursorState = {
        latest: null,
        delivered: { runs: new Map(), unnumberedIds: new Set<string>() },
      };
      const advanceCursor = (event: BaseEvent) => {
        if (!this.updateLastSeenEventId(input.threadId, event)) return false;
        sessionCursor.latest = this.readEventId(event);
        return true;
      };
      const advanceArchiveCursor = (event: BaseEvent) => {
        if (!advanceCursor(event) || !sessionCursor.latest) return;
        const position = this.readEventSequencePosition(event);
        const source = event as BaseEvent & { run_id?: string; runId?: string };
        const runId = position?.runId ?? source.run_id ?? source.runId;
        if (runId)
          this.history.delivered(input.threadId, {
            runId,
            eventId: sessionCursor.latest,
            ...(position && { seq: position.seq }),
          });
      };
      let activeCursor =
        options.streamMode === "run" && this.history.hasView(input.threadId)
          ? advanceArchiveCursor
          : advanceCursor;
      // Old credentials bind the original cursor callback once. Its hot path reads no archive state.
      const track = this.trackDelivered(
        input.threadId,
        sessionCursor,
        options.paged && credentials.runHistoryVersion === 1
          ? (event) => activeCursor(event)
          : advanceCursor,
      );
      let reconnectCursor = this.readDurableEventId(
        options.replayCursor === undefined
          ? this.getReconnectCursor(input)
          : options.replayCursor,
      );
      let replacingView =
        options.streamMode === "connect" &&
        this.pendingBaselineThreads?.has(input.threadId);
      const initialParams = this.createThreadChannelParams(
        input,
        options.channelMode ?? options.streamMode,
        options.replayCursor,
        options.paged ? credentials.runHistoryVersion : undefined,
        options.streamMode === "run",
      );
      let pageRequest = initialParams;
      const needsPageCheckpoint =
        options.streamMode === "connect" && Boolean(initialParams.run_history);
      const checkpointFailure$ = needsPageCheckpoint
        ? new Subject<never>()
        : undefined;
      const deadline =
        checkpointFailure$ &&
        new RunHistoryCheckpointDeadline(() => {
          replayHold.discard();
          if (this.history.hasView(input.threadId))
            this.history.awaitCatchup(input.threadId);
          else this.requireFreshBaseline(input.threadId);
          checkpointFailure$.error(
            new Error("Gateway did not confirm the run history checkpoint"),
          );
        });
      let startingAttempt = true;
      // phoenix.js calls this on the first join and again on every rejoin of
      // the same channel (after `phx_error`, or after the socket reconnects on
      // its own). Re-sending the first join's params would ask the gateway to
      // replay from where this session started: a run stream would get its
      // RUN_STARTED again and fail AG-UI verification, and the replayed events
      // would move the cursor back. Once this session holds a durable cursor,
      // a rejoin resumes from it in connect mode, as the credential-refresh
      // path does. Run mode cannot resume: the gateway ignores
      // `last_seen_event_id` there and always replays the run from its start.
      // Client-side run semantics follow `options.streamMode`, not the channel
      // mode, so run completion, run errors and stop are unchanged.
      const params = () => {
        if (startingAttempt) {
          startingAttempt = false;
          deadline?.start();
        }
        if (sessionCursor.latest === null) return initialParams;
        reconnectCursor = sessionCursor.latest;
        pageRequest = this.createThreadChannelParams(
          input,
          "connect",
          sessionCursor.latest,
          options.paged ? credentials.runHistoryVersion : undefined,
          options.streamMode === "run",
        );
        return pageRequest;
      };
      const session = this.threadSession(input, credentials, params, {
        httpRequest: (q) => {
          pageRequest = {
            stream_mode: q.streamMode,
            last_seen_event_id: q.lastSeenEventId ?? null,
            run_history: q.runHistory,
          };
        },
        socket: (socket) => {
          ownSocket = socket;
          this.socket = socket;
        },
        channel: (channel) => {
          ownChannel = channel;
          this.activeChannel = channel;
        },
        opened: options.onSocketOpen,
        active: (runId) => {
          if (
            options.streamMode === "connect" &&
            this.threadId === input.threadId &&
            generation === this.runGeneration
          )
            this.canonicalRunId = ownRunId = runId;
        },
      });
      let latestObservedReplayCursor: string | null = null;
      const observeReplayEvent = (payload: BaseEvent) => {
        latestObservedReplayCursor =
          this.readEventId(payload) ?? latestObservedReplayCursor;
        scheduleIdleWarning();
      };
      const threadEvents$ = this.observeThreadEvents$(
        session.observe<BaseEvent>(CLIENT_AG_UI_EVENT),
        options,
        track,
      ).pipe(
        tap(
          deadline
            ? (event) => {
                deadline.progress();
                observeReplayEvent(event);
              }
            : observeReplayEvent,
        ),
        share(),
      );
      const controlCursor: ControlCursorState = {
        applied: null,
        replayFailed: false,
      };
      // A connect releases confirmed replay in one burst. Only a full join can
      // use the legacy idle fallback. A rejoin drops the previous epoch's hold.
      const replayHold = new ReplayHold<BaseEvent>(
        options.streamMode === "connect",
      );
      this.activeReplayHold = replayHold;
      // On replay_failed the gateway may already have streamed part of the
      // history, and the live events it sends next would follow a gap. A
      // connect drops what it holds, puts the cursor back where the join
      // started, and ends this session with ReplayFailedError, which leaves
      // the channel before anything else arrives; `observeThread$` then loads
      // the history again from that cursor. The gateway only repeats a cursor
      // it has, and a first open has none.
      const replayFailed$ = session.observe(REPLAY_FAILED_EVENT).pipe(
        tap((payload) => {
          controlCursor.replayFailed = true;
          replayHold.discard();
          // Ending the stream here skips the replay_complete that would
          // restore the join's checkpoint, so restore it now. Otherwise an
          // event that advanced the cursor makes the next join skip the
          // history this replay failed to deliver.
          const history = pageRequest.run_history as
            | { watermark?: unknown; before?: string; after?: string }
            | undefined;
          // On the first paged join, the gateway treats a legacy event ID
          // without a before/after cursor as a watermark too.
          if (
            ((history &&
              (history.watermark ||
                (pageRequest.last_seen_event_id &&
                  !history.before &&
                  !history.after))) ||
              ("transport" in credentials &&
                options.streamMode === "run" &&
                pageRequest.last_seen_event_id)) &&
            replayFailureReason(payload) === "archive_watermark_unknown"
          ) {
            this.requireFreshBaseline(input.threadId);
            if (options.streamMode === "connect")
              throw new ContinueRunHistory();
          }
          this.resetLastSeenEventId(input.threadId, reconnectCursor);
          // A live run cannot continue from an incomplete replay: the events
          // after it would be verified against a lifecycle missing its start.
          // Settle the client run without stopping the one on the server.
          // Keyed on streamMode, because refreshed run credentials join with
          // the connect channel mode while still following a live run.
          if (options.streamMode === "run") {
            // `input` carries the canonical identity: a run stream keeps its
            // own run ID when refreshed credentials omit one.
            throw new IntelligenceReplayFailedError(
              input.threadId,
              input.runId ?? null,
            );
          }
        }),
        mergeMap((payload) =>
          options.streamMode === "connect"
            ? throwError(
                () =>
                  new ReplayFailedError(
                    replayFailureReason(payload),
                    replayFailureRetryable(payload),
                  ),
              )
            : EMPTY,
        ),
      );
      // Controls are scoped to each replay epoch, not cached across rejoin.
      // Hand on the held history before the phase changes (these events are
      // history, and a RUN_ERROR among them must not count as live) and before
      // the control frame's cursor is saved, which covers them.
      const commitReplacement = () => {
        this.history.reset(input.threadId);
        this.clearDurablePosition(input.threadId);
        if (replacingView) {
          this.pendingBaselineThreads?.delete(input.threadId);
          replacingView = false;
        }
      };
      const rollbackToFullHistory = () => {
        if (options.streamMode !== "connect") return;
        activeCursor = advanceCursor;
        if (replacingView || this.history.hasView(input.threadId)) {
          this.trackHistoryDelivery(input.threadId, options.lifecycle);
          commitReplacement();
          options.lifecycle?.onFullHistory?.();
        }
      };
      let page: RunHistoryPage | undefined;
      const replayComplete$ = this.observeControlEvent$(
        input.threadId,
        session.observe(REPLAY_COMPLETE_EVENT),
        controlCursor,
        sessionCursor,
        (payload) => {
          page = undefined;
          if (options.paged && credentials.runHistoryVersion === 1) {
            if (options.streamMode === "connect") {
              const after = (
                pageRequest.run_history as { after?: string } | undefined
              )?.after;
              page = this.readReplayCheckpoint(input.threadId, payload, after);
            } else {
              page = readRunHistoryPage(payload);
            }
          }
          deadline?.stop();
          if (page) {
            if (options.streamMode === "connect") {
              // Clones created before negotiation still share the legacy raw
              // cursor map. The page about to advance it belongs to this view.
              if (!this.history.hasView(input.threadId))
                this.sharedState = this.copyCursorState();
              this.trackHistoryDelivery(input.threadId, options.lifecycle);
            }
            if (
              options.streamMode === "connect" &&
              (replacingView || page.resetView)
            ) {
              // The gateway has confirmed a replacement. Until now the prior
              // committed view, model boundary, and older-page retry remained valid.
              commitReplacement();
            }
            activeCursor = advanceArchiveCursor;
            options.lifecycle?.onRunHistory?.(this.historyObserver);
            options.lifecycle?.onRunHistory?.(this.history.projection);
          } else {
            rollbackToFullHistory();
          }
          replayHold.release();
        },
      ).pipe(
        // Notify before idle completion can unsubscribe other observers.
        tap(() => {
          if (options.streamMode === "connect" && page) {
            this.history.accept(input.threadId, page);
            if (page.hasNewer) throw new ContinueRunHistory();
          }
          replayFinished = true;
          scheduleIdleWarning();
          options.lifecycle?.onReplayFinished?.();
        }),
        share(),
      );
      const streamIdle$ = this.observeControlEvent$(
        input.threadId,
        session.observe(STREAM_IDLE_EVENT),
        controlCursor,
        sessionCursor,
        () => {
          // Idle can precede the checkpoint. Neither those frames nor the
          // idle's raw cursor belong to a confirmed page yet.
          if (!replayFinished && needsPageCheckpoint) return false;
          if (
            replayFinished ||
            (!replacingView && !this.history.hasView(input.threadId))
          )
            replayHold.release();
        },
      ).pipe(share());
      const replayRestart$ = merge(
        this.observeControlEvent$(
          input.threadId,
          session.observe("phx_error"),
          controlCursor,
          sessionCursor,
        ),
        session.socketErrors$,
      ).pipe(
        tap(() => {
          // A normal transport close can emit phx_error without a rejoin.
          // Keep the active deadline; a previously confirmed page starts one now.
          if (replayFinished) deadline?.start();
          replayFinished = false;
          startingAttempt = true;
          warnedAboutIdle = false;
          clearIdleWarning();
          // Phoenix rejoins from the last event passed on (see `params`), and
          // nothing held has been, so the gateway sends the history held so
          // far again. Drop the held copy.
          if (options.streamMode === "connect") {
            replayHold.discard();
            replayHold.hold();
          }
          options.lifecycle?.onReplayStarted?.();
        }),
        share(),
      );
      const streamIdleCompletion$ =
        options.streamMode === "connect"
          ? replayRestart$.pipe(
              startWith(null),
              switchMap(() =>
                merge(
                  combineLatest([
                    replayComplete$.pipe(take(1)),
                    streamIdle$.pipe(take(1)),
                  ]),
                  checkpointFailure$ ??
                    streamIdle$.pipe(
                      take(1),
                      filter((payload) =>
                        this.canFallbackCompleteConnect(
                          payload,
                          reconnectCursor,
                          latestObservedReplayCursor,
                        ),
                      ),
                      switchMap(() =>
                        timer(CONNECT_STREAM_IDLE_REPLAY_FALLBACK_MS),
                      ),
                      tap(() => {
                        if (!replayFinished) {
                          rollbackToFullHistory();
                          replayHold.release();
                        }
                        this.debugLogger?.lifecycle(
                          "INTELLIGENCE",
                          "Completing connection on stream_idle fallback without replay_complete.",
                          {
                            threadId: input.threadId,
                            fallbackMs: CONNECT_STREAM_IDLE_REPLAY_FALLBACK_MS,
                          },
                        );
                      }),
                    ),
                ),
              ),
              take(1),
              shareReplay({ bufferSize: 1, refCount: true }),
            )
          : EMPTY;
      const threadCompleted$ = threadEvents$.pipe(
        ignoreElements(),
        endWith(null),
        take(1),
      );
      const terminal$ = merge(threadCompleted$, streamIdleCompletion$);

      return merge(
        // Install replay/idle observers before joining the channel.
        replayFailed$.pipe(ignoreElements(), takeUntil(terminal$)),
        replayComplete$.pipe(ignoreElements(), takeUntil(terminal$)),
        session.start$.pipe(takeUntil(terminal$)),
        session.health$.pipe(takeUntil(terminal$)),
        // The reconnect cursor follows the events passed on, not the events
        // received: whatever the hold drops was never passed on, so the next
        // join asks for it again.
        // A run stream is not held and tracks its events as they arrive
        // (see observeThreadEvents$).
        options.streamMode === "connect"
          ? replayHold
              .through(threadEvents$.pipe(takeUntil(streamIdleCompletion$)))
              .pipe(track)
          : threadEvents$.pipe(takeUntil(streamIdleCompletion$)),
        streamIdleCompletion$.pipe(
          ignoreElements(),
          takeUntil(threadCompleted$),
        ),
      ).pipe(
        finalize(() => {
          deadline?.stop();
          clearIdleWarning();
          if (this.activeReplayHold === replayHold) {
            this.activeReplayHold = null;
          }
          this.cleanupOwned(ownChannel, ownSocket, ownRunId);
        }),
      );
    });
  }

  private joinThreadChannel$(
    channel$: Observable<ɵPhoenixChannelSession>,
  ): Observable<never> {
    return ɵjoinPhoenixChannel$(channel$);
  }

  private observeSocketHealth$(
    socket$: Observable<ɵPhoenixSocketSession>,
    onSocketOpen?: () => void,
  ): Observable<never> {
    return ɵobservePhoenixSocketHealth$(
      ɵobservePhoenixSocketSignals$(socket$).pipe(
        tap((signal) => {
          if (signal.type === "open") onSocketOpen?.();
        }),
      ),
      5,
    );
  }

  /**
   * Drops durable events this session already passed on, and moves the
   * thread's cursor and the session's to each event that is passed on.
   *
   * A durable event this session already delivered is a replay, for example
   * from a gateway that replays after a rejoin. Delivering it again would
   * duplicate content or fail verification (a second RUN_STARTED).
   */
  private trackDelivered(
    threadId: string,
    sessionCursor: ThreadSessionCursorState,
    advance: (event: BaseEvent) => void,
  ): MonoTypeOperatorFunction<BaseEvent> {
    return (events$) =>
      events$.pipe(
        filter((payload) => {
          const eventId = this.readEventId(payload);
          if (eventId === null) return true;
          if (this.markDelivered(sessionCursor.delivered, eventId, payload)) {
            return true;
          }
          this.debugLogger?.lifecycle(
            "INTELLIGENCE",
            "Dropping a replayed event this connection already delivered.",
            { threadId, eventId, type: payload.type },
          );
          return false;
        }),
        tap(advance),
      );
  }

  /**
   * A run stream tracks its events here, before a repeated RUN_FINISHED or
   * RUN_ERROR could end it. A connect holds its replayed history first and
   * tracks what the hold passes on (see observeThreadSession$): events the
   * hold drops were never delivered, and the gateway must send them again.
   */
  private observeThreadEvents$(
    events$: Observable<BaseEvent>,
    options: { completeOnRunError: boolean; streamMode: "run" | "connect" },
    track: MonoTypeOperatorFunction<BaseEvent>,
  ): Observable<BaseEvent> {
    return events$.pipe(
      options.streamMode === "run"
        ? track
        : (events$: Observable<BaseEvent>) => events$,
      // Only the run stream goes through AG-UI 1.0 enforcement, which would
      // strip these fields with a warning each. Replays stay as sent.
      map((payload) =>
        options.streamMode === "run"
          ? stripIntelligenceRoutingFields(payload)
          : payload,
      ),
      mergeMap(
        (payload) =>
          this.createThreadNotifications(payload, {
            completeOnRunError: options.completeOnRunError,
            completeOnRunFinished: options.streamMode === "run",
            errorOnRunError: options.streamMode === "run",
          }) as ObservableNotification<BaseEvent>[],
      ),
      dematerialize(),
    );
  }

  /**
   * Observe a control frame. An unconfirmed idle returns false from beforeCursor
   * so it cannot advance the durable position before the matching checkpoint.
   */
  private observeControlEvent$(
    threadId: string,
    events$: Observable<unknown>,
    controlCursor: ControlCursorState,
    sessionCursor: ThreadSessionCursorState,
    beforeCursor?: (payload: unknown) => boolean | void,
  ): Observable<unknown> {
    return events$.pipe(
      tap((payload) => {
        if (beforeCursor?.(payload) === false) return;
        const applied = this.updateLastSeenEventIdFromControl(
          threadId,
          payload,
          controlCursor,
        );
        if (applied !== null) sessionCursor.latest = applied;
      }),
    );
  }

  private observeChannelEvent$<T>(
    channel: ɵPhoenixChannelLike,
    eventName: string,
  ): Observable<T> {
    return ɵobservePhoenixEvent$<T>(channel, eventName);
  }

  private createThreadNotifications(
    payload: BaseEvent,
    options: {
      completeOnRunError: boolean;
      completeOnRunFinished: boolean;
      errorOnRunError: boolean;
    },
  ): Array<Notification<BaseEvent>> {
    if (payload.type === EventType.RUN_FINISHED) {
      return options.completeOnRunFinished
        ? [Notification.createNext(payload), Notification.createComplete()]
        : [Notification.createNext(payload)];
    }

    if (payload.type === EventType.RUN_ERROR) {
      const errorMessage =
        (payload as BaseEvent & { message?: string }).message ?? "Run error";

      return options.completeOnRunError
        ? [Notification.createNext(payload), Notification.createComplete()]
        : options.errorOnRunError
          ? [
              Notification.createNext(payload),
              Notification.createError(new Error(errorMessage)),
            ]
          : [Notification.createNext(payload)];
    }

    return [Notification.createNext(payload)];
  }

  private buildRuntimeUrl(mode: "run" | "connect" | "stop"): string {
    const path = `${this.config.runtimeUrl}/agent/${encodeURIComponent(this.config.agentId)}/${mode}`;
    const origin =
      typeof window !== "undefined" && window.location
        ? window.location.origin
        : "http://localhost";

    return new URL(path, new URL(this.config.runtimeUrl, origin)).toString();
  }

  private createThreadChannelParams(
    input: RunAgentInput,
    streamMode: "run" | "connect",
    replayCursor?: string | null,
    runHistoryVersion?: 1,
    followsActiveRun = false,
  ): Record<string, unknown> {
    if (streamMode === "run")
      return { stream_mode: "run", run_id: input.runId };
    const cursor =
      replayCursor === undefined
        ? this.getReconnectCursor(input)
        : replayCursor;
    const params = {
      stream_mode: "connect",
      last_seen_event_id:
        !followsActiveRun && this.history.hasView(input.threadId)
          ? null
          : cursor,
    };
    if (runHistoryVersion !== 1) return params;
    const history =
      !followsActiveRun && this.pendingBaselineThreads?.has(input.threadId)
        ? { version: 1 }
        : this.history.request();
    const position = this.sharedState.lastSeenEventSeqs?.get(input.threadId);
    // A brand-new thread can start streaming its first run before a history
    // page has ever been negotiated. Its first reconnect still needs raw frames.
    if (
      followsActiveRun &&
      !this.history.getSnapshot().negotiated &&
      cursor &&
      position
    ) {
      return {
        ...params,
        run_history: {
          ...history,
          watermark: {
            runId: position.runId,
            eventId: cursor,
            seq: position.seq,
          },
        },
      };
    }
    return { ...params, run_history: history };
  }

  /** A malformed negotiated checkpoint cannot confirm a new model boundary or safely advance a cursor. */
  private readReplayCheckpoint(
    threadId: string,
    payload: unknown,
    after?: string,
  ): RunHistoryPage | undefined {
    try {
      const page = readRunHistoryPage(payload);
      if (
        page?.hasNewer &&
        (!page.newerCursor || page.newerCursor === after || page.watermark)
      ) {
        throw new Error("Run history did not advance to a completed turn");
      }
      return page;
    } catch (error) {
      this.requireFreshBaseline(threadId);
      throw error;
    }
  }

  /** Keep the visible page, retry cursor, and model guard until a valid replacement arrives. */
  private requireFreshBaseline(threadId: string): void {
    (this.pendingBaselineThreads ??= new Set()).add(threadId);
  }

  /** A full-only peer cannot rebuild a partial model input from a browser marker. */
  private requireFullReplayIfTruncated(threadId: string): void {
    if (
      this.history.hasTruncatedInput(threadId) ||
      this.history.hasPendingCatchup(threadId)
    )
      this.requireFreshBaseline(threadId);
  }

  /** A connect using run history must also work against an older peer that replays by event ID. */
  private connectReplayCursor(input: RunAgentInput): string | null {
    if (
      this.pendingBaselineThreads?.has(input.threadId) ||
      this.history.hasView(input.threadId)
    )
      return null;
    return this.getReconnectCursor(input);
  }

  private getLastSeenEventId(threadId: string): string | null {
    return this.sharedState.lastSeenEventIds.get(threadId) ?? null;
  }

  private getReconnectCursor(input: RunAgentInput): string | null {
    return this.getLastSeenEventId(input.threadId);
  }

  /**
   * Drop the cached `lastSeenEventId` cursor for `threadId` so the
   * next connect to that topic asks the gateway for a full historical
   * replay (rather than resuming). Public because
   * `RunHandler.connectAgent` calls it on a detected thread switch
   * to rebuild local state from scratch, and skips it on same-thread
   * churn so the gateway can resume.
   */
  public clearReconnectCursor(threadId: string): void {
    this.clearDurablePosition(threadId);
    if (this.threadId !== threadId) return;
    this.requireFullReplayIfTruncated(threadId);
    if (!this.pendingBaselineThreads?.has(threadId))
      this.history.reset(threadId);
  }

  private clearDurablePosition(threadId: string): void {
    this.sharedState.lastSeenEventIds.delete(threadId);
    this.sharedState.lastSeenEventSeqs?.delete(threadId);
  }

  /**
   * Move the thread's cursor to `payload`'s durable event id. Returns whether
   * it moved.
   *
   * The cursor never moves back within a run: an event whose `cpki_event_seq`
   * is at or below the one already recorded for the same run is a replay, and
   * is ignored. `cpki_event_seq` is ordered per run only, so an event of
   * another run, or one without a run id or sequence, cannot be compared and
   * moves the cursor as before (the gateway delivers thread history in order).
   */
  private updateLastSeenEventId(threadId: string, payload: BaseEvent): boolean {
    const eventId = this.readEventId(payload);
    if (!eventId) {
      return false;
    }

    const position = this.readEventSequencePosition(payload);
    const seqs = this.sharedState.lastSeenEventSeqs;
    const previous = seqs?.get(threadId);
    if (
      position &&
      previous &&
      position.runId === previous.runId &&
      position.seq <= previous.seq
    ) {
      return false;
    }

    this.advanceLastSeenEventId(threadId, eventId);
    if (position) {
      seqs?.set(threadId, position);
    } else {
      seqs?.delete(threadId);
    }
    return true;
  }

  private updateLastSeenEventIdFromControl(
    threadId: string,
    payload: unknown,
    controlCursor: ControlCursorState,
  ): string | null {
    const eventId = this.readControlEventId(payload);
    if (!eventId) {
      return null;
    }

    // An older gateway repeats the join's history checkpoint on every control
    // frame, also on stream_idle after live events moved past it. A repeat is
    // stale and must not replace the newer event cursor, or the next join
    // replays those live events again. After replay_failed the gateway repeats
    // the prior cursor on purpose, so the next join retries the failed history.
    if (eventId === controlCursor.applied && !controlCursor.replayFailed) {
      return null;
    }

    controlCursor.applied = eventId;
    this.advanceLastSeenEventId(threadId, eventId);
    return eventId;
  }

  private advanceLastSeenEventId(threadId: string, eventId: string): void {
    this.sharedState.lastSeenEventIds.set(threadId, eventId);
  }

  /**
   * Put the reconnect cursor back to `eventId`, or to none. The sequence
   * guard goes with it: it still holds the event that moved the cursor, and
   * would ignore the same events when the next join replays them.
   */
  private resetLastSeenEventId(threadId: string, eventId: string | null): void {
    if (eventId === null) {
      this.sharedState.lastSeenEventIds.delete(threadId);
      this.sharedState.lastSeenEventSeqs?.delete(threadId);
      return;
    }
    this.advanceLastSeenEventId(threadId, eventId);
    this.sharedState.lastSeenEventSeqs?.delete(threadId);
  }

  private readEventId(payload: BaseEvent): string | null {
    const metadata = (payload as BaseEvent & { metadata?: unknown }).metadata;
    if (!metadata || typeof metadata !== "object") {
      return null;
    }

    const eventMetadata = metadata as { cpki_event_id?: unknown };
    return this.readDurableEventId(eventMetadata.cpki_event_id);
  }

  /**
   * Record `payload` as delivered. Returns false if this session already
   * delivered it, true if it is new.
   */
  private markDelivered(
    delivered: DeliveredEvents,
    eventId: string,
    payload: BaseEvent,
  ): boolean {
    const position = this.readEventSequencePosition(payload);
    if (position === null) {
      if (delivered.unnumberedIds.has(eventId)) return false;
      if (delivered.unnumberedIds.size >= MAX_DELIVERED_UNNUMBERED_IDS) {
        const oldest = delivered.unnumberedIds.values().next().value;
        if (oldest !== undefined) delivered.unnumberedIds.delete(oldest);
      }
      delivered.unnumberedIds.add(eventId);
      return true;
    }

    let run = delivered.runs.get(position.runId);
    if (!run) {
      // A session can join mid-run, so the prefix starts at the first event it
      // sees rather than at 1.
      run = {
        from: position.seq,
        through: position.seq - 1,
        above: new Set<number>(),
        below: new Set<number>(),
      };
      delivered.runs.set(position.runId, run);
    }
    if (position.seq < run.from) {
      // Older than anything this session saw first: new unless seen here.
      if (run.below.has(position.seq)) return false;
      run.below.add(position.seq);
      return true;
    }
    if (position.seq <= run.through || run.above.has(position.seq)) {
      return false;
    }
    run.above.add(position.seq);
    while (run.above.delete(run.through + 1)) {
      run.through += 1;
    }
    return true;
  }

  private readEventSequencePosition(
    payload: BaseEvent,
  ): EventSequencePosition | null {
    const event = payload as BaseEvent & {
      metadata?: unknown;
      run_id?: unknown;
      runId?: unknown;
    };
    const runId = event.run_id ?? event.runId;
    const metadata = event.metadata;
    const seq =
      metadata && typeof metadata === "object"
        ? (metadata as { cpki_event_seq?: unknown }).cpki_event_seq
        : undefined;
    if (
      typeof runId !== "string" ||
      runId === "" ||
      typeof seq !== "number" ||
      !Number.isFinite(seq)
    ) {
      return null;
    }

    return { runId, seq };
  }

  private readControlEventId(payload: unknown): string | null {
    if (!payload || typeof payload !== "object") {
      return null;
    }

    const controlPayload = payload as {
      latestEventId?: unknown;
      latest_event_id?: unknown;
    };
    const latestEventId =
      controlPayload.latestEventId ?? controlPayload.latest_event_id;
    return this.readDurableEventId(latestEventId);
  }

  private readDurableEventId(eventId: unknown): string | null {
    if (typeof eventId !== "string" || eventId.trim() === "") {
      return null;
    }

    return eventId.startsWith("cpki_ingested") ? null : eventId;
  }

  private canFallbackCompleteConnect(
    streamIdlePayload: unknown,
    reconnectCursor: string | null,
    latestObservedReplayCursor: string | null,
  ): boolean {
    const idleCursor = this.readControlEventId(streamIdlePayload);
    if (!idleCursor) {
      return true;
    }

    return (
      idleCursor === reconnectCursor ||
      idleCursor === latestObservedReplayCursor
    );
  }

  private applyCanonicalRunIdentity(
    input: RunAgentInput,
    credentials: ThreadJoinCredentials,
    options: { fallbackToInputRunId: boolean },
  ): RunAgentInput {
    this.threadId = credentials.threadId;
    const runId =
      credentials.runId ?? (options.fallbackToInputRunId ? input.runId : null);
    this.canonicalRunId = runId;

    return {
      ...input,
      threadId: credentials.threadId,
      ...(runId === null ? {} : { runId }),
    };
  }

  private isSocketReconnectExhaustedError(error: unknown): boolean {
    return (
      error instanceof Error &&
      error.message.includes("WebSocket connection failed after")
    );
  }
}
