import { AbstractAgent, EventType } from "@ag-ui/client";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import { Observable, Subject } from "rxjs";
import { WebSocket, WebSocketServer } from "ws";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { IntelligenceAgentRunner } from "../intelligence";

/**
 * A server refuses a WebSocket message over its size limit by closing the
 * connection, so the runner never gets an answer to it. A message whose events
 * are too big to store is answered, with a refusal. These tests run the real
 * Phoenix client against a real WebSocket server that has both limits.
 */
const SERVER_LIMIT_BYTES = 10_000_000;
const STORAGE_LIMIT_BYTES = 8 * 1024 * 1024;

type Refusal = "connection closed" | "answered";

/** Waits long enough for a busy machine. */
const waitFor = (check: () => void) => vi.waitFor(check, 8_000);

type StoredEvent = BaseEvent & {
  delta?: string;
  snapshot?: { version: number };
  value?: unknown;
  input?: RunAgentInput;
  code?: string;
  message?: string;
  metadata: { cpki_event_id: string; cpki_event_seq: number };
};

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

/**
 * What Intelligence counts for its storage limit: the JSON as its database
 * prints it, with a space after every ":" and ",". Text counts the same as on
 * the wire, and structured data counts for more.
 */
function storedBytes(events: StoredEvent[]): number {
  let spaces = 0;
  const json = JSON.stringify(events, (_key, value: unknown) => {
    if (Array.isArray(value)) spaces += Math.max(0, value.length - 1);
    else if (typeof value === "object" && value !== null)
      spaces += Math.max(0, 2 * Object.keys(value).length - 1);
    return value;
  });
  return Buffer.byteLength(json) + spaces;
}

async function setup({
  input = {},
  limits = true,
  storageLimit = STORAGE_LIMIT_BYTES,
  cannotStore = () => false,
  lostMessages = [],
  lostAnswer,
  refusal = { reason: "invalid_event_batch", retryable: false },
  stopRecordMs,
  beforeRefusal = () => undefined,
}: {
  input?: Partial<RunAgentInput>;
  /** An older server takes and stores events of any size. */
  limits?: boolean;
  /** Most bytes of events it stores at once. */
  storageLimit?: number;
  /** Events the server refuses for what they hold, whatever their size. */
  cannotStore?: (event: StoredEvent) => boolean;
  /** The connection breaks on these messages, counted from 1. They are lost. */
  lostMessages?: number[];
  /** The connection breaks once this message is stored, before its answer. */
  lostAnswer?: number;
  /** The answer to events that are too big to store. */
  refusal?: { reason: string; retryable: boolean };
  /** How long it takes to put a stop on record; left out, nothing records it. */
  stopRecordMs?: number;
  /** Runs when events are too big to store, before the runner hears of it. */
  beforeRefusal?: (runner: IntelligenceAgentRunner) => void;
} = {}) {
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    maxPayload: limits ? SERVER_LIMIT_BYTES : 0,
  });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  if (typeof address !== "object" || address === null)
    throw new Error("Missing test server address");

  const stored: StoredEvent[] = [];
  /** The types of the stored events, and when a stop got on record. */
  const timeline: string[] = [];
  const messageBytes: number[] = [];
  /** How the server refused each message that was too big for it. */
  const refusals: Refusal[] = [];
  server.on("connection", (socket) => {
    // `ws` reports a message over `maxPayload` here and closes with 1009.
    socket.on("error", () => refusals.push("connection closed"));
    socket.on("message", (data) => {
      const text = data.toString();
      const [joinRef, ref, topic, event, payload] = JSON.parse(text);
      const reply = (status: "ok" | "error", response: object) =>
        socket.send(
          JSON.stringify([
            joinRef,
            ref,
            topic,
            "phx_reply",
            { status, response },
          ]),
        );
      if (event === "phx_join") {
        reply("ok", { capabilities: ["runner_event_batch_v1"] });
        return;
      }
      if (event === "events") {
        const events: StoredEvent[] = payload.events;
        messageBytes.push(Buffer.byteLength(text));
        if (lostMessages.includes(messageBytes.length)) {
          socket.terminate();
          return;
        }
        if (
          (limits && storedBytes(events) > storageLimit) ||
          events.some(cannotStore)
        ) {
          refusals.push("answered");
          beforeRefusal(runner);
          reply("error", refusal);
          return;
        }
        // Intelligence stores an event id once and answers "ok" to a repeat.
        const storedIds = stored.map((item) => item.metadata.cpki_event_id);
        const added = events.filter(
          (item) => !storedIds.includes(item.metadata.cpki_event_id),
        );
        stored.push(...added);
        timeline.push(...added.map(({ type }) => type));
        if (messageBytes.length === lostAnswer) {
          socket.terminate();
          return;
        }
      }
      reply("ok", {});
    });
  });

  const runner = new IntelligenceAgentRunner({
    url: `ws://127.0.0.1:${address.port}/runner`,
  });
  const agent = new ControlledAgent();
  const outcome = { errors: [] as Error[], completions: 0 };
  /** What the request handler hears of the run. */
  const notified: string[] = [];
  const subscription = runner
    .run({
      threadId: "thread-1",
      agent,
      ...(stopRecordMs === undefined
        ? {}
        : {
            recordStop: async () => {
              await new Promise((resolve) => setTimeout(resolve, stopRecordMs));
              timeline.push("stop recorded");
            },
          }),
      input: {
        threadId: "thread-1",
        runId: "run-1",
        messages: [],
        tools: [],
        context: [],
        state: {},
        forwardedProps: {},
        ...input,
      },
    })
    .subscribe({
      next: ({ type }) => notified.push(type),
      error: (error) => outcome.errors.push(error),
      complete: () => outcome.completions++,
    });

  return {
    agent,
    outcome,
    notified,
    stored,
    timeline,
    messageBytes,
    /** Waits for the run to end after exactly these refusals. */
    async waitForEnd(expected: Refusal[] = []) {
      await waitFor(() =>
        expect({
          refusals,
          ended: outcome.errors.length + outcome.completions > 0,
        }).toEqual({ refusals: expected, ended: true }),
      );
    },
    async teardown() {
      subscription.unsubscribe();
      server.clients.forEach((socket) => socket.terminate());
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const text = (delta: string) => ({
  type: EventType.TEXT_MESSAGE_CONTENT,
  messageId: "m1",
  delta,
});

const finished = {
  type: EventType.RUN_FINISHED,
  threadId: "thread-1",
  runId: "run-1",
};

/** State like a table: many small values, stored 13% bigger than it is sent. */
const rows = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    id: 1000 + index,
    name: `Widget ${index}`,
    price: 12.5,
    inStock: true,
  }));

/** 7.8 MB on the wire, which fits in a message, and 8.8 MB when stored. */
const TOO_MANY_ROWS_TO_STORE = 124_000;

/** A browser gets a run from Intelligence only if its numbers have no gap. */
const expectNoGap = (stored: StoredEvent[]) =>
  expect(stored.map((event) => event.metadata.cpki_event_seq)).toEqual(
    stored.map((_, index) => index + 1),
  );

beforeEach(() => {
  if (typeof globalThis.WebSocket === "undefined")
    vi.stubGlobal("WebSocket", WebSocket);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/**
 * The AG-UI client passes on a TypeError of a listener only in tests. In
 * production it logs the error and the run goes on.
 */
const useProductionClient = () => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("VITEST_WORKER_ID", "");
};

test("events that are too big for one message together are sent in several, complete and in order", async () => {
  const gateway = await setup();
  try {
    await waitFor(() => expect(gateway.stored).toHaveLength(1));

    // 30 events, fewer than a full batch. Three bytes a character in UTF-8, so
    // 5 million characters are 15 MB on the wire.
    const deltas = Array.from(
      { length: 30 },
      (_, index) => `${index}:${"€".repeat(166_000)}`,
    );
    gateway.agent.output.next({
      type: EventType.TEXT_MESSAGE_START,
      messageId: "m1",
      role: "assistant",
    });
    for (const delta of deltas) gateway.agent.output.next(text(delta));
    gateway.agent.output.next({
      type: EventType.TEXT_MESSAGE_END,
      messageId: "m1",
    });
    gateway.agent.output.next(finished);
    gateway.agent.output.complete();

    await gateway.waitForEnd();

    expect(gateway.outcome).toEqual({ errors: [], completions: 1 });
    expect(
      gateway.stored
        .filter((event) => event.type === EventType.TEXT_MESSAGE_CONTENT)
        .map((event) => event.delta),
    ).toEqual(deltas);
    expectNoGap(gateway.stored);
    expect(gateway.stored.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    expect(Math.max(...gateway.messageBytes)).toBeGreaterThan(3_000_000);
    expect(Math.max(...gateway.messageBytes)).toBeLessThanOrEqual(4_000_000);
  } finally {
    await gateway.teardown();
  }
}, 20_000);

test("state snapshots that are too big to store together are stored in several messages, complete and in order", async () => {
  const gateway = await setup();
  try {
    await waitFor(() => expect(gateway.stored).toHaveLength(1));

    // 14 MB on the wire. A batch of these that fills a whole message is over
    // the storage limit.
    const versions = Array.from({ length: 30 }, (_, index) => index);
    for (const version of versions)
      gateway.agent.output.next({
        type: EventType.STATE_SNAPSHOT,
        snapshot: { version, rows: rows(8_000) },
      });
    gateway.agent.output.next(finished);
    gateway.agent.output.complete();

    await gateway.waitForEnd();

    expect(gateway.outcome).toEqual({ errors: [], completions: 1 });
    expect(gateway.stored.map((event) => event.type)).toEqual([
      EventType.RUN_STARTED,
      ...versions.map(() => EventType.STATE_SNAPSHOT),
      EventType.RUN_FINISHED,
    ]);
    expect(
      gateway.stored.slice(1, -1).map((event) => event.snapshot?.version),
    ).toEqual(versions);
  } finally {
    await gateway.teardown();
  }
}, 20_000);

test.each([
  {
    name: "for a message",
    bigEvent: text("x".repeat(SERVER_LIMIT_BYTES + 1)),
    message: /TEXT_MESSAGE_CONTENT event of \d+ bytes/,
    refusals: ["connection closed" as const, "connection closed" as const],
  },
  {
    name: "to store",
    bigEvent: {
      type: EventType.STATE_SNAPSHOT,
      snapshot: rows(TOO_MANY_ROWS_TO_STORE),
    },
    message: /STATE_SNAPSHOT event of \d+ bytes/,
    refusals: ["answered" as const],
  },
  {
    // Any other event is sent again and again after such an answer.
    name: "to store, by a retryable answer,",
    bigEvent: text("x".repeat(STORAGE_LIMIT_BYTES + 1)),
    refusal: { reason: "runner_event_not_durable", retryable: true },
    message: /TEXT_MESSAGE_CONTENT event of \d+ bytes/,
    refusals: ["answered" as const, "answered" as const],
  },
  {
    // The JSON of a Buffer is 3.6 MB. The copy that is sent is a plain byte
    // array, and the JSON of that is over the server's limit.
    name: "once it is copied",
    bigEvent: {
      type: EventType.CUSTOM,
      name: "file",
      value: Buffer.alloc(900_000, 255),
    },
    message: /CUSTOM event of \d+ bytes/,
    refusals: ["connection closed" as const, "connection closed" as const],
  },
])(
  "one event that is too big $name ends the run and says why",
  async ({ bigEvent, refusal, message, refusals }) => {
    const gateway = await setup({ refusal });
    try {
      await waitFor(() => expect(gateway.stored).toHaveLength(1));
      gateway.agent.output.next({
        type: EventType.TEXT_MESSAGE_START,
        messageId: "m1",
        role: "assistant",
      });
      gateway.agent.output.next(text("before"));
      gateway.agent.output.next(bigEvent);
      // The agent has already finished when the runner gets to the big event.
      // Its own ending would make the run look complete.
      gateway.agent.output.next({
        type: EventType.TEXT_MESSAGE_END,
        messageId: "m1",
      });
      gateway.agent.output.next(finished);

      await gateway.waitForEnd(refusals);

      // It is not stored, and what came before it is.
      expect(gateway.stored.map((event) => event.type)).toEqual([
        EventType.RUN_STARTED,
        EventType.TEXT_MESSAGE_START,
        EventType.TEXT_MESSAGE_CONTENT,
        EventType.RUN_ERROR,
      ]);
      expectNoGap(gateway.stored);
      expect(gateway.stored.at(-1)).toMatchObject({
        code: "RUNNER_EVENT_TOO_LARGE",
        message: expect.stringMatching(message),
      });
      expect(gateway.agent.abortRun).toHaveBeenCalled();
      expect(gateway.outcome.errors).toHaveLength(1);
      expect(gateway.outcome.errors[0].name).toBe("RunnerEventTooLargeError");
    } finally {
      await gateway.teardown();
    }
  },
  20_000,
);

test.each([
  {
    name: "any size, on an older server",
    server: { limits: false },
    delta: "x".repeat(SERVER_LIMIT_BYTES + 1),
    messages: 3,
  },
  {
    // Its answer got lost, so the runner cannot tell that it is stored.
    name: "any size, on an older server, after a lost answer",
    server: { limits: false, lostAnswer: 2 },
    delta: "x".repeat(STORAGE_LIMIT_BYTES + 1),
    messages: 4,
  },
  {
    // A bigger event is given up when it is lost twice.
    name: "up to 8 MiB, after two lost connections",
    server: { lostMessages: [2, 3] },
    // The rest of the event has less than 1,000 bytes.
    delta: "x".repeat(STORAGE_LIMIT_BYTES - 1_000),
    messages: 5,
  },
])(
  "a big event is stored and the run goes on: $name",
  async ({ server, delta, messages }) => {
    const gateway = await setup(server);
    try {
      await waitFor(() => expect(gateway.stored).toHaveLength(1));
      gateway.agent.output.next({
        type: EventType.CUSTOM,
        name: "export",
        value: delta,
      });
      gateway.agent.output.next(finished);
      gateway.agent.output.complete();

      await gateway.waitForEnd();

      expect(gateway.outcome).toEqual({ errors: [], completions: 1 });
      expect(gateway.timeline).toEqual([
        EventType.RUN_STARTED,
        EventType.CUSTOM,
        EventType.RUN_FINISHED,
      ]);
      expectNoGap(gateway.stored);
      expect(gateway.messageBytes).toHaveLength(messages);
    } finally {
      await gateway.teardown();
    }
  },
  20_000,
);

test("a batch refused for one of its events is split, and only that event ends the run", async () => {
  const gateway = await setup({
    cannotStore: ({ value }) => value === "cannot be stored",
  });
  try {
    await waitFor(() => expect(gateway.stored).toHaveLength(1));
    const values = ["a", "b", "c", "d", "cannot be stored", "e", "f", "g"];
    for (const value of values)
      gateway.agent.output.next({
        type: EventType.CUSTOM,
        name: "step",
        value,
      });

    await waitFor(() => expect(gateway.outcome.errors).toHaveLength(1));

    expect(
      gateway.stored.map(({ type, value, code }) => value ?? code ?? type),
    ).toEqual([
      EventType.RUN_STARTED,
      "a",
      "b",
      "c",
      "d",
      "RUNNER_EVENT_REFUSED",
    ]);
    expectNoGap(gateway.stored);
    expect(gateway.agent.abortRun).toHaveBeenCalled();
  } finally {
    await gateway.teardown();
  }
}, 20_000);

test("a batch that is too big once it is stored is split, and the run goes on", async () => {
  let refused = 0;
  const gateway = await setup({
    // Numbers such as 1e300 are stored with all their digits, so a batch
    // that fits a message can still pass the limit. A lower limit does
    // the same with less data.
    storageLimit: 4_500_000,
    beforeRefusal: () => (refused += 1),
  });
  try {
    await waitFor(() => expect(gateway.stored).toHaveLength(1));
    // 3.8 MB together on the wire and 5.8 MB as this server counts them.
    const values = Array.from({ length: 4 }, (_, index) => ({
      index,
      cells: Array.from({ length: 480_000 }, () => 1),
    }));
    for (const value of values)
      gateway.agent.output.next({ type: EventType.CUSTOM, name: "t", value });
    gateway.agent.output.next(finished);
    gateway.agent.output.complete();

    await waitFor(() => expect(gateway.outcome.completions).toBe(1));

    expect(gateway.outcome.errors).toEqual([]);
    expect(gateway.timeline).toEqual([
      EventType.RUN_STARTED,
      ...values.map(() => EventType.CUSTOM),
      EventType.RUN_FINISHED,
    ]);
    expectNoGap(gateway.stored);
    expect(refused).toBeGreaterThan(0);
  } finally {
    await gateway.teardown();
  }
}, 20_000);

test.each([
  {
    // Without its state it is small, so it is sent again like any small event.
    name: "is too big for a message",
    state: "x".repeat(SERVER_LIMIT_BYTES + 1),
    lostMessages: [1, 2],
    refusals: [],
  },
  {
    name: "is too big to store",
    state: rows(TOO_MANY_ROWS_TO_STORE),
    refusals: ["answered" as const],
  },
  { name: "has no JSON", state: { rows: 1n }, refusals: [] },
])(
  "a start whose state $name is stored without it, and the run goes on",
  async ({ state, lostMessages, refusals }) => {
    const input = {
      parentRunId: "run-0",
      messages: [{ id: "u1", role: "user" as const, content: "Hi" }],
      resume: [{ interruptId: "i1", status: "resolved" as const }],
    };
    const gateway = await setup({
      lostMessages,
      input: {
        ...input,
        state,
        tools: [{ name: "search", description: "Finds", parameters: {} }],
        context: [{ description: "Page", value: "Home" }],
        forwardedProps: { locale: "en" },
      },
    });
    try {
      await waitFor(() => expect(gateway.agent.output.observed).toBe(true));
      gateway.agent.output.next(finished);
      gateway.agent.output.complete();

      await gateway.waitForEnd(refusals);

      expect(gateway.outcome).toEqual({ errors: [], completions: 1 });
      expect(gateway.timeline).toEqual([
        EventType.RUN_STARTED,
        EventType.RUN_FINISHED,
      ]);
      expectNoGap(gateway.stored);
      expect(gateway.stored[0].input).toEqual({
        threadId: "thread-1",
        runId: "run-1",
        ...input,
      });
    } finally {
      await gateway.teardown();
    }
  },
  20_000,
);

test.each([
  {
    name: "start is too big for a message",
    messages: [
      {
        id: "u1",
        role: "user" as const,
        content: "x".repeat(SERVER_LIMIT_BYTES + 1),
      },
    ],
    refusals: ["connection closed" as const, "connection closed" as const],
  },
  {
    name: "start is too big to store",
    messages: [
      {
        id: "a1",
        role: "activity" as const,
        activityType: "TABLE",
        content: { rows: rows(TOO_MANY_ROWS_TO_STORE) },
      },
    ],
    // Once with the state and the tools, and once without them.
    refusals: ["answered" as const, "answered" as const],
  },
  {
    name: "ending is too big for a message",
    result: "x".repeat(SERVER_LIMIT_BYTES + 1),
    refusals: ["connection closed" as const, "connection closed" as const],
  },
  {
    name: "ending is too big to store",
    result: rows(TOO_MANY_ROWS_TO_STORE),
    refusals: ["answered" as const],
  },
])(
  "a run whose $name still gets a start and an ending",
  async ({ messages = [], result, refusals }) => {
    const gateway = await setup({ input: { messages } });
    try {
      await waitFor(() => expect(gateway.agent.output.observed).toBe(true));
      if (result) gateway.agent.output.next({ ...finished, result });

      await gateway.waitForEnd(refusals);

      expect(gateway.timeline).toEqual([
        EventType.RUN_STARTED,
        EventType.RUN_ERROR,
      ]);
      expectNoGap(gateway.stored);
      expect(gateway.stored.at(-1)?.code).toBe("RUNNER_EVENT_TOO_LARGE");
      // An error with no start before it means that the run never started.
      expect(gateway.notified[0]).toBe(EventType.RUN_STARTED);
      expect(gateway.notified.at(-1)).toBe(EventType.RUN_ERROR);
    } finally {
      await gateway.teardown();
    }
  },
  20_000,
);

test.each([
  {
    name: "already waiting",
    stopRecordMs: undefined,
    timeline: [EventType.RUN_STARTED, EventType.RUN_ERROR],
  },
  {
    name: "not there until the stop is on record",
    stopRecordMs: 300,
    timeline: [EventType.RUN_STARTED, "stop recorded", EventType.RUN_ERROR],
  },
])(
  "a stop does not hide that an event was too big, its own ending $name",
  async ({ stopRecordMs, timeline }) => {
    let stopping: Promise<boolean | undefined> | undefined;
    const gateway = await setup({
      stopRecordMs,
      beforeRefusal: (runner) => {
        stopping = runner.stop({ threadId: "thread-1" });
        stopping.catch(() => undefined);
      },
    });
    try {
      await waitFor(() => expect(gateway.stored).toHaveLength(1));
      gateway.agent.output.next({
        type: EventType.STATE_SNAPSHOT,
        snapshot: rows(TOO_MANY_ROWS_TO_STORE),
      });

      await gateway.waitForEnd(["answered"]);

      expect(gateway.timeline).toEqual(timeline);
      expectNoGap(gateway.stored);
      expect(gateway.stored.at(-1)?.code).toBe("RUNNER_EVENT_TOO_LARGE");
      // The run ended and its ending is stored, which is what a stop waits for.
      await expect(stopping).resolves.toBe(true);
    } finally {
      await gateway.teardown();
    }
  },
  20_000,
);

test.each([
  {
    name: "the run's start",
    input: {
      resume: [{ interruptId: "i1", status: "resolved", payload: 1n }],
    } satisfies Partial<RunAgentInput>,
  },
  {
    name: "an event",
    event: { type: EventType.CUSTOM, name: "count", value: 1n },
  },
  { name: "the run's ending", event: { ...finished, result: 1n } },
])(
  "$name that has no JSON ends the run with an error and leaves no gap",
  async ({ input, event }) => {
    useProductionClient();
    const gateway = await setup({ input });
    try {
      await waitFor(() => expect(gateway.agent.output.observed).toBe(true));
      if (event) gateway.agent.output.next(event);
      gateway.agent.output.next(finished);
      gateway.agent.output.complete();

      await gateway.waitForEnd();

      expect(gateway.timeline).toEqual([
        EventType.RUN_STARTED,
        EventType.RUN_ERROR,
      ]);
      expectNoGap(gateway.stored);
      expect(gateway.stored.at(-1)?.message).toMatch(/BigInt/);
      // The request handler hears that the run started, and that it failed.
      expect(gateway.notified).toEqual([
        EventType.RUN_STARTED,
        EventType.RUN_ERROR,
      ]);
      expect(gateway.agent.abortRun).toHaveBeenCalled();
    } finally {
      await gateway.teardown();
    }
  },
  20_000,
);

test.each([
  {
    name: "in its value",
    event: { value: { rows: 10, refresh: () => undefined } },
  },
  {
    // Only the runner gives an event its id and number.
    name: "that writes the JSON of its metadata",
    event: {
      value: { rows: 10 },
      metadata: {
        toJSON: () => ({ cpki_event_id: "made-up", cpki_event_seq: 99 }),
      },
    },
  },
])(
  "an event with a function $name is stored without the function",
  async ({ event }) => {
    useProductionClient();
    const gateway = await setup();
    try {
      await waitFor(() => expect(gateway.stored).toHaveLength(1));
      gateway.agent.output.next({
        type: EventType.CUSTOM,
        name: "table",
        ...event,
      });
      gateway.agent.output.next(finished);
      gateway.agent.output.complete();

      await gateway.waitForEnd();

      expect(gateway.outcome).toEqual({ errors: [], completions: 1 });
      expect(gateway.timeline).toEqual([
        EventType.RUN_STARTED,
        EventType.CUSTOM,
        EventType.RUN_FINISHED,
      ]);
      expectNoGap(gateway.stored);
      expect(gateway.stored[1].value).toEqual({ rows: 10 });
    } finally {
      await gateway.teardown();
    }
  },
  20_000,
);
