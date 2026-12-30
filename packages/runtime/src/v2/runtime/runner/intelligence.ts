import type {
  AgentRunnerConnectRequest,
  AgentRunnerIsRunningRequest,
  AgentRunnerRunRequest,
} from "./agent-runner";
import { AgentRunner, ThreadAlreadyRunningError } from "./agent-runner";
import type { AgentRunnerStopRequest } from "./agent-runner";
import { Observable } from "rxjs";
import type { AbstractAgent, BaseEvent, RunStartedEvent } from "@ag-ui/client";
import { EventType } from "@ag-ui/client";
import {
  createRunEventFinalizer,
  stripIntelligenceRoutingFields,
  AG_UI_CHANNEL_EVENT,
  phoenixExponentialBackoff,
  logger,
} from "@copilotkit/shared";
import type { RunEventFinalizer } from "@copilotkit/shared";
import type { Channel } from "phoenix";
import { Socket } from "phoenix";
import { randomUUID } from "node:crypto";

export interface IntelligenceAgentRunnerOptions {
  /** Phoenix runner websocket URL, e.g. "ws://localhost:4000/runner" */
  url: string;
  /** Optional Phoenix socket auth token used during websocket connect. */
  authToken?: string;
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
  /**
   * Called each time Intelligence acknowledges a batch of runner events.
   * Use it to watch the delivery queue: a growing `pendingEvents` or
   * `oldestPendingAgeMs` means events are produced faster than Intelligence
   * accepts them. Errors thrown by the callback are logged and ignored.
   */
  onEventDeliveryStats?: (stats: RunnerEventDeliveryStats) => void;
  /**
   * Most events one run may hold while they wait for Intelligence to
   * acknowledge them. A run whose agent outpaces Intelligence long enough to
   * exceed it fails with `RunnerEventQueueFullError` instead of growing the
   * queue without bound: its agent is aborted, the events still waiting are
   * dropped, and only the run's start and its ending are still delivered.
   * The default is far above what a healthy gateway leaves pending; a stalled
   * one fails the run on the durability deadline first.
   * @default 50_000
   */
  maxPendingEvents?: number;
}

/**
 * A run produced events faster than Intelligence acknowledged them until
 * `maxPendingEvents` were waiting. The run is failed and its agent aborted.
 */
export class RunnerEventQueueFullError extends Error {
  readonly threadId: string;
  readonly runId: string;
  readonly maxPendingEvents: number;

  constructor(threadId: string, runId: string, maxPendingEvents: number) {
    super(
      `Run ${runId} on thread ${threadId} has ${maxPendingEvents} events waiting for Intelligence to acknowledge them, the most a run may hold. The agent produces events faster than Intelligence accepts them.`,
    );
    this.name = "RunnerEventQueueFullError";
    this.threadId = threadId;
    this.runId = runId;
    this.maxPendingEvents = maxPendingEvents;
  }
}

/**
 * A run produced one event that is too big for Intelligence, which did not store
 * it. Such an event is not sent again, so the run is failed and its agent
 * aborted.
 */
export class RunnerEventTooLargeError extends Error {
  readonly threadId: string;
  readonly runId: string;
  readonly eventType: string;
  /** Size of the event as it is sent. */
  readonly eventBytes: number;

  constructor(
    threadId: string,
    runId: string,
    eventType: string,
    eventBytes: number,
  ) {
    super(
      `Run ${runId} on thread ${threadId} produced a ${eventType} event of ${eventBytes} bytes, which is too big for Intelligence, so the run was ended. One event may have at most ${MAX_RUNNER_EVENT_BYTES} bytes, and less if it holds structured data such as a state snapshot.`,
    );
    this.name = "RunnerEventTooLargeError";
    this.threadId = threadId;
    this.runId = runId;
    this.eventType = eventType;
    this.eventBytes = eventBytes;
  }
}

export interface RunnerEventDeliveryStats {
  threadId: string;
  runId: string;
  /** Events in the batch Intelligence just acknowledged. */
  acknowledgedEvents: number;
  /** Time from sending the batch to its acknowledgement. */
  ackLatencyMs: number;
  /** Events still waiting for acknowledgement. */
  pendingEvents: number;
  /** Age of the oldest event still waiting, or 0 when none is. */
  oldestPendingAgeMs: number;
}

export interface RunnerStartupBoundary {
  events: Observable<BaseEvent>;
  startup: Promise<void>;
}

interface PendingEvent {
  payload: Record<string, unknown>;
  /** Size of `payload` as it is sent: UTF-8 bytes of its JSON. */
  bytes: number;
  queuedAt: number;
  /** How often it was sent, with or without an answer. */
  sends: number;
}

interface ThreadState {
  threadId: string;
  runId: string;
  socket: Socket;
  channel: Channel;
  isRunning: boolean;
  stopRequested: boolean;
  agent: AbstractAgent | null;
  /** Tracks only open lifecycles, so a run's events are never retained. */
  finalizer: RunEventFinalizer;
  runErrorEmitted: boolean;
  nextEventSeq: number;
  hasRunStarted: boolean;
  hasJoined: boolean;
  supportsRunnerEventBatch: boolean;
  producerFinished: boolean;
  cancellation: Promise<void>;
  cancelRun: () => void;
  completion: Promise<boolean>;
  resolveCompletion: (completed: boolean) => void;
  stopTimer: ReturnType<typeof setTimeout> | null;
  /** Records a runtime-side stop with Intelligence; see AgentRunnerRunRequest. */
  recordStop?: (signal: AbortSignal) => Promise<void>;
  /** Settles once a runtime-side stop is recorded, failed or timed out. */
  stopRecorded: Promise<void> | null;
  pendingEvents: Map<string, PendingEvent>;
  /**
   * When the queue last became non-empty or last had a batch acknowledged.
   *
   * The deadline runs from here, so it measures a stalled gateway, not a long
   * queue. While the gateway keeps acknowledging, `pendingEvents` can hold up
   * to the rest of the current run: at most the run's own events, which the
   * runner used to retain in full anyway, and never more than
   * `maxPendingEvents`. Watch the queue through `onEventDeliveryStats`.
   */
  durableProgressAt: number;
  /** Highest `cpki_event_seq` queued so far in this run. */
  lastQueuedEventSeq: number;
  /** Set when an event was queued behind a higher sequence number. */
  pendingEventsOutOfOrder: boolean;
  activeEventBatch: { eventIds: string[]; attempt: number } | null;
  nextEventPushAttempt: number;
  eventRetryTimer: ReturnType<typeof setTimeout> | null;
  eventFlushTimer: ReturnType<typeof setTimeout> | null;
  eventDeadlineTimer: ReturnType<typeof setTimeout> | null;
  socketReconnectWatchdog: ReturnType<typeof setTimeout> | null;
  eventRetryAttempt: number;
  /** The AG-UI version the client declared, for a stopped run's ending. */
  protocolVersion: string | undefined;
  /** Stamps and queues one event of this run; set once its agent starts. */
  pushEvent: ((event: BaseEvent) => void) | null;
  /** The run's RUN_FINISHED or RUN_ERROR is queued; nothing may follow it. */
  terminalQueued: boolean;
  /**
   * Set once the run gave up on live delivery (see `deliverEndingOnly`). Only
   * the run's start and its ending are still sent, until `giveUpTimer`.
   */
  endingDelivery: {
    error: Error;
    /** The ending is the agent's own and no event was dropped. */
    clean: boolean;
    giveUpTimer: ReturnType<typeof setTimeout> | null;
  } | null;
  completeRun: () => void;
  failRun: (error: Error) => void;
}

const MAX_CONSECUTIVE_SOCKET_ERRORS = 5;
const EVENT_RETRY_BASE_MS = 100;
const EVENT_RETRY_MAX_MS = 2_000;
const RUNNER_EVENT_BATCH_CAPABILITY = "runner_event_batch_v1";
const MAX_RUNNER_EVENT_BATCH_SIZE = 32;
/**
 * Most bytes one event may have to be sent again when it gets no answer.
 * Intelligence stores at most 8 MiB of events at once. It answers more with a
 * refusal, or closes the connection without an answer if the message is over
 * 10,000,000 bytes. The same event would then be sent and refused again and
 * again, so a bigger one is sent at most {@link MAX_TOO_LARGE_EVENT_SENDS}
 * times. An older Intelligence stores it.
 */
const MAX_RUNNER_EVENT_BYTES = 8 * 1024 * 1024;
/**
 * How often an event over {@link MAX_RUNNER_EVENT_BYTES} is sent if it gets no
 * final answer. An older Intelligence may have stored it before the connection
 * broke. The second time, it recognises the event id and answers "ok". Without
 * that, the run's ending would take the number of an event that is stored.
 */
const MAX_TOO_LARGE_EVENT_SENDS = 2;
/**
 * Most bytes a message may have when it holds more than one event. Intelligence
 * counts its 8 MiB on the events as it stores them, not as they are sent. Text
 * has the same size there, but structured data, such as a state snapshot, can
 * have up to twice as much. Half the limit leaves room for that, so only an
 * event that is sent alone can be too big to store. (Many numbers like 1e300 are
 * an exception, because they are stored with all their digits.) It also keeps a
 * message small enough for a slow connection to deliver before the
 * acknowledgement times out.
 */
const MAX_RUNNER_BATCH_BYTES = 4_000_000;
/**
 * The parts of a run's input that only its agent needs. Intelligence rebuilds the
 * conversation from the messages, so a start that is too big, or that has no
 * JSON, goes without these.
 */
const AGENT_ONLY_INPUT_KEYS = ["state", "tools", "context", "forwardedProps"];
const RUNNER_EVENT_BATCH_FLUSH_MS = 5;
const EVENT_DURABILITY_DEADLINE_MS = 60_000;
/**
 * How long a run that gave up on live delivery keeps redelivering its ending.
 * The request handler keeps the thread lock renewed until the run's stream
 * ends, so the gateway still accepts the ending for this long. Five minutes
 * matches Claude Code's stream idle watchdog.
 */
export const ENDING_DELIVERY_DEADLINE_MS = 5 * 60_000;
const DEFAULT_MAX_PENDING_EVENTS = 50_000;
/**
 * How long a runtime-side stop waits for Intelligence to record it before the
 * terminal event is sent anyway. The agent is aborted at once; only the
 * terminal event waits, so a slow or failing record never keeps a run going.
 */
export const STOP_RECORD_DEADLINE_MS = 2_000;

export class IntelligenceAgentRunner extends AgentRunner {
  private options: IntelligenceAgentRunnerOptions;
  private threads = new Map<string, ThreadState>();
  /**
   * Runs that gave up on live delivery and only redeliver their ending. They
   * leave `threads`, so they never block a new run on the same thread.
   */
  private endingDeliveries = new Set<ThreadState>();

  constructor(options: IntelligenceAgentRunnerOptions) {
    super();
    // Store config — sockets are created per-run, not eagerly.
    this.options = options;
  }

  /**
   * Create a new Phoenix socket with explicit exponential backoff.
   *
   * Each run/connect gets its own socket so that:
   *  - A socket failure only affects a single thread, not all threads.
   *  - Cleanup is simple: channel.leave() + socket.disconnect() tears
   *    down everything for that run with no shared-state concerns.
   *  - Each run gets its own independent retry budget.
   *
   * reconnectAfterMs — delay before Phoenix reconnects the WebSocket
   *   after an unclean close. 100ms base, doubling up to maxReconnectMs (default 10s).
   *
   * rejoinAfterMs — delay before Phoenix re-joins a channel that
   *   entered the "errored" state. 1s base, doubling up to maxRejoinMs (default 30s).
   *
   * These are set explicitly because Phoenix's default schedule is a
   * fixed stepped array (not exponential), and any code that calls
   * socket.disconnect() in an onError handler will set
   * closeWasClean = true and reset the reconnect timer — permanently
   * killing retries.
   *
   * heartbeatIntervalMs — how often Phoenix pings the server
   *   (default 15s). Phoenix's own default is 30s, which equals a common
   *   reverse-proxy WebSocket idle timeout (e.g. Azure Application Gateway
   *   behind AGIC), so a run that emits no events for 30s would have its
   *   socket dropped by the proxy. The proxy timeout must exceed this value.
   */
  private createSocket(authToken = this.options.authToken): Socket {
    const socket = new Socket(this.options.url, {
      ...(authToken ? { authToken } : {}),
      reconnectAfterMs: phoenixExponentialBackoff(
        100,
        this.options.maxReconnectMs ?? 10_000,
      ),
      rejoinAfterMs: phoenixExponentialBackoff(
        1_000,
        this.options.maxRejoinMs ?? 30_000,
      ),
      heartbeatIntervalMs: this.options.heartbeatIntervalMs ?? 15_000,
    });
    socket.connect();
    return socket;
  }

  private createRunnerEventPayload(
    event: BaseEvent,
    request: AgentRunnerRunRequest,
    state: ThreadState,
  ): Record<string, unknown> {
    const canonicalEvent = this.stampRunnerMetadata(
      this.stampCanonicalRunOwnership(event, request),
      state,
    );
    const payload = {
      ...(canonicalEvent as Record<string, unknown>),
    };

    payload.threadId = request.threadId;
    payload.runId = request.input.runId;
    payload.thread_id = request.threadId;
    payload.run_id = request.input.runId;

    return payload;
  }

  private stampCanonicalRunOwnership(
    event: BaseEvent,
    request: AgentRunnerRunRequest,
  ): BaseEvent {
    const eventRecord = event as BaseEvent & Record<string, unknown>;
    eventRecord.threadId = request.threadId;
    eventRecord.runId = request.input.runId;
    return eventRecord;
  }

  /** Remove agent-controlled durable identity before the runtime assigns it. */
  private withoutAgentEventIdentity(event: BaseEvent): BaseEvent {
    const source = event as BaseEvent & { metadata?: Record<string, unknown> };
    const metadata = { ...source.metadata };
    delete metadata.cpki_event_id;
    delete metadata.cpki_event_seq;
    // This function writes the metadata's JSON, so it could bring them back.
    if (typeof metadata.toJSON === "function") delete metadata.toJSON;
    return { ...source, metadata };
  }

  private stampRunnerMetadata(event: BaseEvent, state: ThreadState): BaseEvent {
    const eventRecord = event as BaseEvent & {
      metadata?: Record<string, unknown>;
    };

    const existingMetadata = eventRecord.metadata ?? {};
    const hasEventId = typeof existingMetadata.cpki_event_id === "string";
    const hasEventSeq = typeof existingMetadata.cpki_event_seq === "number";

    if (hasEventId && hasEventSeq) {
      const eventSeq = existingMetadata.cpki_event_seq as number;
      state.nextEventSeq = Math.max(state.nextEventSeq, eventSeq + 1);
      return eventRecord;
    }

    const eventSeq = state.nextEventSeq++;

    eventRecord.metadata = {
      ...existingMetadata,
      cpki_event_id:
        typeof existingMetadata.cpki_event_id === "string"
          ? existingMetadata.cpki_event_id
          : randomUUID(),
      cpki_event_seq: eventSeq,
    };
    return eventRecord;
  }

  run(request: AgentRunnerRunRequest): Observable<BaseEvent> {
    return this.createRunObservable(request);
  }

  runWithStartupBoundary(
    request: AgentRunnerRunRequest,
  ): RunnerStartupBoundary {
    let resolveStartup: (() => void) | undefined;
    let rejectStartup: ((reason: Error) => void) | undefined;
    const startup = new Promise<void>((resolve, reject) => {
      resolveStartup = resolve;
      rejectStartup = reject;
    });

    return {
      events: this.createRunObservable(request, {
        resolveStartup: () => resolveStartup?.(),
        rejectStartup: (error) => rejectStartup?.(error),
      }),
      startup,
    };
  }

  private createRunObservable(
    request: AgentRunnerRunRequest,
    startupBoundary?: {
      resolveStartup: () => void;
      rejectStartup: (error: Error) => void;
    },
  ): Observable<BaseEvent> {
    const { threadId, agent, input } = request;

    const existing = this.threads.get(threadId);
    if (existing?.isRunning) {
      throw new ThreadAlreadyRunningError();
    }

    return new Observable((observer) => {
      if (this.threads.get(threadId)?.isRunning) {
        observer.error(new ThreadAlreadyRunningError());
        return;
      }

      const socket = this.createSocket(request.authToken);

      const channel = socket.channel(`ingestion:${input.runId}`, {
        thread_id: threadId,
        run_id: input.runId,
      });

      let cancelRun!: () => void;
      const cancellation = new Promise<void>((resolve) => {
        cancelRun = resolve;
      });
      let resolveCompletion!: (completed: boolean) => void;
      const completion = new Promise<boolean>((resolve) => {
        resolveCompletion = resolve;
      });
      const state: ThreadState = {
        threadId,
        runId: input.runId,
        socket,
        channel,
        isRunning: true,
        stopRequested: false,
        agent,
        finalizer: createRunEventFinalizer(),
        runErrorEmitted: false,
        nextEventSeq: 1,
        hasRunStarted: false,
        hasJoined: false,
        supportsRunnerEventBatch: false,
        producerFinished: false,
        cancellation,
        cancelRun,
        completion,
        resolveCompletion,
        stopTimer: null,
        ...(request.recordStop ? { recordStop: request.recordStop } : {}),
        stopRecorded: null,
        pendingEvents: new Map(),
        durableProgressAt: 0,
        lastQueuedEventSeq: 0,
        pendingEventsOutOfOrder: false,
        activeEventBatch: null,
        nextEventPushAttempt: 0,
        eventRetryTimer: null,
        eventFlushTimer: null,
        eventDeadlineTimer: null,
        socketReconnectWatchdog: null,
        eventRetryAttempt: 0,
        protocolVersion: input.protocolVersion,
        pushEvent: null,
        terminalQueued: false,
        endingDelivery: null,
        completeRun: () => observer.complete(),
        failRun: (error) => {
          startupBoundary?.rejectStartup(error);
          observer.error(error);
        },
      };
      this.threads.set(threadId, state);

      let consecutiveSocketErrors = 0;
      let plannedRestart = false;

      // Phoenix reconnects only from the transport's close event, and it does
      // not retry a normal (1000) close. Node 22's built-in WebSocket raises
      // only an error, with no close, when the opening handshake is refused or
      // fails. A live run still needs its transport in both cases; removeThread
      // marks intentional cleanup inactive.
      const armSocketReconnectWatchdog = () => {
        if (state.socketReconnectWatchdog !== null) {
          return;
        }
        state.socketReconnectWatchdog = setTimeout(() => {
          if (state.isRunning && !socket.isConnected()) {
            socket.disconnect(() => {
              if (state.isRunning && !socket.isConnected()) {
                socket.connect();
              }
            });
          }
          // Cleared last: closing a socket whose handshake failed raises one
          // more error on Node 22, which must not arm a second watchdog.
          state.socketReconnectWatchdog = null;
        }, 1_000);
      };

      socket.onClose((event) => {
        if (!this.isCurrentThreadState(threadId, state)) {
          return;
        }
        plannedRestart = plannedRestart || event?.code === 1012;
        armSocketReconnectWatchdog();
      });
      socket.onOpen(() => {
        if (!this.isCurrentThreadState(threadId, state)) {
          return;
        }
        if (state.socketReconnectWatchdog !== null) {
          clearTimeout(state.socketReconnectWatchdog);
          state.socketReconnectWatchdog = null;
        }
        consecutiveSocketErrors = 0;
        plannedRestart = false;
      });
      socket.onError(() => {
        if (!this.isCurrentThreadState(threadId, state)) {
          return;
        }
        armSocketReconnectWatchdog();
        // Once the gateway has accepted the run, transport recovery is not a
        // terminal condition. The agent may still be producing the
        // authoritative answer while Phoenix reconnects and replays durable
        // events, so an arbitrary socket-error count must not abort it.
        if (plannedRestart || state.hasJoined) {
          return;
        }

        consecutiveSocketErrors += 1;
        if (consecutiveSocketErrors >= MAX_CONSECUTIVE_SOCKET_ERRORS) {
          state.agent?.abortRun();
        }
      });

      // Listen for custom "stop" events pushed by the client over the
      // channel. This must be registered before channel.join() so the
      // handler is in place by the time the server starts relaying messages.
      // The client sends the stop event before leaving the channel, so the
      // runner is guaranteed to receive it while still joined.
      channel.on(AG_UI_CHANNEL_EVENT, (payload: BaseEvent) => {
        if (
          this.isCurrentThreadState(threadId, state) &&
          payload.type === EventType.CUSTOM &&
          (payload as BaseEvent & { name?: string }).name === "stop"
        ) {
          // Intelligence relayed this stop, so it has already recorded it.
          this.stopRun(
            { threadId, runId: state.runId },
            { recordWithIntelligence: false },
          ).catch((error) => {
            logger.error(
              { err: error, threadId, runId: state.runId },
              "Failed to stop Intelligence run",
            );
          });
        }
      });

      channel
        .join()
        .receive("ok", (response) => {
          if (!this.isCurrentThreadState(threadId, state)) {
            return;
          }
          const supportsRunnerEventBatch =
            this.supportsRunnerEventBatch(response);
          const activeEventBatch =
            state.supportsRunnerEventBatch === supportsRunnerEventBatch
              ? state.activeEventBatch
              : null;
          state.supportsRunnerEventBatch = supportsRunnerEventBatch;
          if (state.hasJoined) {
            this.resetPendingEventRetry(state);
            if (activeEventBatch !== null) {
              state.activeEventBatch = activeEventBatch;
              this.retryActiveEventBatch(state);
            } else {
              this.replayPendingEvents(state);
            }
            return;
          }

          state.hasJoined = true;
          startupBoundary?.resolveStartup();
          void this.executeAgentRun(request, state, threadId, (event) => {
            observer.next(stripIntelligenceRoutingFields(event));
          });
        })
        .receive("error", (resp) => {
          if (!this.isCurrentThreadState(threadId, state)) {
            return;
          }
          if (state.hasJoined) {
            // The gateway admits the run's channel only while the run holds
            // the thread lock. Once it does not, its ending can never land.
            const lockGone =
              state.endingDelivery !== null &&
              (resp as { reason?: unknown } | null)?.reason ===
                "active_lock_mismatch";
            if (this.isPermanentEventFailure(resp) || lockGone) {
              const reason =
                typeof (resp as { reason?: unknown }).reason === "string"
                  ? `: ${(resp as { reason: string }).reason}`
                  : "";
              this.failThread(
                threadId,
                state,
                new Error(
                  `Gateway permanently rejected channel rejoin${reason}`,
                ),
              );
            }
            return;
          }
          if (this.isRetryableJoinError(resp)) {
            return;
          }

          const error = new Error(
            `Failed to join channel: ${JSON.stringify(resp)}`,
          );
          const errorEvent = {
            type: EventType.RUN_ERROR,
            message: error.message,
            code: "CHANNEL_JOIN_ERROR",
          } as BaseEvent;
          observer.next(errorEvent);
          this.removeThread(threadId, state);
          startupBoundary?.rejectStartup(error);
          observer.complete();
        })
        .receive("timeout", () => {
          if (!this.isCurrentThreadState(threadId, state)) {
            return;
          }
          if (state.hasJoined) {
            return;
          }

          const error = new Error("Timed out joining channel");
          const errorEvent = {
            type: EventType.RUN_ERROR,
            message: error.message,
            code: "CHANNEL_JOIN_TIMEOUT",
          } as BaseEvent;
          observer.next(errorEvent);
          this.removeThread(threadId, state);
          startupBoundary?.rejectStartup(error);
          observer.complete();
        });

      return () => {
        this.removeThread(threadId, state);
      };
    });
  }

  connect(request: AgentRunnerConnectRequest): Observable<BaseEvent> {
    const { threadId } = request;

    return new Observable((observer) => {
      const socket = this.createSocket();

      const channel = socket.channel(`thread:${threadId}`);

      channel.on("ag_ui_event", (payload: BaseEvent) => {
        observer.next(payload);

        if (
          payload.type === EventType.RUN_FINISHED ||
          payload.type === EventType.RUN_ERROR
        ) {
          observer.complete();
        }
      });

      const cleanup = () => {
        channel.leave();
        socket.disconnect();
      };

      channel
        .join()
        .receive("ok", () => undefined)
        .receive("error", (resp) => {
          observer.error(
            new Error(`Failed to join channel: ${JSON.stringify(resp)}`),
          );
          cleanup();
        })
        .receive("timeout", () => {
          observer.error(new Error("Timed out joining channel"));
          cleanup();
        });

      return () => {
        cleanup();
      };
    });
  }

  isRunning(request: AgentRunnerIsRunningRequest): Promise<boolean> {
    const state = this.threads.get(request.threadId);
    return Promise.resolve(state?.isRunning ?? false);
  }

  /** Stops this run and waits until its terminal events have been acknowledged. */
  stop(request: AgentRunnerStopRequest): Promise<boolean | undefined> {
    return this.stopRun(request, { recordWithIntelligence: true });
  }

  private stopRun(
    request: AgentRunnerStopRequest,
    options: { recordWithIntelligence: boolean },
  ): Promise<boolean | undefined> {
    const state = this.threads.get(request.threadId);
    if (!state || !state.isRunning || state.stopRequested) {
      return Promise.resolve(false);
    }
    if (request.runId !== undefined && state.runId !== request.runId) {
      return Promise.resolve(false);
    }

    state.stopRequested = true;

    // A stop made here never reached Intelligence, which would otherwise count
    // the run's terminal event as a normal finish. Record it first; the
    // terminal event waits for this, the agent does not.
    if (options.recordWithIntelligence && state.recordStop) {
      state.stopRecorded = recordStopWithin(state, STOP_RECORD_DEADLINE_MS);
    }

    // Fence output before abort: adapters may emit synchronously, throw, or
    // ignore cancellation. Finalization must not depend on their cooperation.
    state.cancelRun();
    // Both deadlines measure from the stop, so an event deadline already
    // running cannot drop the queue before the stop's own deadline.
    state.durableProgressAt = Date.now();
    this.scheduleStopDeadline(state, state.durableProgressAt);

    // Direct local abort — the runtime is the authority.
    if (state.agent) {
      try {
        state.agent.abortRun();
      } catch {
        // The local run is still fenced and must deliver its terminal events.
      }
      // Older AG-UI agents may not expose detachActiveRun. The cancellation
      // race still finalizes their run without waiting for the producer.
      if (typeof state.agent.detachActiveRun === "function") {
        try {
          Promise.resolve(state.agent.detachActiveRun()).catch((error) => {
            logger.warn(
              { err: error, threadId: state.threadId, runId: state.runId },
              "Failed to detach stopped agent",
            );
          });
        } catch (error) {
          logger.warn(
            { err: error, threadId: state.threadId, runId: state.runId },
            "Failed to detach stopped agent",
          );
        }
      }
    }

    return state.completion.then((completed) => {
      if (!completed) {
        throw new Error(
          "Intelligence run stopped before terminal events were acknowledged",
        );
      }
      return true;
    });
  }

  /**
   * Gives up on a stopped run once Intelligence has acknowledged nothing for
   * the durability deadline, measured from the stop or the last
   * acknowledgement, whichever is later. If the queue was empty at the stop,
   * the run's ending gets the full deadline from when it is queued.
   *
   * This needs no overall limit: a stopped run's output is fenced, so its
   * queue only shrinks, and every acknowledgement that moves the deadline also
   * removes events from it.
   */
  private scheduleStopDeadline(state: ThreadState, from: number): void {
    state.stopTimer = setTimeout(
      () => {
        state.stopTimer = null;
        if (state.durableProgressAt > from) {
          this.scheduleStopDeadline(state, state.durableProgressAt);
          return;
        }
        this.deliverEndingOnly(
          state,
          new Error("Timed out stopping Intelligence run"),
          "RUNNER_STOP_TIMEOUT",
        );
      },
      Math.max(0, from + EVENT_DURABILITY_DEADLINE_MS - Date.now()),
    );
  }

  private async executeAgentRun(
    request: AgentRunnerRunRequest,
    state: ThreadState,
    threadId: string,
    notifyHandler: (event: BaseEvent) => void,
  ): Promise<void> {
    const pushCanonicalEvent = (event: BaseEvent): void => {
      // A run has one ending, and the gateway refuses anything after it.
      if (!this.isCurrentThreadState(threadId, state) || state.terminalQueued) {
        return;
      }
      if (event.type === EventType.RUN_STARTED) {
        state.hasRunStarted = true;
      }
      const eventSeq = state.nextEventSeq;
      const canonicalEvent = this.stampRunnerMetadata(
        this.stampCanonicalRunOwnership(
          this.withoutAgentEventIdentity(event),
          request,
        ),
        state,
      );
      const payload = this.createRunnerEventPayload(
        canonicalEvent,
        request,
        state,
      );
      let pendingEvent: PendingEvent;
      try {
        pendingEvent = createPendingEvent(payload);
      } catch (error) {
        // An event without JSON is never sent. Its number is still free, and
        // the run ends in its place. An error thrown from here does not end the
        // run: outside of tests, the AG-UI client only logs it.
        state.nextEventSeq = eventSeq;
        if (event.type === EventType.RUN_STARTED) {
          const input = withoutAgentOnlyInput((event as RunStartedEvent).input);
          if (input) {
            logger.warn(
              { err: error, threadId, runId: state.runId },
              `A run's start has no JSON; sending it without ${AGENT_ONLY_INPUT_KEYS.join(", ")}`,
            );
            pushCanonicalEvent({ ...event, input } as BaseEvent);
            return;
          }
          // Intelligence replays a run only from its start, so a browser needs
          // one to get the error. This one goes without its input.
          pushCanonicalEvent({ type: EventType.RUN_STARTED } as BaseEvent);
        }
        pushCanonicalEvent({
          type: EventType.RUN_ERROR,
          message: `Run ${state.runId} on thread ${threadId} produced a ${event.type} event that has no JSON, so the run was ended: ${error instanceof Error ? error.message : String(error)}`,
        } as BaseEvent);
        this.stopAgent(state);
        return;
      }
      state.finalizer.observe(canonicalEvent);

      if (canonicalEvent.type === EventType.RUN_ERROR) {
        state.runErrorEmitted = true;
      }
      if (isTerminalEventType(canonicalEvent.type)) {
        state.terminalQueued = true;
      }

      this.queueRunnerEvent(payload, state, pendingEvent);
      // Tell the request handler when the run starts and when it fails; every
      // other event goes to the gateway only. RUN_STARTED lets the handler
      // tell a run that failed from one that never started. An agent may emit
      // RUN_ERROR and complete normally instead of throwing.
      if (
        canonicalEvent.type === EventType.RUN_STARTED ||
        canonicalEvent.type === EventType.RUN_ERROR
      ) {
        notifyHandler(canonicalEvent);
      }
    };

    state.pushEvent = pushCanonicalEvent;

    const getPersistedInputMessages = () =>
      request.persistedInputMessages ?? request.input.messages;

    const buildRunStartedEvent = (
      source?: RunStartedEvent,
    ): RunStartedEvent => {
      const baseInput = source?.input ?? request.input;
      const persistedInputMessages = getPersistedInputMessages();
      const event =
        source ??
        ({
          type: EventType.RUN_STARTED,
          threadId: request.threadId,
          runId: request.input.runId,
        } as RunStartedEvent);
      event.threadId = request.threadId;
      event.runId = request.input.runId;
      event.input = {
        ...baseInput,
        threadId: request.threadId,
        runId: request.input.runId,
        ...(persistedInputMessages !== undefined
          ? { messages: persistedInputMessages }
          : {}),
      };
      return event;
    };

    const ensureRunStarted = (): void => {
      if (!state.hasRunStarted) {
        state.hasRunStarted = true;
        pushCanonicalEvent(buildRunStartedEvent());
      }
    };

    try {
      if (state.stopRequested) return;
      const backendThreadId = request.backendThreadId ?? request.threadId;
      request.agent.threadId = backendThreadId;
      await Promise.race([
        request.agent.runAgent(request.input, {
          onEvent: ({ event }: { event: BaseEvent }) => {
            if (
              state.stopRequested ||
              state.producerFinished ||
              state.endingDelivery
            ) {
              return;
            }
            if (event.type === EventType.RUN_STARTED) {
              pushCanonicalEvent(
                buildRunStartedEvent(event as RunStartedEvent),
              );
              return;
            }

            ensureRunStarted();
            pushCanonicalEvent(event);
          },
        }),
        state.cancellation,
      ]);
    } catch (error) {
      if (state.stopRequested || !this.isCurrentThreadState(threadId, state)) {
        return;
      }
      ensureRunStarted();
      if (!state.runErrorEmitted) {
        const errorEvent = {
          type: EventType.RUN_ERROR,
          message: error instanceof Error ? error.message : String(error),
        } as BaseEvent;
        pushCanonicalEvent(errorEvent);
      }
    } finally {
      // A stop the runtime made goes on record before the terminal event.
      if (state.stopRecorded) {
        await state.stopRecorded;
      }
      if (!this.isCurrentThreadState(threadId, state)) {
        return;
      }
      ensureRunStarted();
      const appended = state.finalizer.finalize({
        stopRequested: state.stopRequested,
        protocolVersion: request.input.protocolVersion,
      });
      for (const event of appended) {
        pushCanonicalEvent(event);
      }
      state.producerFinished = true;
      this.completeWhenDurable(threadId, state);
    }
  }

  /**
   * Queue one immutable event payload until Redis-backed gateway acknowledgement.
   *
   * `pushCanonicalEvent` is the only producer and stamps a fresh, increasing
   * `cpki_event_seq` on every event it queues, so the map's insertion order is
   * sequence order. Batches are therefore read from the front of the map
   * instead of sorting the whole queue on every event.
   */
  private queueRunnerEvent(
    payload: Record<string, unknown>,
    state: ThreadState,
    event: PendingEvent = createPendingEvent(payload),
  ): void {
    if (!this.isCurrentThreadState(state.threadId, state)) {
      return;
    }
    const eventId = this.runnerEventId(payload);
    if (!state.pendingEvents.has(eventId)) {
      const maxPendingEvents =
        this.options.maxPendingEvents ?? DEFAULT_MAX_PENDING_EVENTS;
      // The run's ending is always admitted: it is one event, and without it
      // the run stays open on Intelligence.
      if (
        state.pendingEvents.size >= maxPendingEvents &&
        !isTerminalEventType(payload.type)
      ) {
        this.deliverEndingOnly(
          state,
          new RunnerEventQueueFullError(
            state.threadId,
            state.runId,
            maxPendingEvents,
          ),
          "RUNNER_EVENT_QUEUE_FULL",
        );
        return;
      }
      const wasEmpty = state.pendingEvents.size === 0;
      const eventSeq = this.runnerEventSeq(payload);
      if (
        eventSeq < state.lastQueuedEventSeq &&
        !state.pendingEventsOutOfOrder
      ) {
        state.pendingEventsOutOfOrder = true;
        logger.warn(
          {
            threadId: state.threadId,
            runId: state.runId,
            eventSeq,
            lastQueuedEventSeq: state.lastQueuedEventSeq,
          },
          "Runner event queued out of sequence order; sorting pending events",
        );
      }
      state.lastQueuedEventSeq = Math.max(state.lastQueuedEventSeq, eventSeq);
      if (event.bytes > MAX_RUNNER_EVENT_BYTES) this.trimStart(state, event);
      state.pendingEvents.set(eventId, event);
      if (wasEmpty) {
        state.durableProgressAt = event.queuedAt;
        // An empty queue has no deadline timer; its first event starts one.
        this.scheduleEventDeadline(state);
      }
    }
    this.replayPendingEvents(state);
  }

  /** The oldest `limit` pending events, in sequence order. */
  private oldestPendingEvents(
    state: ThreadState,
    limit: number,
  ): Array<[string, PendingEvent]> {
    // Guard for the invariant in queueRunnerEvent: should another path ever
    // queue an event behind a higher sequence number, fall back to sorting
    // until the queue drains rather than send out of order.
    if (state.pendingEventsOutOfOrder) {
      return [...state.pendingEvents.entries()]
        .sort(
          ([, left], [, right]) =>
            this.runnerEventSeq(left.payload) -
            this.runnerEventSeq(right.payload),
        )
        .slice(0, limit);
    }
    const oldest: Array<[string, PendingEvent]> = [];
    for (const entry of state.pendingEvents) {
      if (oldest.length >= limit) break;
      oldest.push(entry);
    }
    return oldest;
  }

  /** Bytes a message to Intelligence has around its events. */
  private messageEnvelopeBytes(state: ThreadState): number {
    // Phoenix counts its join and message references up from 1; sixteen digits
    // are more than either ever has.
    const ref = "0".repeat(16);
    return Buffer.byteLength(
      JSON.stringify([ref, ref, state.channel.topic, "events", { events: [] }]),
    );
  }

  /**
   * Makes a run's start smaller by leaving out {@link AGENT_ONLY_INPUT_KEYS}, so
   * the run can go on. Returns false if the event has none of them.
   */
  private trimStart(state: ThreadState, event: PendingEvent): boolean {
    if (event.payload.type !== EventType.RUN_STARTED) return false;
    const input = withoutAgentOnlyInput(event.payload.input);
    if (!input) return false;

    const fullBytes = event.bytes;
    event.payload.input = input;
    event.bytes = jsonBytes(event.payload);
    logger.warn(
      {
        threadId: state.threadId,
        runId: state.runId,
        fullBytes,
        sentBytes: event.bytes,
      },
      `A run's start is too big for Intelligence; sending it without ${AGENT_ONLY_INPUT_KEYS.join(", ")}`,
    );
    return true;
  }

  private eventTooLargeError(
    state: ThreadState,
    event: PendingEvent,
  ): RunnerEventTooLargeError {
    return new RunnerEventTooLargeError(
      state.threadId,
      state.runId,
      String(event.payload.type),
      event.bytes,
    );
  }

  /**
   * The next batch to send: the oldest `limit` pending events that stay within
   * {@link MAX_RUNNER_BATCH_BYTES} together, and at least one. A bigger event
   * travels alone. The run's ending always travels alone: once Intelligence has
   * stored the ending it releases the run's lock, and a rejoined channel then
   * accepts only that exact event again. Sent alone, a resend after a lost
   * acknowledgement is recognised as the same ending instead of refused.
   */
  private nextEventBatch(
    state: ThreadState,
    limit: number,
  ): Array<[string, PendingEvent]> {
    const batch: Array<[string, PendingEvent]> = [];
    let messageBytes = this.messageEnvelopeBytes(state);
    for (const entry of this.oldestPendingEvents(state, limit)) {
      const [, event] = entry;
      const isTerminal = isTerminalEventType(event.payload.type);
      // One more byte for the comma between two events.
      messageBytes += event.bytes + 1;
      if (
        batch.length > 0 &&
        (isTerminal || messageBytes > MAX_RUNNER_BATCH_BYTES)
      ) {
        break;
      }
      batch.push(entry);
      if (isTerminal) break;
    }
    return batch;
  }

  private sendNextEventBatch(state: ThreadState, limit: number): void {
    const batch = this.nextEventBatch(state, limit);
    this.pushPendingEventBatch(
      batch.map(([eventId]) => eventId),
      batch.map(([, event]) => event),
      state,
    );
  }

  /** Ends the run because its oldest pending event is too big for Intelligence. */
  private async endRunOnTooLargeEvent(
    state: ThreadState,
    oldest: PendingEvent,
  ): Promise<void> {
    // A stop the runtime made goes on record before the terminal event.
    if (state.stopRecorded) {
      await state.stopRecorded;
    }
    this.deliverEndingOnly(
      state,
      this.eventTooLargeError(state, oldest),
      "RUNNER_EVENT_TOO_LARGE",
    );
  }

  private pushPendingEventBatch(
    eventIds: string[],
    events: PendingEvent[],
    state: ThreadState,
  ): void {
    if (
      !this.isCurrentThreadState(state.threadId, state) ||
      this.handleEventDeadline(state) ||
      state.channel.state !== "joined" ||
      !state.socket.isConnected()
    ) {
      return;
    }

    // An event over the limit is sent alone, and only a few times. This is the
    // one place that every send passes, also the one after a reconnect.
    const [first] = events;
    const tooLarge = first.bytes > MAX_RUNNER_EVENT_BYTES;
    if (tooLarge && first.sends >= MAX_TOO_LARGE_EVENT_SENDS) {
      void this.endRunOnTooLargeEvent(state, first);
      return;
    }
    for (const event of events) event.sends += 1;

    const attempt = ++state.nextEventPushAttempt;
    const sentAt = Date.now();
    state.activeEventBatch = { eventIds, attempt };
    const payloads = events.map((event) => event.payload);
    const isBatch = state.supportsRunnerEventBatch;

    state.channel
      .push(
        isBatch ? "events" : "event",
        isBatch ? { events: payloads } : payloads[0],
        // Phoenix ignores an answer that comes after this time, 10 seconds by
        // default. An event that is over the limit has until the deadline.
        tooLarge ? EVENT_DURABILITY_DEADLINE_MS : undefined,
      )
      .receive("ok", () => {
        if (
          !this.isCurrentThreadState(state.threadId, state) ||
          state.activeEventBatch?.attempt !== attempt
        ) {
          return;
        }
        // An acknowledgement is progress, even one that lands on the
        // deadline: the events it covers are durable and are not sent again.
        for (const eventId of eventIds) {
          state.pendingEvents.delete(eventId);
        }
        // The gateway is accepting events, so the deadline measures from here.
        // A slow but healthy gateway must not fail a run that is still draining.
        state.durableProgressAt = Date.now();
        this.reportEventDelivery(
          state,
          eventIds.length,
          state.durableProgressAt - sentAt,
        );
        state.activeEventBatch = null;
        state.eventRetryAttempt = 0;
        if (state.pendingEvents.size === 0) {
          state.pendingEventsOutOfOrder = false;
          this.clearPendingEventRetry(state);
          this.clearPendingEventFlush(state);
        }
        this.scheduleEventDeadline(state);
        this.completeWhenDurable(state.threadId, state);
        this.replayPendingEvents(state);
      })
      .receive("error", (response) =>
        this.handlePendingEventFailure(state, attempt, response),
      )
      .receive("timeout", () => this.handlePendingEventFailure(state, attempt));
  }

  private reportEventDelivery(
    state: ThreadState,
    acknowledgedEvents: number,
    ackLatencyMs: number,
  ): void {
    const onStats = this.options.onEventDeliveryStats;
    if (!onStats) return;
    const [oldest] = this.oldestPendingEvents(state, 1);
    const logFailure = (error: unknown) => {
      logger.warn(
        { err: error, threadId: state.threadId, runId: state.runId },
        "onEventDeliveryStats callback failed",
      );
    };
    try {
      const result: unknown = onStats({
        threadId: state.threadId,
        runId: state.runId,
        acknowledgedEvents,
        ackLatencyMs,
        pendingEvents: state.pendingEvents.size,
        oldestPendingAgeMs: oldest ? Date.now() - oldest[1].queuedAt : 0,
      });
      // An async callback type-checks against a void return. Its rejection
      // would otherwise be unhandled, which by default ends the process.
      if (result instanceof Promise) result.catch(logFailure);
    } catch (error) {
      logFailure(error);
    }
  }

  private handlePendingEventFailure(
    state: ThreadState,
    attempt: number,
    response?: unknown,
  ): void {
    if (
      !this.isCurrentThreadState(state.threadId, state) ||
      state.activeEventBatch?.attempt !== attempt
    ) {
      return;
    }

    if (this.handleEventDeadline(state)) {
      return;
    }
    if (this.isPermanentEventFailure(response)) {
      const reason =
        typeof response === "object" &&
        response !== null &&
        typeof (response as { reason?: unknown }).reason === "string"
          ? (response as { reason: string }).reason
          : "permanent_gateway_rejection";
      // A batch refused for what it holds, not for its run: the run can go on
      // with a smaller start, and can still be ended. An event over the batch
      // limit was alone in its message, and only such an event can be too big to
      // store.
      const [[, oldest]] = this.oldestPendingEvents(state, 1);
      if (
        reason === "invalid_event_batch" &&
        oldest.bytes > MAX_RUNNER_BATCH_BYTES
      ) {
        if (this.trimStart(state, oldest)) {
          this.retryActiveEventBatch(state);
          return;
        }
        if (state.endingDelivery === null) {
          void this.endRunOnTooLargeEvent(state, oldest);
          return;
        }
      }
      this.failThread(
        state.threadId,
        state,
        new Error(`Runner event durability failed: ${reason}`),
      );
      return;
    }
    this.schedulePendingEventRetry(state);
  }

  private schedulePendingEventRetry(state: ThreadState): void {
    if (
      !this.isCurrentThreadState(state.threadId, state) ||
      state.pendingEvents.size === 0 ||
      state.eventRetryTimer !== null
    ) {
      return;
    }

    const delay = Math.min(
      EVENT_RETRY_BASE_MS * 2 ** state.eventRetryAttempt,
      EVENT_RETRY_MAX_MS,
    );
    state.eventRetryAttempt += 1;
    state.eventRetryTimer = setTimeout(() => {
      state.eventRetryTimer = null;
      if (
        !this.isCurrentThreadState(state.threadId, state) ||
        state.pendingEvents.size === 0
      ) {
        return;
      }
      this.retryActiveEventBatch(state);
    }, delay);
  }

  private clearPendingEventRetry(state: ThreadState): void {
    if (state.eventRetryTimer !== null) {
      clearTimeout(state.eventRetryTimer);
      state.eventRetryTimer = null;
    }
  }

  private schedulePendingEventFlush(state: ThreadState): void {
    if (
      !this.isCurrentThreadState(state.threadId, state) ||
      state.pendingEvents.size === 0 ||
      state.activeEventBatch !== null ||
      state.eventFlushTimer !== null
    ) {
      return;
    }

    const [[, oldest]] = this.oldestPendingEvents(state, 1);
    const delay = Math.max(
      0,
      oldest.queuedAt + RUNNER_EVENT_BATCH_FLUSH_MS - Date.now(),
    );
    state.eventFlushTimer = setTimeout(() => {
      state.eventFlushTimer = null;
      if (!this.isCurrentThreadState(state.threadId, state)) {
        return;
      }
      this.flushPendingEventBatch(state);
    }, delay);
  }

  private clearPendingEventFlush(state: ThreadState): void {
    if (state.eventFlushTimer !== null) {
      clearTimeout(state.eventFlushTimer);
      state.eventFlushTimer = null;
    }
  }

  private resetPendingEventRetry(state: ThreadState): void {
    this.clearPendingEventRetry(state);
    this.clearPendingEventFlush(state);
    state.eventRetryAttempt = 0;
    state.activeEventBatch = null;
  }

  private replayPendingEvents(state: ThreadState): void {
    if (
      !this.isCurrentThreadState(state.threadId, state) ||
      state.activeEventBatch !== null
    ) {
      return;
    }

    if (state.pendingEvents.size === 0) {
      return;
    }

    const batchSize = state.supportsRunnerEventBatch
      ? MAX_RUNNER_EVENT_BATCH_SIZE
      : 1;
    if (
      !state.supportsRunnerEventBatch ||
      state.pendingEvents.size >= batchSize
    ) {
      this.clearPendingEventFlush(state);
      this.sendNextEventBatch(state, batchSize);
      return;
    }

    this.schedulePendingEventFlush(state);
  }

  private flushPendingEventBatch(state: ThreadState): void {
    if (
      !this.isCurrentThreadState(state.threadId, state) ||
      state.activeEventBatch !== null ||
      state.pendingEvents.size === 0
    ) {
      return;
    }

    this.sendNextEventBatch(state, MAX_RUNNER_EVENT_BATCH_SIZE);
  }

  private retryActiveEventBatch(state: ThreadState): void {
    if (
      !this.isCurrentThreadState(state.threadId, state) ||
      this.handleEventDeadline(state)
    ) {
      return;
    }
    const activeBatch = state.activeEventBatch;
    if (activeBatch === null) {
      this.replayPendingEvents(state);
      return;
    }

    const events = activeBatch.eventIds
      .map((eventId) => state.pendingEvents.get(eventId))
      .filter((event): event is PendingEvent => event !== undefined);
    if (events.length !== activeBatch.eventIds.length) {
      state.activeEventBatch = null;
      this.replayPendingEvents(state);
      return;
    }

    this.pushPendingEventBatch(activeBatch.eventIds, events, state);
  }

  private completeWhenDurable(threadId: string, state: ThreadState): void {
    if (
      !this.isCurrentThreadState(threadId, state) ||
      // Once only the ending is delivered, nothing more can be queued, so an
      // empty queue means the ending is durable even if the agent never
      // returned from its abort.
      !(state.producerFinished || state.endingDelivery) ||
      state.pendingEvents.size !== 0
    ) {
      return;
    }

    const ending = state.endingDelivery;
    this.removeThread(threadId, state, true);
    if (ending === null) {
      state.completeRun();
      return;
    }
    logger.info(
      { threadId, runId: state.runId, err: ending.error },
      "Delivered the run's ending to Intelligence after live delivery stalled",
    );
    if (ending.clean) {
      state.completeRun();
    } else {
      state.failRun(ending.error);
    }
  }

  private runnerEventId(payload: Record<string, unknown>): string {
    const metadata = payload.metadata as Record<string, unknown>;
    return metadata.cpki_event_id as string;
  }

  private runnerEventSeq(payload: Record<string, unknown>): number {
    const metadata = payload.metadata as Record<string, unknown>;
    return metadata.cpki_event_seq as number;
  }

  private supportsRunnerEventBatch(response: unknown): boolean {
    if (typeof response !== "object" || response === null) {
      return false;
    }
    const capabilities = (response as { capabilities?: unknown }).capabilities;
    return (
      Array.isArray(capabilities) &&
      capabilities.includes(RUNNER_EVENT_BATCH_CAPABILITY)
    );
  }

  private isRetryableJoinError(response: unknown): boolean {
    if (typeof response !== "object" || response === null) {
      return false;
    }
    const value = response as { reason?: unknown; retryable?: unknown };
    if (value.retryable === false) {
      return false;
    }
    return value.retryable === true || value.reason === "gateway_draining";
  }

  private isPermanentEventFailure(response: unknown): boolean {
    return (
      typeof response === "object" &&
      response !== null &&
      (response as { retryable?: unknown }).retryable === false
    );
  }

  private scheduleEventDeadline(state: ThreadState): void {
    if (state.eventDeadlineTimer !== null) {
      clearTimeout(state.eventDeadlineTimer);
      state.eventDeadlineTimer = null;
    }
    if (
      !this.isCurrentThreadState(state.threadId, state) ||
      state.pendingEvents.size === 0 ||
      // Ending delivery has its own, longer bound.
      state.endingDelivery !== null
    ) {
      return;
    }

    const deadline = state.durableProgressAt + EVENT_DURABILITY_DEADLINE_MS;
    state.eventDeadlineTimer = setTimeout(
      () => {
        state.eventDeadlineTimer = null;
        if (!this.isCurrentThreadState(state.threadId, state)) {
          return;
        }

        if (!this.handleEventDeadline(state)) {
          this.scheduleEventDeadline(state);
        }
      },
      Math.max(0, deadline - Date.now()),
    );
  }

  private failThread(threadId: string, state: ThreadState, error: Error): void {
    if (!this.isCurrentThreadState(threadId, state)) {
      return;
    }
    if (state.endingDelivery !== null) {
      logger.error(
        { err: error, threadId, runId: state.runId },
        "Gave up delivering the run's ending to Intelligence",
      );
    }
    this.removeThread(threadId, state);
    try {
      state.agent?.abortRun();
    } catch {
      // The terminal durability error must still reach the subscriber.
    }
    state.failRun(error);
  }

  /**
   * Switches the run to ending-only delivery once Intelligence has
   * acknowledged nothing for the durability deadline. Returns true when the
   * caller must not go on with what it was sending.
   */
  private handleEventDeadline(state: ThreadState): boolean {
    if (state.endingDelivery !== null || state.pendingEvents.size === 0) {
      return false;
    }
    if (Date.now() < state.durableProgressAt + EVENT_DURABILITY_DEADLINE_MS) {
      return false;
    }
    this.deliverEndingOnly(
      state,
      new Error("Timed out trying to durably deliver runner events"),
      "RUNNER_EVENT_DELIVERY_TIMEOUT",
    );
    return true;
  }

  /**
   * Gives up on live delivery without giving up the run's ending.
   *
   * The agent is aborted and every event still waiting is dropped except the
   * run's RUN_STARTED and its ending (RUN_FINISHED or RUN_ERROR). From the first
   * event on that is too big, those are dropped too. A start that is dropped is
   * sent without its input instead, and a run with no ending left gets a
   * RUN_ERROR carrying `code`. What is left is resent with backoff, under the
   * same event ids so Intelligence stores each once, for up to
   * {@link ENDING_DELIVERY_DEADLINE_MS}. The run's stream stays open meanwhile,
   * so its request handler keeps the thread lock renewed, but the run leaves its
   * thread slot at once: a new run is never blocked by it.
   *
   * The stream completes once the ending is acknowledged, if it is the agent's
   * own and nothing was dropped, and otherwise fails with `error`, then or at
   * the bound. An event that is too big is reported instead of `error`.
   */
  private deliverEndingOnly(
    state: ThreadState,
    error: Error,
    code: string,
  ): void {
    const { threadId } = state;
    if (code === "RUNNER_STOP_TIMEOUT") {
      // Also when the ending is already on its way: the stop() waited long enough.
      state.resolveCompletion(false);
    }
    if (
      !this.isCurrentThreadState(threadId, state) ||
      state.endingDelivery !== null
    ) {
      return;
    }
    const pushEvent = state.pushEvent;
    if (pushEvent === null) {
      // The agent never started, so nothing was queued and there is no run on
      // Intelligence to end.
      this.failThread(threadId, state, error);
      return;
    }

    const ending: NonNullable<ThreadState["endingDelivery"]> = {
      error,
      clean: true,
      giveUpTimer: null,
    };
    state.endingDelivery = ending;
    // What is left is resent at once. A batch still in flight may hold events
    // dropped below; its late reply is ignored, and a duplicate of an event it
    // did deliver is stored once, by its event id.
    this.resetPendingEventRetry(state);

    const eventTooLarge = error instanceof RunnerEventTooLargeError;
    // Events are sent in order, so Intelligence has none from the first one on
    // that is too big. (An older one can have it if only its answer got lost,
    // which the runner cannot tell.) Any other ending, the agent's or a stop's,
    // would hide that, so the RUN_ERROR below takes its place.
    let reachedTooLarge = eventTooLarge;
    let dropped = 0;
    let startDropped = false;
    for (const [eventId, event] of state.pendingEvents) {
      const isStart = event.payload.type === EventType.RUN_STARTED;
      const isTerminal = isTerminalEventType(event.payload.type);
      if (!reachedTooLarge && event.bytes > MAX_RUNNER_EVENT_BYTES) {
        reachedTooLarge = true;
        ending.error = this.eventTooLargeError(state, event);
      }
      if (!reachedTooLarge && (isStart || isTerminal)) continue;
      state.pendingEvents.delete(eventId);
      dropped += 1;
      if (isStart) startDropped = true;
      if (isTerminal) state.terminalQueued = false;
      if (reachedTooLarge) {
        // What is sent instead takes its number. Intelligence does not replay a
        // run that skips one, and a browser would then never get the ending.
        state.nextEventSeq = Math.min(
          state.nextEventSeq,
          this.runnerEventSeq(event.payload),
        );
        state.lastQueuedEventSeq = state.nextEventSeq - 1;
      }
    }
    if (startDropped) {
      // Intelligence replays a run only from its start: without one, a browser
      // waits a minute and never gets the ending. The input is what is too big.
      pushEvent({ type: EventType.RUN_STARTED } as BaseEvent);
    }
    if (!state.terminalQueued) {
      ending.clean = false;
      // The finalizer marks the run's lifecycles closed, so nothing else is
      // appended; a stopped run keeps the RUN_FINISHED it was promised.
      const closers = state.finalizer.finalize({
        stopRequested: state.stopRequested,
        interruptionMessage: error.message,
        protocolVersion: state.protocolVersion,
      });
      const last = closers[closers.length - 1];
      pushEvent(
        state.stopRequested &&
          !reachedTooLarge &&
          last?.type === EventType.RUN_FINISHED
          ? last
          : ({
              type: EventType.RUN_ERROR,
              message: ending.error.message,
              code: reachedTooLarge ? "RUNNER_EVENT_TOO_LARGE" : code,
            } as BaseEvent),
      );
    }
    if (dropped > 0) {
      ending.clean = false;
    }

    this.stopAgent(state);

    this.threads.delete(threadId);
    this.endingDeliveries.add(state);
    // An event that is too big does not hold up the ending, so then a pending
    // stop() waits for it until its own deadline.
    if (!eventTooLarge) {
      if (state.stopTimer !== null) {
        clearTimeout(state.stopTimer);
        state.stopTimer = null;
      }
      // A pending stop() learns now that its run did not end in time.
      state.resolveCompletion(false);
    }
    if (state.eventDeadlineTimer !== null) {
      clearTimeout(state.eventDeadlineTimer);
      state.eventDeadlineTimer = null;
    }
    ending.giveUpTimer = setTimeout(() => {
      ending.giveUpTimer = null;
      this.failThread(threadId, state, ending.error);
    }, ENDING_DELIVERY_DEADLINE_MS);

    logger.warn(
      { err: error, threadId, runId: state.runId, droppedEvents: dropped },
      "Gave up live delivery of runner events; delivering only the run's ending",
    );

    this.replayPendingEvents(state);
  }

  /** Stops the agent. Its output is fenced: the ending is already queued. */
  private stopAgent(state: ThreadState): void {
    state.cancelRun();
    try {
      state.agent?.abortRun();
    } catch {
      // The ending is still delivered.
    }
  }

  private isCurrentThreadState(threadId: string, state: ThreadState): boolean {
    return (
      state.isRunning &&
      (this.threads.get(threadId) === state || this.endingDeliveries.has(state))
    );
  }

  /**
   * Tear down all resources for a thread: leave the channel,
   * disconnect the per-run socket, and remove the thread state.
   *
   * Idempotent — safe to call multiple times for the same threadId
   * (e.g. from join error handlers, finalize, and Observable teardown).
   */
  private removeThread(
    threadId: string,
    state: ThreadState,
    completed = false,
  ): void {
    // Delete first so concurrent calls see the entry as already removed.
    if (this.endingDeliveries.has(state)) {
      this.endingDeliveries.delete(state);
    } else if (this.threads.get(threadId) === state) {
      this.threads.delete(threadId);
    } else {
      return;
    }
    state.isRunning = false;
    state.resolveCompletion(completed);
    if (state.endingDelivery?.giveUpTimer) {
      clearTimeout(state.endingDelivery.giveUpTimer);
      state.endingDelivery.giveUpTimer = null;
    }
    if (state.stopTimer !== null) {
      clearTimeout(state.stopTimer);
      state.stopTimer = null;
    }
    this.clearPendingEventRetry(state);
    this.clearPendingEventFlush(state);
    if (state.eventDeadlineTimer !== null) {
      clearTimeout(state.eventDeadlineTimer);
      state.eventDeadlineTimer = null;
    }
    state.activeEventBatch = null;
    if (state.socketReconnectWatchdog !== null) {
      clearTimeout(state.socketReconnectWatchdog);
      state.socketReconnectWatchdog = null;
    }

    try {
      state.channel.leave();
    } catch {
      // Channel may already be closed/left.
    }
    try {
      state.socket.disconnect();
    } catch {
      // Socket may already be disconnected.
    }
  }
}

/** Size of a value as it is sent: UTF-8 bytes of its JSON. */
function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/** The input without {@link AGENT_ONLY_INPUT_KEYS}, if it has any of them. */
function withoutAgentOnlyInput(
  input: unknown,
): Record<string, unknown> | undefined {
  const entries = Object.entries(input ?? {});
  const kept = entries.filter(([key]) => !AGENT_ONLY_INPUT_KEYS.includes(key));
  return kept.length < entries.length ? Object.fromEntries(kept) : undefined;
}

/** Copies and measures an event to send. Throws if the event has no JSON. */
function createPendingEvent(payload: Record<string, unknown>): PendingEvent {
  let copy: Record<string, unknown>;
  try {
    copy = structuredClone(payload);
  } catch {
    // It holds something that cannot be copied, such as a function. JSON
    // leaves that out.
    copy = JSON.parse(JSON.stringify(payload));
  }
  // The copy is what is sent, so the copy is measured. Copying drops an
  // object's own `toJSON`, which can make its JSON several times bigger.
  return {
    payload: copy,
    bytes: jsonBytes(copy),
    queuedAt: Date.now(),
    sends: 0,
  };
}

/** RUN_FINISHED and RUN_ERROR end a run; Intelligence accepts one per run. */
function isTerminalEventType(type: unknown): boolean {
  return type === EventType.RUN_FINISHED || type === EventType.RUN_ERROR;
}

/**
 * Runs a thread's stop record, bounded by a deadline. Never rejects: a stop
 * that Intelligence could not record still stops the run.
 */
function recordStopWithin(
  state: ThreadState,
  deadlineMs: number,
): Promise<void> {
  const record = state.recordStop;
  if (!record) return Promise.resolve();
  const scope = { threadId: state.threadId, runId: state.runId };
  return new Promise<void>((resolve) => {
    const controller = new AbortController();
    const deadline = setTimeout(() => {
      controller.abort();
      logger.warn(
        scope,
        "Timed out recording the run's stop with Intelligence",
      );
      resolve();
    }, deadlineMs);
    Promise.resolve()
      .then(() => record(controller.signal))
      .then(
        () => {
          clearTimeout(deadline);
          resolve();
        },
        (error: unknown) => {
          clearTimeout(deadline);
          logger.warn(
            { ...scope, err: error },
            "Failed to record the run's stop with Intelligence",
          );
          resolve();
        },
      );
  });
}
