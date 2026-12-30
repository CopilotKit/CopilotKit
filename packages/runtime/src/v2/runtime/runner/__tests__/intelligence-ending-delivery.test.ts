import { AbstractAgent, EventType } from "@ag-ui/client";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import { logger } from "@copilotkit/shared";
import { Observable, Subject } from "rxjs";
import { WebSocket, WebSocketServer } from "ws";
import { afterEach, expect, test, vi } from "vitest";
import {
  ENDING_DELIVERY_DEADLINE_MS,
  IntelligenceAgentRunner,
} from "../intelligence";

/**
 * A run whose events Intelligence stops acknowledging still gets its ending
 * recorded, exactly once, when Intelligence comes back within the bound, and
 * gives up cleanly when it does not.
 *
 * The runner talks to a fake gateway over a real WebSocket with the real
 * Phoenix client, so push timeouts, socket reconnects and channel rejoins are
 * Phoenix's own. The fake keeps the realtime gateway's runner-channel rules
 * (apps/realtime-gateway, sources/runner_channel.ex and runner_event_store.ex):
 * a run's channel joins only while the run holds its thread lock, or in
 * terminal-replay mode once its ending is stored; an event id is stored once
 * and a resend of it is acknowledged as a duplicate; storing the ending
 * releases the lock and leaves a terminal marker in the same step; and a
 * replay-mode channel accepts only that exact ending, alone.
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
  /** Alive, but stores and answers nothing (a stalled store). */
  | "stalled"
  /** Its write buffer is full: takes one batch every `SLOW_BATCH_MS`. */
  | "slow"
  /** Stores the next ending, then dies before acknowledging it. */
  | "dies-after-storing-ending"
  /** Stores events, but its answers get lost. */
  | "unheard"
  /** Stores events, but answers only once it is "up" again. */
  | "late-answers"
  /** Process gone: every connection is dropped. */
  | "down";

const SLOW_BATCH_MS = 1_200;

const realSetTimeout = globalThis.setTimeout.bind(globalThis);
const ioTurn = () => new Promise<void>((resolve) => realSetTimeout(resolve, 2));

async function setup() {
  const needsWebSocket = typeof globalThis.WebSocket === "undefined";
  if (needsWebSocket) vi.stubGlobal("WebSocket", WebSocket);
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  if (typeof address !== "object" || address === null)
    throw new Error("Missing test server address");

  let mode: GatewayMode = "up";
  let nextSlowBatchAt = 0;
  const locks = new Map<string, string>();
  const terminalMarkers = new Map<string, { type: string; id: string }>();
  const stored: BaseEvent[] = [];
  const storedIds = new Set<string>();
  /** Every event the runner pushed, resends included. */
  const received: BaseEvent[] = [];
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
        const runId = payload.run_id as string;
        const threadId = payload.thread_id as string;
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
      if (mode === "slow") {
        if (Date.now() < nextSlowBatchAt) {
          send(socket, frame, "error", {
            reason: "runner_event_store_full",
            retryable: true,
          });
          return;
        }
        nextSlowBatchAt = Date.now() + SLOW_BATCH_MS;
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
  });

  /** Starts run-1 on thread-1 holding the thread lock, as the run handler does. */
  function start() {
    const agent = new ControlledAgent();
    const outcome = {
      handlerEvents: [] as BaseEvent[],
      errors: [] as Error[],
      completions: 0,
    };
    locks.set("thread-1", "run-1");
    const input: RunAgentInput = {
      threadId: "thread-1",
      runId: "run-1",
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
    setMode(next: GatewayMode) {
      mode = next;
      if (next === "down")
        server.clients.forEach((socket) => socket.terminate());
      if (next === "up") heldAnswers.splice(0).forEach((answer) => answer());
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

test("a run whose gateway stalls past the deadline and recovers gets its ending stored exactly once", async () => {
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

    agent.output.next({
      type: EventType.TEXT_MESSAGE_START,
      messageId: "m1",
      role: "assistant",
    });
    agent.output.next({
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "m1",
      delta: "Hel",
    });
    await gateway.advanceUntil(() => gateway.stored.length === 3, 5_000);

    // The gateway stops acknowledging while the agent keeps writing.
    gateway.setMode("stalled");
    agent.output.next({
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "m1",
      delta: "lo",
    });
    agent.output.next({
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "m1",
      delta: "!",
    });
    await gateway.advance(61_000);

    // Past the 60 s deadline: the agent is stopped and the handler hears of
    // the failure, but the stream stays open so the thread lock stays held,
    // and the thread is free for a new run.
    expect(agent.abortRun).toHaveBeenCalled();
    expect(outcome.handlerEvents.map((event) => event.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.RUN_ERROR,
    ]);
    expect(outcome.errors).toEqual([]);
    expect(outcome.completions).toBe(0);
    expect(await gateway.runner.isRunning({ threadId: "thread-1" })).toBe(
      false,
    );
    expect(() =>
      gateway.runner.run({
        threadId: "thread-1",
        agent: new ControlledAgent(),
        input: {
          threadId: "thread-1",
          runId: "run-2",
          messages: [],
          tools: [],
          context: [],
          state: {},
          forwardedProps: {},
        },
      }),
    ).not.toThrow();
    expect(gateway.locks.get("thread-1")).toBe("run-1");
    expect(gateway.stored.filter(isTerminal)).toEqual([]);

    // Still stalled a minute later; then the gateway stores the ending and is
    // killed before it can acknowledge it, and comes straight back.
    await gateway.advance(60_000);
    gateway.setMode("dies-after-storing-ending");
    await gateway.advanceUntil(
      () => outcome.errors.length + outcome.completions > 0,
      2 * 60_000,
    );

    const endings = gateway.stored.filter(isTerminal);
    expect(endings).toHaveLength(1);
    expect(endings[0]).toMatchObject({
      type: EventType.RUN_ERROR,
      code: "RUNNER_EVENT_DELIVERY_TIMEOUT",
      threadId: "thread-1",
      runId: "run-1",
    });
    // The runner sent that ending more than once; the gateway stored it once.
    const sentEndings = gateway.received.filter(isTerminal);
    expect(sentEndings.length).toBeGreaterThan(1);
    expect(new Set(sentEndings.map(eventId))).toEqual(
      new Set([eventId(endings[0])]),
    );
    expect(new Set(gateway.stored.map(eventId)).size).toBe(
      gateway.stored.length,
    );
    // Nothing follows the ending, and the text written while stalled was shed.
    expect(gateway.stored.at(-1)).toBe(endings[0]);
    expect(gateway.stored.map((event) => event.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.RUN_ERROR,
    ]);

    // The run failed, and says why, once its ending was safe; the lock is free.
    expect(outcome.completions).toBe(0);
    expect(outcome.errors).toHaveLength(1);
    expect(outcome.errors[0].message).toMatch(/durably deliver/i);
    expect(gateway.locks.has("thread-1")).toBe(false);
  } finally {
    await gateway.teardown();
  }
});

test("a stopped run keeps its events while a full gateway still takes them", async () => {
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

    // About 100 batches of 32: more than 60 s of work at the slow pace, less
    // than the 5 minutes an ending may take.
    gateway.setMode("slow");
    const deltas = Array.from({ length: 3_200 }, (_, index) => `${index} `);
    agent.output.next({
      type: EventType.TEXT_MESSAGE_START,
      messageId: "m1",
      role: "assistant",
    });
    for (const delta of deltas) {
      agent.output.next({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "m1",
        delta,
      });
    }
    // Let the run queue them all; a stop fences only what comes after it.
    await gateway.advance(3_000, 100);
    gateway.runner.stop({ threadId: "thread-1" }).catch(() => undefined);

    await gateway.advanceUntil(
      () => outcome.errors.length + outcome.completions > 0,
      4 * 60_000,
      100,
    );

    const contents = gateway.stored.filter(
      (event) => event.type === EventType.TEXT_MESSAGE_CONTENT,
    );
    expect(contents.length).toBe(deltas.length);
    expect(gateway.stored.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    expect(outcome.errors).toEqual([]);
    expect(outcome.completions).toBe(1);
  } finally {
    await gateway.teardown();
  }
}, 60_000);

test("a stop during a stall gives the gateway the full deadline from the stop", async () => {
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

    gateway.setMode("stalled");
    agent.output.next({
      type: EventType.TEXT_MESSAGE_START,
      messageId: "m1",
      role: "assistant",
    });
    agent.output.next({
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "m1",
      delta: "answer",
    });
    await gateway.advance(30_000);
    gateway.runner.stop({ threadId: "thread-1" }).catch(() => undefined);

    // 70 s after the last acknowledgement, 40 s after the stop.
    await gateway.advance(40_000);
    gateway.setMode("up");
    await gateway.advanceUntil(
      () => outcome.errors.length + outcome.completions > 0,
      60_000,
    );

    expect(gateway.stored.map((event) => event.type)).toContain(
      EventType.TEXT_MESSAGE_CONTENT,
    );
    expect(gateway.stored.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    expect(outcome.errors).toEqual([]);
    expect(outcome.completions).toBe(1);
  } finally {
    await gateway.teardown();
  }
}, 60_000);

test("a stopped run gives up once a gateway that was still taking events takes none", async () => {
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "Date",
    ],
  });
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  const gateway = await setup();
  try {
    const { agent, outcome } = gateway.start();
    await gateway.advanceUntil(() => gateway.stored.length === 1, 5_000);

    gateway.setMode("slow");
    agent.output.next({
      type: EventType.TEXT_MESSAGE_START,
      messageId: "m1",
      role: "assistant",
    });
    for (let index = 0; index < 3_200; index += 1) {
      agent.output.next({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "m1",
        delta: `${index} `,
      });
    }
    await gateway.advance(3_000, 100);
    const stopped = gateway.runner
      .stop({ threadId: "thread-1" })
      .catch((error: Error) => error);
    const isRunning = () => gateway.runner.isRunning({ threadId: "thread-1" });

    // Past 60 s from the stop, but still moving: the run goes on.
    await gateway.advance(70_000);
    expect(await isRunning()).toBe(true);

    gateway.setMode("stalled");
    await gateway.advance(55_000);
    expect(await isRunning()).toBe(true);
    await gateway.advance(10_000);
    expect(await isRunning()).toBe(false);
    expect(await stopped).toBeInstanceOf(Error);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "thread-1",
        runId: "run-1",
        droppedEvents: expect.any(Number),
      }),
      expect.stringContaining("delivering only the run's ending"),
    );

    // The ending still arrives once the gateway answers again.
    gateway.setMode("up");
    await gateway.advanceUntil(() => outcome.errors.length > 0, 60_000);
    expect(gateway.stored.at(-1)?.type).toBe(EventType.RUN_FINISHED);
  } finally {
    await gateway.teardown();
    warn.mockRestore();
  }
}, 60_000);

test("a run whose gateway never recovers gives up cleanly after the ending's bound", async () => {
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

    gateway.setMode("stalled");
    agent.output.next({ type: EventType.CUSTOM, name: "progress", value: 1 });
    await gateway.advance(61_000);
    expect(outcome.errors).toEqual([]);

    // The gateway's process dies for good: connections drop and reconnects fail.
    gateway.setMode("down");
    await gateway.advance(ENDING_DELIVERY_DEADLINE_MS - 2_000, 1_000);
    expect(outcome.errors).toEqual([]);
    expect(outcome.completions).toBe(0);

    await gateway.advance(3_000);
    expect(outcome.errors).toHaveLength(1);
    expect(outcome.errors[0].message).toMatch(/durably deliver/i);
    expect(outcome.completions).toBe(0);
    expect(agent.abortRun).toHaveBeenCalled();
    expect(await gateway.runner.isRunning({ threadId: "thread-1" })).toBe(
      false,
    );

    // It stopped trying: nothing more is sent once it gave up.
    gateway.setMode("up");
    const sentAtGiveUp = gateway.received.length;
    await gateway.advance(60_000, 1_000);
    expect(gateway.received.length).toBe(sentAtGiveUp);
    expect(gateway.stored.filter(isTerminal)).toEqual([]);
  } finally {
    await gateway.teardown();
  }
});

const overTheEventLimit = "x".repeat(8 * 1024 * 1024);

test.each([
  {
    name: "ending is too big",
    tooBig: EventType.RUN_FINISHED,
    last: [
      {
        type: EventType.RUN_FINISHED,
        threadId: "thread-1",
        runId: "run-1",
        result: overTheEventLimit,
      },
    ],
  },
  {
    name: "event before the ending is too big",
    tooBig: EventType.CUSTOM,
    last: [
      { type: EventType.CUSTOM, name: "export", value: overTheEventLimit },
      { type: EventType.RUN_FINISHED, threadId: "thread-1", runId: "run-1" },
    ],
  },
])(
  "a stalled run whose $name ends with an error that says so and no gap",
  async ({ tooBig, last }) => {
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

      // The next event is stored, but the runner never hears of it. So the
      // last ones are still waiting when it gives up on live delivery.
      gateway.setMode("unheard");
      agent.output.next({ type: EventType.CUSTOM, name: "progress", value: 1 });
      last.forEach((event) => agent.output.next(event));
      await gateway.advance(61_000);

      gateway.setMode("up");
      await gateway.advanceUntil(
        () => outcome.errors.length + outcome.completions > 0,
        2 * 60_000,
      );

      // A browser gets a run from Intelligence only if its numbers have no gap.
      expect(
        gateway.stored.map((event) => [
          event.type,
          event.metadata?.cpki_event_seq,
        ]),
      ).toEqual([
        [EventType.RUN_STARTED, 1],
        [EventType.CUSTOM, 2],
        [EventType.RUN_ERROR, 3],
      ]);
      expect(gateway.stored.at(-1)).toMatchObject({
        code: "RUNNER_EVENT_TOO_LARGE",
        message: expect.stringContaining(`a ${tooBig} event of 8388`),
      });
      expect(outcome.errors.map((error) => error.name)).toEqual([
        "RunnerEventTooLargeError",
      ]);
    } finally {
      await gateway.teardown();
    }
  },
);

test("an event over the limit has until the deadline to be stored", async () => {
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
