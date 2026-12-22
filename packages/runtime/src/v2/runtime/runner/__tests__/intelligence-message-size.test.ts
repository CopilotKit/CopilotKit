import { AbstractAgent, EventType } from "@ag-ui/client";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import { Observable, Subject } from "rxjs";
import { WebSocket, WebSocketServer } from "ws";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { IntelligenceAgentRunner } from "../intelligence";

/**
 * A server refuses a WebSocket message over its size limit by closing the
 * connection, so the runner never gets an answer to it. These tests run the
 * real Phoenix client against a real WebSocket server that has such a limit.
 */
const SERVER_LIMIT_BYTES = 10_000_000;

type StoredEvent = BaseEvent & {
  delta?: string;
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

async function setup(input: Partial<RunAgentInput> = {}) {
  const server = new WebSocketServer({
    port: 0,
    maxPayload: SERVER_LIMIT_BYTES,
  });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  if (typeof address !== "object" || address === null)
    throw new Error("Missing test server address");

  const stored: StoredEvent[] = [];
  const messageBytes: number[] = [];
  let refusedMessages = 0;
  server.on("connection", (socket) => {
    // `ws` reports a message over `maxPayload` here and closes with 1009.
    socket.on("error", () => {
      refusedMessages += 1;
    });
    socket.on("message", (data) => {
      const text = data.toString();
      const [joinRef, ref, topic, event, payload] = JSON.parse(text);
      if (event === "events") {
        messageBytes.push(Buffer.byteLength(text));
        stored.push(...payload.events);
      }
      const response =
        event === "phx_join" ? { capabilities: ["runner_event_batch_v1"] } : {};
      socket.send(
        JSON.stringify([
          joinRef,
          ref,
          topic,
          "phx_reply",
          { status: "ok", response },
        ]),
      );
    });
  });

  const runner = new IntelligenceAgentRunner({
    url: `ws://127.0.0.1:${address.port}/runner`,
  });
  const agent = new ControlledAgent();
  const outcome = { errors: [] as Error[], completions: 0 };
  const subscription = runner
    .run({
      threadId: "thread-1",
      agent,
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
      error: (error) => outcome.errors.push(error),
      complete: () => outcome.completions++,
    });

  return {
    agent,
    outcome,
    stored,
    messageBytes,
    /** Waits for the run to end without a single message being refused. */
    async waitForEnd(timeout: number) {
      await vi.waitFor(
        () =>
          expect({
            refusedMessages,
            ended: outcome.errors.length + outcome.completions > 0,
          }).toEqual({ refusedMessages: 0, ended: true }),
        timeout,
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

beforeEach(() => {
  if (typeof globalThis.WebSocket === "undefined")
    vi.stubGlobal("WebSocket", WebSocket);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

test("events that are too big for one message together are sent in several, complete and in order", async () => {
  const gateway = await setup();
  try {
    await vi.waitFor(() => expect(gateway.stored).toHaveLength(1));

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
    gateway.agent.output.next({
      type: EventType.RUN_FINISHED,
      threadId: "thread-1",
      runId: "run-1",
    });
    gateway.agent.output.complete();

    await gateway.waitForEnd(8_000);

    expect(gateway.outcome).toEqual({ errors: [], completions: 1 });
    expect(
      gateway.stored
        .filter((event) => event.type === EventType.TEXT_MESSAGE_CONTENT)
        .map((event) => event.delta),
    ).toEqual(deltas);
    // Every event once, numbered without a gap, the ending last.
    expect(
      gateway.stored.map((event) => event.metadata.cpki_event_seq),
    ).toEqual(gateway.stored.map((_, index) => index + 1));
    expect(gateway.stored.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    expect(Math.max(...gateway.messageBytes)).toBeGreaterThan(7_000_000);
    expect(Math.max(...gateway.messageBytes)).toBeLessThanOrEqual(8_000_000);
  } finally {
    await gateway.teardown();
  }
}, 20_000);

test("one event that is too big for a message ends the run at once and says why", async () => {
  const gateway = await setup();
  try {
    await vi.waitFor(() => expect(gateway.stored).toHaveLength(1));
    gateway.agent.output.next({
      type: EventType.TEXT_MESSAGE_START,
      messageId: "m1",
      role: "assistant",
    });
    gateway.agent.output.next(text("before"));
    gateway.agent.output.next(text("x".repeat(SERVER_LIMIT_BYTES + 1)));
    // The agent has already finished when the runner gets to the big event.
    // Its own ending would make the run look complete.
    gateway.agent.output.next({
      type: EventType.TEXT_MESSAGE_END,
      messageId: "m1",
    });
    gateway.agent.output.next({
      type: EventType.RUN_FINISHED,
      threadId: "thread-1",
      runId: "run-1",
    });

    await gateway.waitForEnd(5_000);

    // It was never sent, and what came before it is kept.
    expect(gateway.stored.map((event) => event.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.RUN_ERROR,
    ]);
    expect(gateway.stored.at(-1)).toMatchObject({
      code: "RUNNER_EVENT_TOO_LARGE",
      message: expect.stringMatching(/TEXT_MESSAGE_CONTENT event of \d+ bytes/),
    });
    expect(gateway.agent.abortRun).toHaveBeenCalled();
    expect(gateway.outcome.errors).toHaveLength(1);
    expect(gateway.outcome.errors[0].name).toBe("RunnerEventTooLargeError");
  } finally {
    await gateway.teardown();
  }
}, 20_000);

test.each([
  {
    name: "start",
    input: {
      messages: [
        {
          id: "u1",
          role: "user" as const,
          content: "x".repeat(SERVER_LIMIT_BYTES + 1),
        },
      ],
    },
    emit: () => undefined,
    stored: [EventType.RUN_ERROR],
  },
  {
    name: "ending",
    input: {},
    emit: (agent: ControlledAgent) =>
      agent.output.next({
        type: EventType.RUN_FINISHED,
        threadId: "thread-1",
        runId: "run-1",
        result: "x".repeat(SERVER_LIMIT_BYTES + 1),
      }),
    stored: [EventType.RUN_STARTED, EventType.RUN_ERROR],
  },
])(
  "a run whose $name is too big for a message still gets an ending",
  async ({ input, emit, stored }) => {
    const gateway = await setup(input);
    try {
      await vi.waitFor(() => expect(gateway.agent.output.observed).toBe(true));
      emit(gateway.agent);

      await gateway.waitForEnd(5_000);

      expect(gateway.stored.map((event) => event.type)).toEqual(stored);
      expect(gateway.stored.at(-1)?.code).toBe("RUNNER_EVENT_TOO_LARGE");
    } finally {
      await gateway.teardown();
    }
  },
  20_000,
);
