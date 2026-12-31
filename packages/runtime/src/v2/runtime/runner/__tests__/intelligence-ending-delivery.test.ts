import { AbstractAgent, EventType } from "@ag-ui/client";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import { Observable, Subject } from "rxjs";
import { logger } from "@copilotkit/shared";
import { WebSocket, WebSocketServer } from "ws";
import { afterEach, expect, test, vi } from "vitest";
import { IntelligenceAgentRunner } from "../intelligence";
import type { IntelligenceAgentRunnerOptions } from "../intelligence";

/**
 * Events that Intelligence does not accept are kept and sent again until it
 * does. A run that holds too many is ended, and what it holds is delivered all
 * the same. The sending ends when the run lost its thread lock, or when nothing
 * was accepted for `deliveryTimeoutMs`.
 *
 * The runner talks to a fake gateway over a real WebSocket with the real
 * Phoenix client, so push timeouts, socket reconnects and channel rejoins are
 * Phoenix's own. The fake keeps the gateway's rules for a runner's channel: a
 * run's channel joins only while the run holds its thread lock, or in
 * terminal-replay mode once its ending is stored; an event id is stored once
 * and a resend of it is acknowledged as a duplicate; storing the ending
 * releases the lock and leaves a terminal marker in the same step; and a
 * replay-mode channel accepts only that exact ending, alone. A lock expires
 * when the gateway is gone for {@link LOCK_TTL_MS}, because no renewal reaches it.
 */

type Frame = [string | null, string | null, string, string, any];

const TERMINAL = new Set<string>([EventType.RUN_FINISHED, EventType.RUN_ERROR]);
const isTerminal = (event: BaseEvent) => TERMINAL.has(event.type);
const eventId = (event: BaseEvent) =>
  (event as BaseEvent & { metadata: { cpki_event_id: string } }).metadata
    .cpki_event_id;

/** Keeps producing until the test ends it. */
class ControlledAgent extends AbstractAgent {
  readonly output = new Subject<BaseEvent>();
  readonly abortRun = vi.fn();

  run(input: RunAgentInput): Observable<BaseEvent> {
    return new Observable((subscriber) => {
      subscriber.next({
        type: EventType.RUN_STARTED,
        threadId: input.threadId,
        runId: input.runId,
      });
      return this.output.subscribe(subscriber);
    });
  }
}

type GatewayMode =
  /** Stores and acknowledges events. */
  | "up"
  /** Refuses every batch for now. */
  | "refusing"
  /** Alive, but stores and answers nothing (a stalled store). */
  | "stalled"
  /** Stores the next ending, then dies before acknowledging it. */
  | "dies-after-storing-ending"
  /** Stores events, but its answers get lost. */
  | "unheard"
  /** Stores events, but answers only once it is "up" again. */
  | "late-answers"
  /** Process gone: every connection is dropped. */
  | "down";

const LOCK_TTL_MS = 120_000;

const realSetTimeout = globalThis.setTimeout.bind(globalThis);
const ioTurn = () => new Promise<void>((resolve) => realSetTimeout(resolve, 2));

async function setup(options: Partial<IntelligenceAgentRunnerOptions> = {}) {
  const needsWebSocket = typeof globalThis.WebSocket === "undefined";
  if (needsWebSocket) vi.stubGlobal("WebSocket", WebSocket);
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  if (typeof address !== "object" || address === null)
    throw new Error("Missing test server address");

  let mode: GatewayMode = "up";
  let goneSince = 0;
  /** Why the gateway refuses to let a run's channel rejoin, if it does. */
  let rejoinRefusal: string | undefined;
  const locks = new Map<string, string>();
  const terminalMarkers = new Map<string, { type: string; id: string }>();
  const stored: BaseEvent[] = [];
  const storedIds = new Set<string>();
  /** Every event the runner pushed, resends included. */
  const received: BaseEvent[] = [];
  /** Every attempt to join a run's channel. */
  const joins: string[] = [];
  const heldAnswers: Array<() => void> = [];
  const replayChannels = new Map<
    WebSocket,
    Map<string, { type: string; id: string }>
  >();

  const send = (
    socket: WebSocket,
    frame: Frame,
    status: string,
    response = {},
  ) =>
    socket.send(
      JSON.stringify([
        frame[0],
        frame[1],
        frame[2],
        "phx_reply",
        { status, response },
      ]),
    );

  server.on("connection", (socket) => {
    if (mode === "down") {
      socket.terminate();
      return;
    }
    replayChannels.set(socket, new Map());
    socket.on("message", (data) => {
      const frame: Frame = JSON.parse(data.toString());
      const [, , topic, event, payload] = frame;
      if (mode === "down") return;
      if (event === "phx_join" && topic.startsWith("ingestion:")) {
        joins.push(topic);
        const runId = payload.run_id as string;
        const threadId = payload.thread_id as string;
        if (rejoinRefusal) {
          send(socket, frame, "error", { reason: rejoinRefusal });
          return;
        }
        const marker = terminalMarkers.get(runId);
        if (locks.get(threadId) === runId) {
          replayChannels.get(socket)?.delete(topic);
        } else if (marker && !locks.has(threadId)) {
          replayChannels.get(socket)?.set(topic, marker);
        } else {
          send(socket, frame, "error", { reason: "active_lock_mismatch" });
          return;
        }
        send(socket, frame, "ok", { capabilities: ["runner_event_batch_v1"] });
        return;
      }
      if (event !== "events" && event !== "event") {
        send(socket, frame, "ok");
        return;
      }

      const events = (
        event === "events" ? payload.events : [payload]
      ) as BaseEvent[];
      received.push(...events);
      if (mode === "stalled") return;
      if (mode === "refusing") {
        send(socket, frame, "error", {
          reason: "runner_event_not_durable",
          retryable: true,
        });
        return;
      }

      const terminals = events.filter(isTerminal);
      if (
        terminals.length > 1 ||
        (terminals.length === 1 && !isTerminal(events.at(-1)!))
      ) {
        send(socket, frame, "error", {
          reason: "terminal_event_not_final",
          retryable: false,
        });
        return;
      }
      const replay = replayChannels.get(socket)?.get(topic);
      if (
        replay &&
        !(
          events.length === 1 &&
          events[0].type === replay.type &&
          eventId(events[0]) === replay.id
        )
      ) {
        send(socket, frame, "error", {
          reason: "terminal_replay_mismatch",
          retryable: false,
        });
        return;
      }
      for (const item of events) {
        if (storedIds.has(eventId(item))) continue; // duplicate: already durable
        const owner = item as BaseEvent & { threadId: string; runId: string };
        if (!replay && locks.get(owner.threadId) !== owner.runId) {
          send(socket, frame, "error", {
            reason: "active_lock_mismatch",
            retryable: false,
          });
          return;
        }
        storedIds.add(eventId(item));
        stored.push(item);
        if (isTerminal(item)) {
          // One atomic step: release the run's lock, leave its marker.
          locks.delete(owner.threadId);
          terminalMarkers.set(owner.runId, {
            type: item.type,
            id: eventId(item),
          });
        }
      }
      if (mode === "dies-after-storing-ending" && terminals.length === 1) {
        // OOM-killed after the commit, before the acknowledgement.
        mode = "up";
        socket.terminate();
        return;
      }
      if (mode === "unheard") return;
      if (mode === "late-answers") {
        heldAnswers.push(() => send(socket, frame, "ok"));
        return;
      }
      send(socket, frame, "ok");
    });
  });

  const subscriptions: Array<{ unsubscribe(): void }> = [];
  const runner = new IntelligenceAgentRunner({
    url: `ws://127.0.0.1:${address.port}/runner`,
    // Liveness is the gateway's job in these tests; keep heartbeats out of
    // the fast-forwarded clock.
    heartbeatIntervalMs: 60 * 60_000,
    ...options,
  });

  /** Starts a run holding its thread's lock, as the run handler does. */
  function start(threadId = "thread-1", runId = "run-1") {
    const agent = new ControlledAgent();
    const outcome = {
      handlerEvents: [] as BaseEvent[],
      errors: [] as Error[],
      completions: 0,
    };
    locks.set(threadId, runId);
    const input: RunAgentInput = {
      threadId,
      runId,
      messages: [],
      tools: [],
      context: [],
      state: {},
      forwardedProps: {},
    };
    subscriptions.push(
      runner.run({ threadId: input.threadId, agent, input }).subscribe({
        next: (event) => outcome.handlerEvents.push(event),
        error: (error) => outcome.errors.push(error),
        complete: () => outcome.completions++,
      }),
    );
    return { agent, outcome, input };
  }

  /** Moves fake time forward while letting real socket I/O through. */
  async function advance(ms: number, step = 250) {
    for (let elapsed = 0; elapsed < ms; elapsed += step) {
      await vi.advanceTimersByTimeAsync(Math.min(step, ms - elapsed));
      await ioTurn();
    }
  }

  async function advanceUntil(
    condition: () => boolean,
    maxMs: number,
    step = 50,
  ) {
    for (let elapsed = 0; !condition(); elapsed += step) {
      if (elapsed > maxMs) throw new Error("Condition not met in time");
      await vi.advanceTimersByTimeAsync(step);
      await ioTurn();
    }
  }

  async function teardown() {
    subscriptions.forEach((subscription) => subscription.unsubscribe());
    server.clients.forEach((socket) => socket.terminate());
    vi.useRealTimers();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    if (needsWebSocket) vi.unstubAllGlobals();
  }

  return {
    runner,
    start,
    advance,
    advanceUntil,
    teardown,
    locks,
    stored,
    received,
    joins,
    refuseRejoin(reason: string) {
      rejoinRefusal = reason;
      server.clients.forEach((socket) => socket.terminate());
    },
    setMode(next: GatewayMode) {
      if (mode !== "down") goneSince = Date.now();
      else if (Date.now() - goneSince > LOCK_TTL_MS) locks.clear();
      mode = next;
      if (next === "down")
        server.clients.forEach((socket) => socket.terminate());
      if (next === "up") heldAnswers.splice(0).forEach((answer) => answer());
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const useFakeClock = () =>
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "Date",
    ],
  });

const progress = (value: number): BaseEvent => ({
  type: EventType.CUSTOM,
  name: "progress",
  value,
});
const values = (events: BaseEvent[]) =>
  events
    .filter((event) => event.type === EventType.CUSTOM)
    .map((event) => (event as BaseEvent & { value: number }).value);
const upTo = (count: number) => Array.from({ length: count }, (_, i) => i);
/** Every event is stored once, and the numbers have no gap. */
const expectCompleteOnce = (events: BaseEvent[]) =>
  expect(events.map((event) => event.metadata?.cpki_event_seq)).toEqual(
    events.map((_, index) => index + 1),
  );

test.each([
  { name: "refuses them", mode: "refusing", minutes: 25 },
  { name: "does not answer", mode: "stalled", minutes: 3 },
  { name: "stores them but does not answer", mode: "unheard", minutes: 3 },
  { name: "is gone", mode: "down", minutes: 1 },
] as const)(
  "a run keeps its events while Intelligence $name for $minutes minutes, and all are stored once and in order",
  async ({ mode, minutes }) => {
    useFakeClock();
    const gateway = await setup();
    try {
      const { agent, outcome } = gateway.start();
      await gateway.advanceUntil(() => gateway.stored.length === 1, 5_000);

      gateway.setMode(mode);
      for (let minute = 0; minute < minutes; minute += 1) {
        agent.output.next(progress(minute));
        await gateway.advance(60_000, 1_000);
      }
      expect(agent.abortRun).not.toHaveBeenCalled();
      expect(outcome).toMatchObject({ errors: [], completions: 0 });

      gateway.setMode("up");
      agent.output.next({
        type: EventType.RUN_FINISHED,
        threadId: "thread-1",
        runId: "run-1",
      });
      agent.output.complete();
      await gateway.advanceUntil(() => outcome.completions > 0, 2 * 60_000);

      expect(outcome.errors).toEqual([]);
      expect(values(gateway.stored)).toEqual(upTo(minutes));
      expect(gateway.stored.at(-1)?.type).toBe(EventType.RUN_FINISHED);
      expectCompleteOnce(gateway.stored);
      expect(gateway.locks.has("thread-1")).toBe(false);
    } finally {
      await gateway.teardown();
    }
  },
  60_000,
);

test("an ending that is stored but not acknowledged is sent again and stored once", async () => {
  useFakeClock();
  const gateway = await setup();
  try {
    const { agent, outcome } = gateway.start();
    await gateway.advanceUntil(() => gateway.stored.length === 1, 5_000);
    gateway.setMode("dies-after-storing-ending");
    agent.output.next({
      type: EventType.RUN_FINISHED,
      threadId: "thread-1",
      runId: "run-1",
    });
    agent.output.complete();
    await gateway.advanceUntil(() => outcome.completions > 0, 60_000);

    expect(outcome.errors).toEqual([]);
    expect(gateway.stored.filter(isTerminal)).toHaveLength(1);
    expect(gateway.received.filter(isTerminal).length).toBeGreaterThan(1);
  } finally {
    await gateway.teardown();
  }
});

// One of these events has about 240 bytes on the wire.
test.each([
  { name: "maxPendingEvents", limit: { maxPendingEvents: 20 } },
  { name: "maxPendingBytes", limit: { maxPendingBytes: 6_000 } },
  { name: "maxTotalPendingBytes", limit: { maxTotalPendingBytes: 6_000 } },
])(
  "a run that reaches $name is stopped, says why, and still delivers what it holds",
  async ({ limit }) => {
    useFakeClock();
    const gateway = await setup(limit);
    try {
      const { agent, outcome } = gateway.start();
      await gateway.advanceUntil(() => gateway.stored.length === 1, 5_000);

      gateway.setMode("refusing");
      agent.output.next({
        type: EventType.TEXT_MESSAGE_START,
        messageId: "m1",
        role: "assistant",
      });
      for (const value of upTo(40)) agent.output.next(progress(value));
      await gateway.advance(500);
      expect(agent.abortRun).toHaveBeenCalled();
      // The person hears of it at once, not when the events are accepted.
      expect(outcome.handlerEvents.at(-1)).toMatchObject({
        type: EventType.RUN_ERROR,
        code: "RUNNER_EVENT_QUEUE_FULL",
        message: expect.stringContaining("is kept"),
      });
      await gateway.advance(20 * 60_000, 2_000);
      expect(outcome).toMatchObject({ errors: [], completions: 0 });
      expect(gateway.locks.get("thread-1")).toBe("run-1");

      gateway.setMode("up");
      await gateway.advanceUntil(() => outcome.errors.length > 0, 60_000);

      // What fitted is stored without a gap, and nothing after it.
      const kept = values(gateway.stored);
      expect(kept.length).toBeGreaterThan(5);
      expect(kept.length).toBeLessThan(30);
      expect(kept).toEqual(upTo(kept.length));
      expect(gateway.stored.slice(-2).map(({ type }) => type)).toEqual([
        EventType.TEXT_MESSAGE_END,
        EventType.RUN_ERROR,
      ]);
      expectCompleteOnce(gateway.stored);
      expect(outcome.errors.map(({ name }) => name)).toEqual([
        "RunnerEventQueueFullError",
      ]);
    } finally {
      await gateway.teardown();
    }
  },
  60_000,
);

test("maxTotalPendingBytes counts all runs together, and what a run held is free again once it ends", async () => {
  useFakeClock();
  const gateway = await setup({ maxTotalPendingBytes: 4_000 });
  try {
    const first = gateway.start("thread-1", "run-1");
    const second = gateway.start("thread-2", "run-2");
    await gateway.advanceUntil(() => gateway.stored.length === 2, 5_000);
    gateway.setMode("refusing");
    for (const value of upTo(12)) first.agent.output.next(progress(value));
    await gateway.advance(500);
    expect(first.agent.abortRun).not.toHaveBeenCalled();
    for (const value of upTo(12)) second.agent.output.next(progress(value));
    await gateway.advance(500);
    expect(second.agent.abortRun).toHaveBeenCalled();
    expect(first.agent.abortRun).not.toHaveBeenCalled();

    gateway.setMode("up");
    await gateway.advanceUntil(() => second.outcome.errors.length > 0, 60_000);
    await gateway.advance(5_000);
    const third = gateway.start("thread-3", "run-3");
    await gateway.advance(1_000);
    gateway.setMode("refusing");
    for (const value of upTo(12)) third.agent.output.next(progress(value));
    await gateway.advance(500);
    expect(third.agent.abortRun).not.toHaveBeenCalled();
  } finally {
    await gateway.teardown();
  }
});

test("a stop that is not accepted within a minute rejects, and everything is still delivered", async () => {
  useFakeClock();
  const gateway = await setup();
  try {
    const { agent, outcome } = gateway.start();
    await gateway.advanceUntil(() => gateway.stored.length === 1, 5_000);
    gateway.setMode("refusing");
    for (const value of upTo(5)) agent.output.next(progress(value));
    await gateway.advance(500);
    let stopped: unknown = "waiting";
    gateway.runner.stop({ threadId: "thread-1" }).then(
      (result) => (stopped = result),
      (error) => (stopped = error),
    );
    await gateway.advance(59_000);
    expect(stopped).toBe("waiting");
    await gateway.advance(2_000);
    expect(stopped).toBeInstanceOf(Error);
    await gateway.advance(5 * 60_000, 1_000);

    // The run is still open, so a new stop waits for it again.
    const again = gateway.runner.stop({ threadId: "thread-1" });
    gateway.setMode("up");
    await gateway.advanceUntil(() => outcome.completions > 0, 60_000);
    await expect(again).resolves.toBe(true);
    expect(outcome.errors).toEqual([]);
    expect(values(gateway.stored)).toEqual(upTo(5));
    expect(gateway.stored.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    expectCompleteOnce(gateway.stored);
  } finally {
    await gateway.teardown();
  }
});

test("a run is given up when nothing is accepted for deliveryTimeoutMs, and it holds nothing after that", async () => {
  useFakeClock();
  const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);
  const gateway = await setup({
    deliveryTimeoutMs: 5 * 60_000,
    maxTotalPendingBytes: 4_000,
  });
  try {
    const { agent, outcome } = gateway.start();
    await gateway.advanceUntil(() => gateway.stored.length === 1, 5_000);
    gateway.setMode("refusing");
    agent.output.next(progress(0));
    await gateway.advance(4 * 60_000, 1_000);
    // An accepted batch starts the time anew.
    gateway.setMode("up");
    await gateway.advanceUntil(() => gateway.stored.length === 2, 5_000);
    gateway.setMode("refusing");
    for (const value of upTo(12)) agent.output.next(progress(value));
    await gateway.advance(4 * 60_000, 1_000);
    expect(outcome.errors).toEqual([]);
    await gateway.advance(61_000, 1_000);

    expect(outcome.errors.map(({ message }) => message)).toEqual([
      expect.stringContaining("accepted no events of run run-1"),
    ]);
    expect(agent.abortRun).toHaveBeenCalled();
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "run-1", droppedEvents: 12 }),
      "Gave up delivering runner events to Intelligence",
    );
    // No timer is left that would keep the process from exiting.
    await gateway.advance(1_000);
    expect(vi.getTimerCount()).toBe(0);

    // Another run gets the room that this one held.
    gateway.setMode("up");
    const next = gateway.start("thread-2", "run-2");
    await gateway.advanceUntil(() => gateway.stored.length === 3, 5_000);
    gateway.setMode("refusing");
    for (const value of upTo(12)) next.agent.output.next(progress(value));
    await gateway.advance(500);
    expect(next.agent.abortRun).not.toHaveBeenCalled();
  } finally {
    await gateway.teardown();
  }
});

test.each(["thread_not_found", "api_key_authority_denied"])(
  "a run whose rejoin is refused with %s ends at once",
  async (reason) => {
    useFakeClock();
    const gateway = await setup();
    try {
      const { agent, outcome } = gateway.start();
      await gateway.advanceUntil(() => gateway.stored.length === 1, 5_000);
      gateway.setMode("stalled");
      agent.output.next(progress(0));
      await gateway.advance(500);
      gateway.refuseRejoin(reason);
      await gateway.advanceUntil(() => outcome.errors.length > 0, 30_000);
      expect(outcome.errors[0].message).toContain(reason);
      expect(agent.abortRun).toHaveBeenCalled();
    } finally {
      await gateway.teardown();
    }
  },
);

test("a run whose lock expired while Intelligence was gone fails, and the log counts what it dropped", async () => {
  useFakeClock();
  const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);
  const gateway = await setup();
  try {
    const { agent, outcome } = gateway.start();
    await gateway.advanceUntil(() => gateway.stored.length === 1, 5_000);
    gateway.setMode("down");
    for (const value of upTo(3)) agent.output.next(progress(value));
    await gateway.advance(3 * 60_000, 1_000);
    gateway.setMode("up");
    await gateway.advanceUntil(() => outcome.errors.length > 0, 60_000);

    expect(outcome.errors[0].message).toContain("active_lock_mismatch");
    expect(gateway.stored).toHaveLength(1);
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "run-1", droppedEvents: 3 }),
      "Gave up delivering runner events to Intelligence",
    );
  } finally {
    await gateway.teardown();
  }
});

test("a caller that no longer listens to a run drops its events, and the log counts them", async () => {
  useFakeClock();
  const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);
  const gateway = await setup();
  const { agent } = gateway.start();
  await gateway.advanceUntil(() => gateway.stored.length === 1, 5_000);
  gateway.setMode("refusing");
  for (const value of upTo(3)) agent.output.next(progress(value));
  await gateway.advance(500);
  // Unsubscribes from the run.
  await gateway.teardown();
  expect(logged).toHaveBeenCalledWith(
    expect.objectContaining({ runId: "run-1", droppedEvents: 3 }),
    "Gave up delivering runner events to Intelligence",
  );
});

test("a run that lost its thread to another run stops sending and says so", async () => {
  useFakeClock();
  const gateway = await setup();
  try {
    const { agent, outcome } = gateway.start();
    await gateway.advanceUntil(() => gateway.stored.length === 1, 5_000);
    gateway.setMode("down");
    agent.output.next(progress(0));
    await gateway.advance(4 * 60_000, 1_000);
    gateway.locks.set("thread-1", "run-2");
    gateway.setMode("up");
    await gateway.advanceUntil(() => outcome.errors.length > 0, 60_000);

    expect(outcome.errors[0].message).toContain("active_lock_mismatch");
    expect(agent.abortRun).toHaveBeenCalled();
    const joins = gateway.joins.length;
    await gateway.advance(5 * 60_000, 1_000);
    expect(gateway.joins).toHaveLength(joins);
    expect(values(gateway.stored)).toEqual([]);
  } finally {
    await gateway.teardown();
  }
});

test("a new run starts on a thread whose previous run is only being delivered", async () => {
  useFakeClock();
  const gateway = await setup();
  try {
    const first = gateway.start();
    await gateway.advanceUntil(() => gateway.stored.length === 1, 5_000);
    gateway.setMode("unheard");
    first.agent.output.next({
      type: EventType.RUN_FINISHED,
      threadId: "thread-1",
      runId: "run-1",
    });
    first.agent.output.complete();
    await gateway.advanceUntil(() => gateway.stored.length === 2, 5_000);

    // The ending is stored, so the lock is free, but the runner does not know.
    const second = gateway.start("thread-1", "run-2");
    expect(second.outcome.errors).toEqual([]);
    gateway.setMode("up");
    await gateway.advanceUntil(() => gateway.stored.length === 3, 60_000);
    expect(gateway.stored.at(-1)).toMatchObject({ runId: "run-2" });
    expect(await gateway.runner.isRunning({ threadId: "thread-1" })).toBe(true);
  } finally {
    await gateway.teardown();
  }
});

const overTheEventLimit = "x".repeat(8 * 1024 * 1024);

test("an event over the limit has a minute to be stored", async () => {
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "Date",
    ],
  });
  const gateway = await setup();
  try {
    const { agent, outcome } = gateway.start();
    await gateway.advanceUntil(() => gateway.stored.length === 1, 5_000);

    // Phoenix waits 10 seconds for an answer, and any other event is sent again
    // after that.
    gateway.setMode("late-answers");
    agent.output.next({
      type: EventType.CUSTOM,
      name: "export",
      value: overTheEventLimit,
    });
    await gateway.advanceUntil(() => gateway.stored.length === 2, 20_000);
    await gateway.advance(30_000);
    gateway.setMode("up");
    agent.output.next({
      type: EventType.RUN_FINISHED,
      threadId: "thread-1",
      runId: "run-1",
    });
    agent.output.complete();
    await gateway.advanceUntil(
      () => outcome.errors.length + outcome.completions > 0,
      5_000,
    );

    expect(outcome).toMatchObject({ errors: [], completions: 1 });
    expect(gateway.received.map((event) => event.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.CUSTOM,
      EventType.RUN_FINISHED,
    ]);
  } finally {
    await gateway.teardown();
  }
});

test("a stop waits at most a minute for the ending of a run whose event was too big", async () => {
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "Date",
    ],
  });
  const gateway = await setup();
  try {
    const { agent } = gateway.start();
    await gateway.advanceUntil(() => gateway.stored.length === 1, 5_000);

    gateway.setMode("stalled");
    agent.output.next({
      type: EventType.CUSTOM,
      name: "export",
      value: overTheEventLimit,
    });
    await gateway.advanceUntil(() => gateway.received.length === 2, 20_000);
    // The event is lost with its connection, and it is sent a second time.
    gateway.setMode("down");
    gateway.setMode("stalled");
    await gateway.advanceUntil(() => gateway.received.length === 3, 20_000);
    let outcome: unknown = "still waiting";
    gateway.runner.stop({ threadId: "thread-1" }).then(
      (stopped) => (outcome = stopped),
      (error) => (outcome = error),
    );
    // It is lost again, and it is not sent a third time.
    gateway.setMode("down");
    gateway.setMode("stalled");

    // The ending is on its way, so the stop does not give up on it at once.
    await gateway.advance(59_000);
    expect(gateway.received[3]?.type).toBe(EventType.RUN_ERROR);
    expect(outcome).toBe("still waiting");
    await gateway.advance(2_000);
    expect(outcome).toBeInstanceOf(Error);
  } finally {
    await gateway.teardown();
  }
});
