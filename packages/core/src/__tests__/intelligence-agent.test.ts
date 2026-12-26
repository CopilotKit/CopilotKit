import type { ConnectionReplayLifecycle } from "../utils/connect-replay";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { BaseEvent, RunAgentInput, RunAgentResult } from "@ag-ui/client";
import { EventType } from "@ag-ui/client";
import type { Observable } from "rxjs";
import {
  COPILOTKIT_VERSION,
  RUNTIME_MODE_INTELLIGENCE,
} from "@copilotkit/shared";
import type { MockChannel } from "./test-utils";
import { MockSocket } from "./test-utils";
import { CopilotKitCore } from "../core";

vi.mock("phoenix", () => ({
  Socket: MockSocket,
}));

// Must come after vi.mock so phoenix is mocked when the module is loaded.
const { IntelligenceAgent, IntelligenceReplayFailedError } =
  await import("../intelligence-agent");
const { ProxiedCopilotRuntimeAgent } = await import("../agent");
type IntelligenceAgentInstance = InstanceType<typeof IntelligenceAgent>;

let mockFetch: ReturnType<typeof vi.fn>;

function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Error",
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  } as Response);
}

function emptyResponse(status = 204) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    statusText: "No Content",
    json: () => Promise.resolve(null),
    text: () => Promise.resolve(""),
  } as Response);
}

function runtimeCredentials(
  overrides: Partial<{
    threadId: string;
    runId: string | null;
    joinToken: string;
    clientUrl: string;
    topic: string;
  }> = {},
) {
  const threadId = overrides.threadId ?? "thread-1";

  return {
    threadId,
    runId: "runId" in overrides ? overrides.runId : "run-1",
    joinToken: overrides.joinToken ?? "jt-123",
    realtime: {
      clientUrl: overrides.clientUrl ?? "ws://localhost:4000/client",
      topic: overrides.topic ?? `thread:${threadId}`,
    },
  };
}

async function flushAsyncWork() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  if (vi.isFakeTimers()) {
    await vi.runOnlyPendingTimersAsync();
  } else {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  await Promise.resolve();
}

async function waitForConnection(
  agent: IntelligenceAgentInstance,
  attempts = 5,
) {
  for (let index = 0; index < attempts; index += 1) {
    await flushAsyncWork();
    if (getSocket(agent) && getChannel(agent)) {
      return;
    }
  }
}

beforeEach(() => {
  mockFetch = vi.fn().mockResolvedValue(jsonResponse(runtimeCredentials()));
  vi.stubGlobal("fetch", mockFetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function createAgent() {
  return new IntelligenceAgent({
    url: "ws://localhost:4000/client",
    runtimeUrl: "http://localhost:4000",
    agentId: "my-agent",
    socketParams: { token: "test-token" },
    headers: { Authorization: "Bearer abc" },
  });
}

const defaultInput: RunAgentInput = {
  threadId: "thread-1",
  runId: "run-1",
  messages: [],
  tools: [],
  context: [],
  state: {},
  forwardedProps: {},
};

interface IntelligenceAgentTestAccess {
  activeChannel: MockChannel | null;
  canonicalRunId: string | null;
  config: unknown;
  connect(
    input: RunAgentInput,
    lifecycle?: ConnectionReplayLifecycle,
  ): Observable<BaseEvent>;
  messages: RunAgentInput["messages"];
  socket: MockSocket | null;
  threadId: string | undefined;
}

function getAgentTestAccess(
  agent: IntelligenceAgentInstance,
): IntelligenceAgentTestAccess {
  return agent as unknown as IntelligenceAgentTestAccess;
}

/** Collect events from the observable until it completes or errors. */
function collectEvents(agent: IntelligenceAgentInstance, input = defaultInput) {
  const events: BaseEvent[] = [];
  let completed = false;
  let error: Error | null = null;

  return new Promise<{
    events: BaseEvent[];
    completed: boolean;
    error: Error | null;
    channel: MockChannel | null;
    socket: MockSocket | null;
  }>((resolve) => {
    agent.run(input).subscribe({
      next: (event) => events.push(event),
      complete: () => {
        completed = true;
        resolve({
          events,
          completed,
          error,
          channel: getChannel(agent),
          socket: getSocket(agent),
        });
      },
      error: (err) => {
        error = err;
        resolve({
          events,
          completed,
          error,
          channel: getChannel(agent),
          socket: getSocket(agent),
        });
      },
    });
  });
}

function getSocket(agent: IntelligenceAgentInstance): MockSocket | null {
  return getAgentTestAccess(agent).socket;
}

function getChannel(agent: IntelligenceAgentInstance): MockChannel | null {
  return getAgentTestAccess(agent).activeChannel;
}

function connectWithTestAccess(
  agent: IntelligenceAgentInstance,
  input = defaultInput,
  lifecycle?: ConnectionReplayLifecycle,
) {
  return getAgentTestAccess(agent).connect(input, lifecycle);
}

function setThreadIdForTest(
  agent: IntelligenceAgentInstance,
  threadId: string,
): void {
  getAgentTestAccess(agent).threadId = threadId;
}

function getCanonicalRunIdForTest(
  agent: IntelligenceAgentInstance,
): string | null {
  return getAgentTestAccess(agent).canonicalRunId;
}

function getConfigForTest(agent: IntelligenceAgentInstance): unknown {
  return getAgentTestAccess(agent).config;
}

function replaceMessagesForTest(
  agent: IntelligenceAgentInstance,
  messages: RunAgentInput["messages"],
): void {
  getAgentTestAccess(agent).messages = messages;
}

describe("IntelligenceAgent", () => {
  describe("run kickoff", () => {
    it("returns a proxied MCP resource without opening a realtime run", async () => {
      mockFetch.mockResolvedValueOnce(
        await jsonResponse({
          kind: "mcp-resource-read",
          threadId: "thread-1",
          runId: "read-1",
          result: { contents: [{ uri: "ui://app", text: "html" }] },
        }),
      );
      const agent = createAgent();
      const events: BaseEvent[] = [];
      await new Promise<void>((resolve, reject) => {
        agent
          .run({
            ...defaultInput,
            runId: "read-1",
            forwardedProps: {
              __copilotkitMcpResourceReadOnly: true,
              __proxiedMCPRequest: {
                method: "resources/read",
                params: { uri: "ui://app" },
              },
            },
          })
          .subscribe({
            next: (event) => events.push(event),
            error: reject,
            complete: resolve,
          });
      });
      expect(events.map((event) => event.type)).toEqual([
        EventType.RUN_STARTED,
        EventType.RUN_FINISHED,
      ]);
      expect(events[1]).toMatchObject({
        result: { contents: [{ uri: "ui://app", text: "html" }] },
      });
      expect(getSocket(agent)).toBeNull();
      expect(getChannel(agent)).toBeNull();
    });

    it("keeps an in-flight realtime approval connected during a resource read", async () => {
      mockFetch.mockResolvedValueOnce(
        await jsonResponse(runtimeCredentials({ runId: "approval" })),
      );
      mockFetch.mockResolvedValueOnce(
        await jsonResponse({
          kind: "mcp-resource-read",
          threadId: "thread-1",
          runId: "read",
          result: { contents: [{ uri: "ui://app", text: "html" }] },
        }),
      );
      const agent = createAgent();
      const approval = agent
        .run({ ...defaultInput, runId: "approval" })
        .subscribe({ error: () => {} });
      await waitForConnection(agent);
      const socket = getSocket(agent);
      const channel = getChannel(agent);
      const events: BaseEvent[] = [];
      await new Promise<void>((resolve, reject) => {
        agent
          .run({
            ...defaultInput,
            runId: "read",
            forwardedProps: {
              __copilotkitMcpResourceReadOnly: true,
              __proxiedMCPRequest: { method: "resources/read" },
            },
          })
          .subscribe({
            next: (event) => events.push(event),
            error: reject,
            complete: resolve,
          });
      });
      expect(events.at(-1)).toMatchObject({
        type: EventType.RUN_FINISHED,
        runId: "read",
      });
      expect(getSocket(agent)).toBe(socket);
      expect(getChannel(agent)).toBe(channel);
      approval.unsubscribe();
    });

    it("fetches joinToken before connecting the socket", async () => {
      let resolveFetch: ((value: Response) => void) | null = null;
      mockFetch.mockReturnValueOnce(
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
      );

      const agent = createAgent();
      agent.run(defaultInput).subscribe({ next: () => {}, error: () => {} });

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(getSocket(agent)).toBeNull();
      expect(getChannel(agent)).toBeNull();

      resolveFetch!(
        await jsonResponse(runtimeCredentials({ joinToken: "jt-delayed" })),
      );
      await flushAsyncWork();

      const socket = getSocket(agent)!;
      expect(socket.connected).toBe(true);
      expect(socket.url).toBe("ws://localhost:4000/client");
      expect(socket.opts.params).toEqual({
        token: "test-token",
        copilotkit_version: COPILOTKIT_VERSION,
        join_token: "jt-delayed",
      });

      const channel = getChannel(agent)!;
      expect(channel.topic).toBe("thread:thread-1");
      expect(channel.params).toEqual({
        stream_mode: "run",
        run_id: "run-1",
      });
    });

    it("fires a REST POST to /agent/{agentId}/run on subscribe", async () => {
      const agent = createAgent();
      agent.run(defaultInput).subscribe({ next: () => {}, error: () => {} });
      await flushAsyncWork();

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [url, options] = mockFetch.mock.calls[0]!;
      expect(url).toContain("/agent/my-agent/run");
      expect(options.method).toBe("POST");
      expect(options.headers).toMatchObject({
        "Content-Type": "application/json",
        Authorization: "Bearer abc",
      });
      expect(JSON.parse(options.body)).toEqual({
        threadId: "thread-1",
        runId: "run-1",
        messages: [],
        tools: [],
        context: [],
        state: {},
        forwardedProps: {},
      });
    });

    it("carries the AG-UI resume array in the run body", async () => {
      const resume = [
        {
          interruptId: "int-1",
          status: "resolved" as const,
          payload: { ok: true },
        },
      ];
      const agent = createAgent();
      agent
        .run({ ...defaultInput, resume })
        .subscribe({ next: () => {}, error: () => {} });
      await flushAsyncWork();

      const [, options] = mockFetch.mock.calls[0]!;
      expect(JSON.parse(options.body).resume).toEqual(resume);
    });

    it("posts every RunAgentInput field, so no protocol field is dropped", async () => {
      const input: RunAgentInput = {
        ...defaultInput,
        forwardedProps: { command: { resume: "yes" } },
        resume: [{ interruptId: "int-1", status: "cancelled" }],
        state: { step: 2 },
      };
      const agent = createAgent();
      agent.run(input).subscribe({ next: () => {}, error: () => {} });
      await flushAsyncWork();

      const body = JSON.parse(mockFetch.mock.calls[0]![1].body);
      for (const key of Object.keys(input) as (keyof RunAgentInput)[]) {
        expect(body[key]).toEqual(input[key]);
      }
    });

    it("does not push any events to the channel during join", async () => {
      const agent = createAgent();
      agent.run(defaultInput).subscribe({ next: () => {}, error: () => {} });
      await flushAsyncWork();

      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");

      expect(channel.pushLog).toHaveLength(0);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("joins with a null replay cursor when the thread has no prior events", async () => {
      const agent = createAgent();
      agent.run(defaultInput).subscribe({ next: () => {}, error: () => {} });
      await flushAsyncWork();

      const channel = getChannel(agent)!;

      expect(channel.params).toEqual({
        stream_mode: "run",
        run_id: "run-1",
      });
    });
  });

  describe("REST run failure", () => {
    it("errors the observable on fetch failure without creating a socket", async () => {
      mockFetch.mockRejectedValueOnce(new Error("Network error"));

      const agent = createAgent();
      const result = await collectEvents(agent);

      expect(result.completed).toBe(false);
      expect(result.error).toBeInstanceOf(Error);
      expect(result.error!.message).toContain("REST run request failed");
      expect(result.socket).toBeNull();
      expect(result.channel).toBeNull();
    });

    it("throws AgentThreadLockedError on 409 response", async () => {
      const { AgentThreadLockedError } = await import("../intelligence-agent");
      mockFetch.mockResolvedValueOnce(
        Promise.resolve({
          ok: false,
          status: 409,
          statusText: "Conflict",
          json: () => Promise.resolve({ error: "Thread lock denied" }),
          text: () => Promise.resolve('{"error":"Thread lock denied"}'),
        } as Response),
      );

      const agent = createAgent();
      const result = await collectEvents(agent);

      expect(result.completed).toBe(false);
      expect(result.error).toBeInstanceOf(AgentThreadLockedError);
      expect(result.error!.message).toContain("thread-1");
      expect(result.error!.message).toContain("locked");
      expect(result.socket).toBeNull();
      expect(result.channel).toBeNull();
    });
  });

  describe("event relay", () => {
    it("forwards AG-UI events from the server to the subscriber", async () => {
      const agent = createAgent();
      const events: BaseEvent[] = [];
      agent
        .run(defaultInput)
        .subscribe({ next: (e) => events.push(e), error: () => {} });
      await flushAsyncWork();

      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");

      const textEvent = {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "msg-1",
        delta: "hello",
      } as BaseEvent;
      channel.serverPush("ag_ui_event", textEvent);

      const toolEvent = {
        type: EventType.TOOL_CALL_START,
        toolCallId: "tc-1",
        toolCallName: "search",
        parentMessageId: "msg-1",
      } as BaseEvent;
      channel.serverPush("ag_ui_event", toolEvent);

      expect(events).toContainEqual(textEvent);
      expect(events).toContainEqual(toolEvent);
    });
  });

  describe("terminal events", () => {
    it("completes the observable on RUN_FINISHED", async () => {
      const agent = createAgent();
      const promise = collectEvents(agent);
      await waitForConnection(agent);

      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");

      const finishedEvent = {
        type: EventType.RUN_FINISHED,
        threadId: "thread-1",
        runId: "run-1",
      } as BaseEvent;
      channel.serverPush("ag_ui_event", finishedEvent);

      const result = await promise;
      expect(result.completed).toBe(true);
      expect(result.error).toBeNull();
      expect(result.events).toContainEqual(finishedEvent);
    });

    it("removes the runner's routing fields from run stream events", async () => {
      const agent = createAgent();
      const promise = collectEvents(agent);
      await waitForConnection(agent);

      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");

      const routing = {
        threadId: "thread-1",
        runId: "run-1",
        thread_id: "thread-1",
        run_id: "run-1",
      };
      channel.serverPush("ag_ui_event", {
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: "msg-1",
        delta: "hello",
        ...routing,
      } as BaseEvent);
      channel.serverPush("ag_ui_event", {
        type: EventType.RUN_FINISHED,
        ...routing,
      } as BaseEvent);

      const result = await promise;
      expect(result.events).toEqual([
        {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: "msg-1",
          delta: "hello",
        },
        { type: EventType.RUN_FINISHED, threadId: "thread-1", runId: "run-1" },
      ]);
    });

    it("errors the observable on RUN_ERROR", async () => {
      const agent = createAgent();
      const promise = collectEvents(agent);
      await waitForConnection(agent);

      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");

      const errorEvent = {
        type: EventType.RUN_ERROR,
        message: "something went wrong",
      } as BaseEvent;
      channel.serverPush("ag_ui_event", errorEvent);

      const result = await promise;
      expect(result.completed).toBe(false);
      expect(result.error).toBeInstanceOf(Error);
      expect(result.error!.message).toBe("something went wrong");
      expect(result.events).toContainEqual(errorEvent);
    });

    it("fails a live run with a typed error when its replay fails, without stopping it", async () => {
      const agent = createAgent();
      const promise = collectEvents(agent);
      await waitForConnection(agent);

      const socket = getSocket(agent)!;
      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");
      channel.serverPush("ag_ui_event", {
        type: EventType.RUN_STARTED,
        threadId: "thread-1",
        runId: "run-1",
      } as BaseEvent);
      channel.serverPush("replay_failed", { reason: "timeout" });
      // The gateway still sends replay_complete for clients that ignore the
      // failure; the run must not resume from it.
      channel.serverPush("replay_complete", { latestEventId: null });

      const result = await promise;
      expect(result.completed).toBe(false);
      expect(result.error).toBeInstanceOf(IntelligenceReplayFailedError);
      expect(result.error).toMatchObject({
        code: "INTELLIGENCE_REPLAY_FAILED",
        threadId: "thread-1",
      });
      expect(channel.pushLog.some((push) => push.event === "stop_run")).toBe(
        false,
      );
      expect(channel.left).toBe(true);
      expect(socket.disconnected).toBe(true);
    });

    it("restores the join's cursor when a live run's replay fails", async () => {
      const agent = createAgent();
      const promise = collectEvents(agent);
      await waitForConnection(agent);

      const runChannel = getChannel(agent)!;
      runChannel.triggerJoin("ok");
      runChannel.serverPush("ag_ui_event", {
        type: EventType.RUN_STARTED,
        threadId: "thread-1",
        runId: "run-1",
        metadata: { cpki_event_id: "event-1", cpki_event_seq: 1 },
      } as BaseEvent);
      runChannel.serverPush("replay_failed", { reason: "run_replay_gap" });
      await promise;

      // The failed replay never delivered the run whole, so the next connect
      // must ask for that history again rather than resume after event-1.
      mockFetch.mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));
      connectWithTestAccess(agent, defaultInput).subscribe({
        next: () => {},
        error: () => {},
      });
      await waitForConnection(agent);

      expect(getChannel(agent)!.params).toEqual({
        stream_mode: "connect",
        last_seen_event_id: null,
      });
    });

    it("lets the next connect move the cursor through the run again after a replay fails", async () => {
      const agent = createAgent();
      const connectOnce = async () => {
        mockFetch.mockResolvedValueOnce(
          await jsonResponse(runtimeCredentials()),
        );
        connectWithTestAccess(agent, defaultInput).subscribe({
          next: () => {},
          error: () => {},
        });
        await waitForConnection(agent);
        const channel = getChannel(agent)!;
        channel.triggerJoin("ok");
        return channel;
      };

      // An earlier connect leaves the cursor at a previous run's event.
      const first = await connectOnce();
      first.serverPush("ag_ui_event", {
        type: EventType.RUN_FINISHED,
        threadId: "thread-1",
        runId: "run-0",
        metadata: { cpki_event_id: "event-0", cpki_event_seq: 9 },
      } as BaseEvent);
      // A connect holds its history until the replay ends; the cursor moves
      // when the history is passed on.
      first.serverPush("replay_complete", {});

      // The run's replay gets as far as seq 2, then fails.
      const promise = collectEvents(agent);
      await waitForConnection(agent);
      const runChannel = getChannel(agent)!;
      runChannel.triggerJoin("ok");
      for (const seq of [1, 2]) {
        runChannel.serverPush("ag_ui_event", {
          type: seq === 1 ? EventType.RUN_STARTED : EventType.STEP_STARTED,
          threadId: "thread-1",
          runId: "run-1",
          stepName: "step",
          metadata: { cpki_event_id: `event-${seq}`, cpki_event_seq: seq },
        } as BaseEvent);
      }
      runChannel.serverPush("replay_failed", { reason: "run_replay_gap" });
      await promise;

      // The next connect resumes from event-0 and replays the run from seq 1;
      // the cursor follows it rather than staying at event-0.
      const third = await connectOnce();
      expect(third.params).toEqual({
        stream_mode: "connect",
        last_seen_event_id: "event-0",
      });
      third.serverPush("ag_ui_event", {
        type: EventType.RUN_STARTED,
        threadId: "thread-1",
        runId: "run-1",
        metadata: { cpki_event_id: "event-1", cpki_event_seq: 1 },
      } as BaseEvent);
      third.serverPush("replay_complete", {});

      const fourth = await connectOnce();
      expect(fourth.params.last_seen_event_id).toBe("event-1");
    });

    it("does not pass on again what a failed run replay already passed on", async () => {
      const agent = createAgent();
      const runEvent = (
        seq: number,
        fields: { type: EventType } & Record<string, unknown>,
      ): BaseEvent => ({
        threadId: "thread-1",
        runId: "run-1",
        metadata: { cpki_event_id: `event-${seq}`, cpki_event_seq: seq },
        ...fields,
      });
      const shown = [
        runEvent(1, { type: EventType.RUN_STARTED }),
        runEvent(2, {
          type: EventType.TEXT_MESSAGE_START,
          messageId: "message-1",
          role: "assistant",
        }),
        runEvent(3, {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: "message-1",
          delta: "Hello",
        }),
      ];

      // The run shows its first events, then its replay fails.
      const promise = collectEvents(agent);
      await waitForConnection(agent);
      const runChannel = getChannel(agent)!;
      runChannel.triggerJoin("ok");
      for (const event of shown) runChannel.serverPush("ag_ui_event", event);
      runChannel.serverPush("replay_failed", { reason: "run_replay_gap" });
      const run = await promise;
      expect(run.events.map((event) => event.type)).toEqual([
        EventType.RUN_STARTED,
        EventType.TEXT_MESSAGE_START,
        EventType.TEXT_MESSAGE_CONTENT,
      ]);

      // The next connect loads the run again from the start. The app still
      // holds what the run showed, so only the rest may reach it.
      mockFetch.mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));
      const connected: BaseEvent[] = [];
      connectWithTestAccess(agent, defaultInput).subscribe({
        next: (event) => connected.push(event),
        error: () => {},
      });
      await waitForConnection(agent);
      const connectChannel = getChannel(agent)!;
      connectChannel.triggerJoin("ok");
      for (const event of shown) {
        connectChannel.serverPush("ag_ui_event", event);
      }
      connectChannel.serverPush(
        "ag_ui_event",
        runEvent(4, {
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: "message-1",
          delta: " there",
        }),
      );
      connectChannel.serverPush("replay_complete", {});

      expect(
        connected.map(
          (event) =>
            (event as { metadata?: { cpki_event_id?: string } }).metadata
              ?.cpki_event_id,
        ),
      ).toEqual(["event-4"]);

      // The cursor still follows the whole replay.
      mockFetch.mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));
      connectWithTestAccess(agent, defaultInput).subscribe({
        next: () => {},
        error: () => {},
      });
      await waitForConnection(agent);
      expect(getChannel(agent)!.params.last_seen_event_id).toBe("event-4");
    });

    describe("when the next connect brings a snapshot from a run the app has not seen", () => {
      const runEvent = (
        runId: string,
        seq: number,
        fields: { type: EventType } & Record<string, unknown>,
      ): BaseEvent => ({
        threadId: "thread-1",
        runId,
        metadata: { cpki_event_id: `${runId}-${seq}`, cpki_event_seq: seq },
        ...fields,
      });

      // The app connects, another tab then runs `other-run` on the thread, and
      // the app's own run shows `shownOwnRun` before its replay fails. The
      // next connect replays the thread from the app's cursor: `other-run`
      // first, then the whole of the app's own run, `ownRun`.
      const recover = async (
        otherRun: BaseEvent[],
        ownRun: BaseEvent[],
        {
          idleFirst = false,
          shownOwnRun = ownRun,
        }: { idleFirst?: boolean; shownOwnRun?: BaseEvent[] } = {},
      ) => {
        const agent = createAgent();
        setThreadIdForTest(agent, "thread-1");
        const connected = agent.connectAgent({ runId: "run-0" });
        await waitForConnection(agent);
        const firstChannel = getChannel(agent)!;
        firstChannel.triggerJoin("ok");
        firstChannel.serverPush(
          "ag_ui_event",
          runEvent("run-0", 1, { type: EventType.RUN_FINISHED }),
        );
        firstChannel.serverPush("replay_complete", {});
        firstChannel.serverPush("stream_idle", {});
        await connected;

        const run = agent.runAgent({ runId: "run-1" }).catch(() => {});
        await waitForConnection(agent);
        const runChannel = getChannel(agent)!;
        runChannel.triggerJoin("ok");
        for (const event of shownOwnRun) {
          runChannel.serverPush("ag_ui_event", event);
          await flushAsyncWork();
        }
        runChannel.serverPush("replay_failed", { reason: "run_replay_gap" });
        await run;

        const reconnected = agent.connectAgent({ runId: "run-2" });
        await waitForConnection(agent);
        const channel = getChannel(agent)!;
        channel.triggerJoin("ok");
        if (idleFirst) channel.serverPush("stream_idle", {});
        for (const event of [...otherRun, ...ownRun]) {
          channel.serverPush("ag_ui_event", event);
        }
        channel.serverPush("replay_complete", {});
        if (!idleFirst) channel.serverPush("stream_idle", {});
        await reconnected;
        return agent;
      };

      it.each([
        ["after", false],
        ["before", true],
      ])(
        "keeps the app's own reply after the other run's messages snapshot (stream_idle %s the history)",
        async (_order, idleFirst) => {
          const agent = await recover(
            [
              runEvent("other-run", 1, { type: EventType.RUN_STARTED }),
              runEvent("other-run", 2, {
                type: EventType.MESSAGES_SNAPSHOT,
                messages: [
                  { id: "other-reply", role: "assistant", content: "Hi there" },
                ],
              }),
              runEvent("other-run", 3, { type: EventType.RUN_FINISHED }),
            ],
            [
              runEvent("run-1", 1, { type: EventType.RUN_STARTED }),
              runEvent("run-1", 2, {
                type: EventType.TEXT_MESSAGE_START,
                messageId: "reply",
                role: "assistant",
              }),
              runEvent("run-1", 3, {
                type: EventType.TEXT_MESSAGE_CONTENT,
                messageId: "reply",
                delta: "Hello",
              }),
            ],
            { idleFirst },
          );

          expect(
            agent.messages.map((message) => [message.id, message.content]),
          ).toEqual([
            ["other-reply", "Hi there"],
            ["reply", "Hello"],
          ]);
        },
      );

      it.each<[string, BaseEvent]>([
        [
          "state snapshot",
          runEvent("other-run", 2, {
            type: EventType.STATE_SNAPSHOT,
            snapshot: { step: "other" },
          }),
        ],
        [
          "state delta",
          runEvent("other-run", 2, {
            type: EventType.STATE_DELTA,
            delta: [{ op: "replace", path: "/step", value: "other" }],
          }),
        ],
        [
          "state snapshot without an event id",
          {
            type: EventType.STATE_SNAPSHOT,
            threadId: "thread-1",
            runId: "other-run",
            snapshot: { step: "other" },
          } as BaseEvent,
        ],
      ])(
        "ends with the state of the app's own run after the other run's %s, without repeating its text",
        async (_write, otherWrite) => {
          const agent = await recover(
            [
              runEvent("other-run", 1, { type: EventType.RUN_STARTED }),
              otherWrite,
              runEvent("other-run", 3, { type: EventType.RUN_FINISHED }),
            ],
            [
              runEvent("run-1", 1, { type: EventType.RUN_STARTED }),
              runEvent("run-1", 2, {
                type: EventType.STATE_SNAPSHOT,
                snapshot: { step: "own" },
              }),
              runEvent("run-1", 3, {
                type: EventType.TEXT_MESSAGE_START,
                messageId: "reply",
                role: "assistant",
              }),
              runEvent("run-1", 4, {
                type: EventType.TEXT_MESSAGE_CONTENT,
                messageId: "reply",
                delta: "Hello",
              }),
            ],
          );

          expect(agent.state).toEqual({ step: "own" });
          expect(
            agent.messages.map((message) => [message.id, message.content]),
          ).toEqual([["reply", "Hello"]]);
        },
      );

      it("does not apply the failed run's state deltas twice after a state write it missed", async () => {
        // The failed run's replay had a gap: it never showed `run-1` seq 3.
        // Its later delta is already in the app's state and must not repeat.
        const started = runEvent("run-1", 1, { type: EventType.RUN_STARTED });
        const snapshot = runEvent("run-1", 2, {
          type: EventType.STATE_SNAPSHOT,
          snapshot: { items: [] },
        });
        const missed = runEvent("run-1", 3, {
          type: EventType.STATE_DELTA,
          delta: [{ op: "add", path: "/missed", value: true }],
        });
        const shownDelta = runEvent("run-1", 4, {
          type: EventType.STATE_DELTA,
          delta: [{ op: "add", path: "/items/-", value: "b" }],
        });
        const agent = await recover(
          [],
          [started, snapshot, missed, shownDelta],
          {
            shownOwnRun: [started, snapshot, shownDelta],
          },
        );

        expect(agent.state).toEqual({ items: ["b"], missed: true });
      });
    });

    it("names the client's run in the replay error when the credentials omit it", async () => {
      mockFetch.mockResolvedValueOnce(
        await jsonResponse(runtimeCredentials({ runId: null })),
      );
      const agent = createAgent();
      const promise = collectEvents(agent);
      await waitForConnection(agent);

      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");
      channel.serverPush("replay_failed", { reason: "run_replay_gap" });

      const result = await promise;
      expect(result.error).toMatchObject({
        code: "INTELLIGENCE_REPLAY_FAILED",
        threadId: "thread-1",
        runId: "run-1",
      });
    });

    it("cleans up socket and channel on RUN_FINISHED", async () => {
      const agent = createAgent();
      const promise = collectEvents(agent);
      await flushAsyncWork();

      const socket = getSocket(agent)!;
      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");
      channel.serverPush("ag_ui_event", {
        type: EventType.RUN_FINISHED,
        threadId: "thread-1",
        runId: "run-1",
      } as BaseEvent);

      await promise;
      expect(channel.left).toBe(true);
      expect(socket.disconnected).toBe(true);
    });
  });

  describe("mid-run disconnect", () => {
    it("does not error the observable on a single channel crash (Phoenix retries)", async () => {
      const agent = createAgent();
      let error: Error | null = null;
      agent.run(defaultInput).subscribe({
        next: () => {},
        error: (err) => {
          error = err;
        },
      });
      await flushAsyncWork();

      await waitForConnection(agent);
      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");
      channel.triggerError("server crash");

      expect(error).toBeNull();
    });

    it("does not error the observable on a single socket error (Phoenix retries)", async () => {
      const agent = createAgent();
      let error: Error | null = null;
      agent.run(defaultInput).subscribe({
        next: () => {},
        error: (err) => {
          error = err;
        },
      });
      await waitForConnection(agent);

      getChannel(agent)!.triggerJoin("ok");
      getSocket(agent)!.triggerError(new Error("network failure"));

      expect(error).toBeNull();
    });

    it("reacquires connect credentials after MAX_CONSECUTIVE_ERRORS socket errors", async () => {
      mockFetch
        .mockResolvedValueOnce(
          await jsonResponse(runtimeCredentials({ joinToken: "jt-1" })),
        )
        .mockResolvedValueOnce(
          await jsonResponse(runtimeCredentials({ joinToken: "jt-2" })),
        );
      const agent = createAgent();
      agent.run(defaultInput).subscribe({ next: () => {}, error: () => {} });
      await waitForConnection(agent);

      getChannel(agent)!.triggerJoin("ok");
      getChannel(agent)!.serverPush("ag_ui_event", {
        type: EventType.TEXT_MESSAGE_CONTENT,
        metadata: {
          cpki_event_id: "event-2",
          cpki_event_seq: 2,
        },
      } as BaseEvent);

      for (let i = 0; i < 5; i++) {
        getSocket(agent)!.triggerError(new Error("network failure"));
      }

      await waitForConnection(agent);

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(getSocket(agent)!.opts.params).toMatchObject({
        join_token: "jt-2",
      });
      expect(JSON.parse(mockFetch.mock.calls[1]![1].body)).toMatchObject({
        lastSeenEventId: "event-2",
      });
      expect(getChannel(agent)!.params).toEqual({
        stream_mode: "connect",
        last_seen_event_id: "event-2",
      });
    });

    // The gateway consumes a join token on first use, so a phoenix.js
    // reconnect must carry a token minted for it, in connect mode: the
    // channel rejoins in connect mode from the cursor.
    it("reconnects the socket with a fresh connect-mode join token", async () => {
      mockFetch
        .mockResolvedValueOnce(
          await jsonResponse(runtimeCredentials({ joinToken: "jt-1" })),
        )
        .mockResolvedValueOnce(
          await jsonResponse(runtimeCredentials({ joinToken: "jt-2" })),
        );
      const agent = createAgent();
      agent.run(defaultInput).subscribe({ next: () => {}, error: () => {} });
      await waitForConnection(agent);
      getChannel(agent)!.triggerJoin("ok");
      const socket = getSocket(agent)!;

      // phoenix.js reconnects by calling connect() again.
      socket.connect();
      await flushAsyncWork();

      expect(mockFetch).toHaveBeenCalledTimes(2);
      const [url] = mockFetch.mock.calls[1]!;
      expect(url).toContain("/agent/my-agent/connect");
      expect(getSocket(agent)).toBe(socket);
      expect(socket.opts.params).toMatchObject({ join_token: "jt-2" });
    });

    // A run that ended while the socket was down has nothing to restore (the
    // connect route answers 204). The run must end now, not after minutes of
    // refresh retries.
    it("ends the run at once when the reconnect finds nothing to restore (204)", async () => {
      mockFetch
        .mockResolvedValueOnce(
          await jsonResponse(runtimeCredentials({ joinToken: "jt-1" })),
        )
        .mockResolvedValue(new Response(null, { status: 204 }));
      const agent = createAgent();
      let outcome: "completed" | "errored" | undefined;
      agent.run(defaultInput).subscribe({
        next: () => {},
        error: () => (outcome = "errored"),
        complete: () => (outcome = "completed"),
      });
      await waitForConnection(agent);
      getChannel(agent)!.triggerJoin("ok");

      getSocket(agent)!.connect();
      await vi.waitFor(() => expect(outcome).toBe("completed"), {
        timeout: 2_000,
      });

      // The refresh, then the rejoin's connect: no retry loop.
      expect(mockFetch.mock.calls.length).toBeLessThanOrEqual(3);
    });

    // A hung connect request must not hold the reconnect forever.
    it("aborts a hung join-token refresh after 15s and tries again", async () => {
      vi.useFakeTimers();
      try {
        const signals: AbortSignal[] = [];
        mockFetch
          .mockResolvedValueOnce(
            await jsonResponse(runtimeCredentials({ joinToken: "jt-1" })),
          )
          .mockImplementationOnce(
            (_url: string, init: RequestInit) =>
              new Promise(() => {
                signals.push(init.signal!);
              }),
          )
          .mockResolvedValueOnce(
            await jsonResponse(runtimeCredentials({ joinToken: "jt-2" })),
          );
        const agent = createAgent();
        agent.run(defaultInput).subscribe({ next: () => {}, error: () => {} });
        await waitForConnection(agent);
        getChannel(agent)!.triggerJoin("ok");
        const socket = getSocket(agent)!;

        socket.connect();
        await vi.advanceTimersByTimeAsync(14_000);
        expect(mockFetch).toHaveBeenCalledTimes(2);
        expect(signals[0]?.aborted).toBe(false);

        // Timed out: the request is aborted and retried after the backoff.
        await vi.advanceTimersByTimeAsync(1_000);
        expect(signals[0]?.aborted).toBe(true);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(mockFetch).toHaveBeenCalledTimes(3);
        expect(socket.opts.params).toMatchObject({ join_token: "jt-2" });
      } finally {
        vi.useRealTimers();
      }
    });

    // A realtime endpoint that answers 503 never opens the socket. Each exhausted
    // session fetched fresh credentials and started over with no limit, so one chat
    // turn waited about 96 s before anything reached the developer (PE-84).
    it("fails the run with a realtime error when refreshed sockets never open", async () => {
      mockFetch.mockImplementation(() =>
        jsonResponse(
          runtimeCredentials({ clientUrl: "wss://rt.example/client" }),
        ),
      );
      const agent = createAgent();
      const promise = collectEvents(agent);

      for (let round = 0; round < 10; round += 1) {
        await waitForConnection(agent);
        const socket = getSocket(agent);
        if (!socket) break;
        for (let i = 0; i < 5; i++) {
          socket.triggerError(new Error("503"));
        }
      }

      const result = await promise;
      expect(mockFetch).toHaveBeenCalledTimes(3);
      expect(result.completed).toBe(false);
      expect(result.error?.message).toContain("wss://rt.example/client");
      expect(result.error?.message).toContain("never opened");
    });

    it("keeps reconnecting a connect whose sockets never open", async () => {
      mockFetch.mockImplementation(() => jsonResponse(runtimeCredentials()));
      const agent = createAgent();
      let error: Error | null = null;
      connectWithTestAccess(agent).subscribe({
        next: () => {},
        error: (err) => {
          error = err;
        },
      });

      for (let round = 0; round < 5; round += 1) {
        await waitForConnection(agent);
        const socket = getSocket(agent)!;
        for (let i = 0; i < 5; i++) {
          socket.triggerError(new Error("503"));
        }
      }
      await waitForConnection(agent);

      expect(mockFetch).toHaveBeenCalledTimes(6);
      expect(error).toBeNull();
    });

    it("keeps refreshing credentials when the refreshed socket opened before failing", async () => {
      mockFetch.mockImplementation(() => jsonResponse(runtimeCredentials()));
      const agent = createAgent();
      let error: Error | null = null;
      agent.run(defaultInput).subscribe({
        next: () => {},
        error: (err) => {
          error = err;
        },
      });

      for (let round = 0; round < 5; round += 1) {
        await waitForConnection(agent);
        const socket = getSocket(agent)!;
        socket.triggerOpen();
        for (let i = 0; i < 5; i++) {
          socket.triggerError(new Error("network failure"));
        }
      }
      await waitForConnection(agent);

      expect(mockFetch).toHaveBeenCalledTimes(6);
      expect(error).toBeNull();
    });

    it("cleans up stale socket and channel before joining with refreshed credentials", async () => {
      mockFetch
        .mockResolvedValueOnce(
          await jsonResponse(runtimeCredentials({ joinToken: "jt-1" })),
        )
        .mockResolvedValueOnce(
          await jsonResponse(runtimeCredentials({ joinToken: "jt-2" })),
        );
      const agent = createAgent();
      agent.run(defaultInput).subscribe({ next: () => {}, error: () => {} });
      await flushAsyncWork();

      const socket = getSocket(agent)!;
      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");

      for (let i = 0; i < 5; i++) {
        socket.triggerError();
      }

      await waitForConnection(agent);
      expect(channel.left).toBe(true);
      expect(socket.disconnected).toBe(true);
    });

    it("resets the error counter on successful reconnection", async () => {
      const agent = createAgent();
      let error: Error | null = null;
      agent.run(defaultInput).subscribe({
        next: () => {},
        error: (err) => {
          error = err;
        },
      });
      await flushAsyncWork();

      const socket = getSocket(agent)!;
      getChannel(agent)!.triggerJoin("ok");

      for (let i = 0; i < 4; i++) {
        socket.triggerError();
      }
      expect(error).toBeNull();

      socket.triggerOpen();

      for (let i = 0; i < 4; i++) {
        socket.triggerError();
      }
      expect(error).toBeNull();
    });
  });

  // phoenix.js rejoins the same channel after `phx_error` (and after its socket
  // reconnects on its own), re-evaluating the join params each time. Re-sending
  // the first join's run params made the gateway replay the run from
  // RUN_STARTED, which failed verification and moved the cursor back.
  describe("same-socket rejoin", () => {
    function durableEvent(
      type: EventType,
      eventId: string,
      seq: number,
      extra: Record<string, unknown> = {},
    ): BaseEvent {
      return {
        type,
        run_id: "run-1",
        metadata: { cpki_event_id: eventId, cpki_event_seq: seq },
        ...extra,
      } as unknown as BaseEvent;
    }

    async function nextConnectCursor(agent: IntelligenceAgentInstance) {
      mockFetch.mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));
      connectWithTestAccess(agent, defaultInput).subscribe({
        next: () => {},
        error: () => {},
      });
      await waitForConnection(agent);
      return getChannel(agent)!.params.last_seen_event_id;
    }

    it("joins a run with the original run params", async () => {
      const agent = createAgent();
      agent.run(defaultInput).subscribe({ next: () => {}, error: () => {} });
      await waitForConnection(agent);

      const channel = getChannel(agent)!;
      expect(channel.params).toEqual({ stream_mode: "run", run_id: "run-1" });

      // A rejoin before any durable event has nothing to resume from.
      channel.triggerJoin("ok");
      channel.serverPush("phx_error", {});
      expect(channel.params).toEqual({ stream_mode: "run", run_id: "run-1" });
    });

    it("rejoins after phx_error in connect mode from the latest cursor", async () => {
      const agent = createAgent();
      agent.run(defaultInput).subscribe({ next: () => {}, error: () => {} });
      await waitForConnection(agent);

      const socket = getSocket(agent)!;
      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");
      channel.serverPush(
        "ag_ui_event",
        durableEvent(EventType.RUN_STARTED, "event-1", 1, {
          threadId: "thread-1",
          runId: "run-1",
        }),
      );
      channel.serverPush(
        "ag_ui_event",
        durableEvent(EventType.TEXT_MESSAGE_START, "event-2", 2, {
          messageId: "msg-1",
          role: "assistant",
        }),
      );
      channel.serverPush("phx_error", {});

      // Same socket, same channel: phoenix.js re-sends whatever params are.
      expect(socket.channels).toEqual([channel]);
      expect(channel.params).toEqual({
        stream_mode: "connect",
        last_seen_event_id: "event-2",
      });
    });

    it("rejoins from the latest cursor after the socket reconnects on its own", async () => {
      const agent = createAgent();
      agent.run(defaultInput).subscribe({ next: () => {}, error: () => {} });
      await waitForConnection(agent);

      const socket = getSocket(agent)!;
      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");
      channel.serverPush(
        "ag_ui_event",
        durableEvent(EventType.RUN_STARTED, "event-1", 1),
      );
      channel.serverPush("replay_complete", { latestEventId: "event-1" });
      socket.triggerError(new Error("network blip"));
      socket.triggerOpen();

      expect(socket.channels).toEqual([channel]);
      expect(channel.params).toEqual({
        stream_mode: "connect",
        last_seen_event_id: "event-1",
      });
    });

    it("drops a replayed RUN_STARTED and keeps the cursor", async () => {
      const agent = createAgent();
      const events: BaseEvent[] = [];
      agent.run(defaultInput).subscribe({
        next: (event) => events.push(event),
        error: () => {},
      });
      await waitForConnection(agent);

      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");
      const runStarted = durableEvent(EventType.RUN_STARTED, "event-1", 1, {
        threadId: "thread-1",
        runId: "run-1",
      });
      channel.serverPush("ag_ui_event", runStarted);
      channel.serverPush(
        "ag_ui_event",
        durableEvent(EventType.TEXT_MESSAGE_START, "event-2", 2, {
          messageId: "msg-1",
          role: "assistant",
        }),
      );
      channel.serverPush("phx_error", {});
      // A gateway that still replays from the start after the rejoin.
      channel.serverPush("ag_ui_event", runStarted);

      expect(
        events.filter((event) => event.type === EventType.RUN_STARTED),
      ).toHaveLength(1);
      expect(await nextConnectCursor(agent)).toBe("event-2");
    });

    it("remembers delivered events without holding every event id", () => {
      const agent = createAgent() as unknown as {
        markDelivered(
          delivered: {
            runs: Map<
              string,
              {
                from: number;
                through: number;
                above: Set<number>;
                below: Set<number>;
              }
            >;
            unnumberedIds: Set<string>;
          },
          eventId: string,
          payload: BaseEvent,
        ): boolean;
      };
      const delivered = { runs: new Map(), unnumberedIds: new Set<string>() };
      const mark = (seq: number) =>
        agent.markDelivered(
          delivered,
          `event-${seq}`,
          durableEvent(EventType.TEXT_MESSAGE_CONTENT, `event-${seq}`, seq),
        );

      // Joined mid-run at 500; a long in-order run stays two numbers.
      for (let seq = 500; seq <= 30_000; seq += 1) {
        expect(mark(seq)).toBe(true);
      }
      const run = delivered.runs.get("run-1")!;
      expect(run).toMatchObject({ from: 500, through: 30_000 });
      expect(run.above.size).toBe(0);
      expect(run.below.size).toBe(0);
      expect(delivered.unnumberedIds.size).toBe(0);

      // A replay of anything already delivered is dropped.
      expect(mark(500)).toBe(false);
      expect(mark(29_999)).toBe(false);

      // Out of order above the range: new once, then a duplicate, and the
      // range closes when the hole fills.
      expect(mark(30_002)).toBe(true);
      expect(mark(30_002)).toBe(false);
      expect(mark(30_001)).toBe(true);
      expect(run.through).toBe(30_002);
      expect(run.above.size).toBe(0);

      // Older than the first event seen: new once, then a duplicate.
      expect(mark(1)).toBe(true);
      expect(mark(1)).toBe(false);

      // Unnumbered (the gateway's RUN_ERROR) is remembered by id.
      const gatewayError = {
        type: EventType.RUN_ERROR,
        metadata: { cpki_event_id: "cpki_gateway:drop" },
      } as unknown as BaseEvent;
      expect(
        agent.markDelivered(delivered, "cpki_gateway:drop", gatewayError),
      ).toBe(true);
      expect(
        agent.markDelivered(delivered, "cpki_gateway:drop", gatewayError),
      ).toBe(false);
    });

    it("never moves the cursor back to an earlier event of the same run", async () => {
      const agent = createAgent();
      agent.run(defaultInput).subscribe({ next: () => {}, error: () => {} });
      await waitForConnection(agent);

      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");
      channel.serverPush(
        "ag_ui_event",
        durableEvent(EventType.TEXT_MESSAGE_START, "event-3", 3, {
          messageId: "msg-1",
          role: "assistant",
        }),
      );
      // Same run, lower sequence, under an id this connection has not seen.
      channel.serverPush(
        "ag_ui_event",
        durableEvent(EventType.RUN_STARTED, "event-1-replayed", 1),
      );

      expect(await nextConnectCursor(agent)).toBe("event-3");
    });

    it("moves the cursor to the first event of a later run", async () => {
      const agent = createAgent();
      agent.run(defaultInput).subscribe({ next: () => {}, error: () => {} });
      await waitForConnection(agent);

      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");
      channel.serverPush(
        "ag_ui_event",
        durableEvent(EventType.TEXT_MESSAGE_START, "event-3", 3, {
          messageId: "msg-1",
          role: "assistant",
        }),
      );
      channel.serverPush("ag_ui_event", {
        type: EventType.RUN_STARTED,
        run_id: "run-2",
        metadata: { cpki_event_id: "run-2-event-1", cpki_event_seq: 1 },
      } as unknown as BaseEvent);

      expect(await nextConnectCursor(agent)).toBe("run-2-event-1");
    });

    it("clearReconnectCursor() also resets the sequence guard", async () => {
      const agent = createAgent();
      agent.run(defaultInput).subscribe({ next: () => {}, error: () => {} });
      await waitForConnection(agent);

      const runChannel = getChannel(agent)!;
      runChannel.triggerJoin("ok");
      runChannel.serverPush(
        "ag_ui_event",
        durableEvent(EventType.TEXT_MESSAGE_START, "event-3", 3, {
          messageId: "msg-1",
          role: "assistant",
        }),
      );

      agent.clearReconnectCursor("thread-1");

      // A full replay after a thread switch restarts the run's history.
      mockFetch.mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));
      connectWithTestAccess(agent, defaultInput).subscribe({
        next: () => {},
        error: () => {},
      });
      await waitForConnection(agent);
      const replayChannel = getChannel(agent)!;
      expect(replayChannel.params).toEqual({
        stream_mode: "connect",
        last_seen_event_id: null,
      });
      replayChannel.triggerJoin("ok");
      replayChannel.serverPush(
        "ag_ui_event",
        durableEvent(EventType.RUN_STARTED, "event-1", 1),
      );
      // A connect holds its history until the replay ends; the cursor moves
      // when the history is passed on.
      replayChannel.serverPush("replay_complete", {});

      expect(await nextConnectCursor(agent)).toBe("event-1");
    });

    it("finishes runAgent() when the gateway replays the run after a rejoin", async () => {
      const agent = createAgent();
      setThreadIdForTest(agent, "thread-1");
      const resultPromise = agent.runAgent({ runId: "run-1" });
      await waitForConnection(agent);

      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");
      const runStarted = durableEvent(EventType.RUN_STARTED, "event-1", 1, {
        threadId: "thread-1",
        runId: "run-1",
      });
      const textStart = durableEvent(
        EventType.TEXT_MESSAGE_START,
        "event-2",
        2,
        {
          messageId: "msg-1",
          role: "assistant",
        },
      );
      channel.serverPush("ag_ui_event", runStarted);
      channel.serverPush("ag_ui_event", textStart);
      channel.serverPush("phx_error", {});
      // What the gateway sent when the rejoin re-sent the run params.
      channel.serverPush("ag_ui_event", runStarted);
      channel.serverPush("ag_ui_event", textStart);
      channel.serverPush(
        "ag_ui_event",
        durableEvent(EventType.TEXT_MESSAGE_END, "event-3", 3, {
          messageId: "msg-1",
        }),
      );
      channel.serverPush(
        "ag_ui_event",
        durableEvent(EventType.RUN_FINISHED, "event-4", 4, {
          threadId: "thread-1",
          runId: "run-1",
        }),
      );

      await expect(resultPromise).resolves.toBeDefined();
    });
  });

  describe("join failures", () => {
    it("errors the observable on join error", async () => {
      const agent = createAgent();
      const promise = collectEvents(agent);
      await flushAsyncWork();

      getChannel(agent)!.triggerJoin("error", { reason: "unauthorized" });

      const result = await promise;
      expect(result.completed).toBe(false);
      expect(result.error).toBeInstanceOf(Error);
      expect(result.error!.message).toContain("Failed to join channel");
    });

    it("errors the observable on join timeout", async () => {
      const agent = createAgent();
      const promise = collectEvents(agent);
      await flushAsyncWork();

      getChannel(agent)!.triggerJoin("timeout");

      const result = await promise;
      expect(result.completed).toBe(false);
      expect(result.error).toBeInstanceOf(Error);
      expect(result.error!.message).toBe("Timed out joining channel");
    });
  });

  describe("abortRun", () => {
    it("pushes stop_run with the current run id", async () => {
      const agent = createAgent();
      agent.run(defaultInput).subscribe({ next: () => {}, error: () => {} });
      await flushAsyncWork();

      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");

      agent.abortRun();

      const stopPush = channel.pushLog.find((c) => c.event === "stop_run");
      expect(stopPush).toBeDefined();
      expect(stopPush!.payload).toEqual({ run_id: "run-1" });
    });

    it("defers cleanup until the push is acknowledged (ok)", async () => {
      const agent = createAgent();
      agent.run(defaultInput).subscribe({ next: () => {}, error: () => {} });
      await flushAsyncWork();

      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");
      agent.abortRun();

      expect(channel.left).toBe(false);

      const stopEntry = channel.pushLog.find((c) => c.event === "stop_run")!;
      stopEntry.push.trigger("ok");

      expect(channel.left).toBe(true);
    });

    it("cleans up on push error reply", async () => {
      const agent = createAgent();
      agent.run(defaultInput).subscribe({ next: () => {}, error: () => {} });
      await flushAsyncWork();

      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");
      agent.abortRun();

      const stopEntry = channel.pushLog.find((c) => c.event === "stop_run")!;
      stopEntry.push.trigger("error");

      expect(channel.left).toBe(true);
    });

    it("cleans up on push timeout reply", async () => {
      const agent = createAgent();
      agent.run(defaultInput).subscribe({ next: () => {}, error: () => {} });
      await flushAsyncWork();

      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");
      agent.abortRun();

      const stopEntry = channel.pushLog.find((c) => c.event === "stop_run")!;
      stopEntry.push.trigger("timeout");

      expect(channel.left).toBe(true);
    });

    it("cleans up immediately via fallback timer when socket is down", async () => {
      vi.useFakeTimers();

      try {
        const agent = createAgent();
        agent.run(defaultInput).subscribe({ next: () => {}, error: () => {} });
        await waitForConnection(agent);

        const channel = getChannel(agent)!;
        channel.triggerJoin("ok");
        agent.abortRun();

        expect(channel.left).toBe(false);

        vi.advanceTimersByTime(5_000);
        expect(channel.left).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("cleans up immediately when no run is active", () => {
      const agent = createAgent();
      expect(() => agent.abortRun()).not.toThrow();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("keeps the provided run id when replayed baseline events carry a different backend run id", async () => {
      mockFetch.mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));

      const agent = createAgent();
      setThreadIdForTest(agent, "thread-1");

      const reconnectPromise = agent.connectAgent({ runId: "run-1" });
      await waitForConnection(agent);

      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");
      channel.serverPush("ag_ui_event", {
        type: EventType.RUN_STARTED,
        threadId: "thread-1",
        run_id: "backend-run-1",
        input: {
          messages: [
            {
              id: "msg-1",
              role: "user" as const,
              content: "hello",
            },
          ],
        },
      } as BaseEvent);
      channel.serverPush("replay_complete", {});
      await flushAsyncWork();

      agent.abortRun();

      const stopEntry = channel.pushLog.find((c) => c.event === "stop_run");
      expect(stopEntry).toBeDefined();
      expect(stopEntry!.payload).toEqual({ run_id: "run-1" });

      stopEntry!.push.trigger("ok");

      const result = await reconnectPromise;
      expect(result.newMessages).toEqual([
        {
          id: "msg-1",
          role: "user",
          content: "hello",
        },
      ]);
    });
  });

  describe("unsubscribe cleanup", () => {
    it("leaves the channel and disconnects the socket on unsubscribe", async () => {
      const agent = createAgent();
      const subscription = agent
        .run(defaultInput)
        .subscribe({ next: () => {}, error: () => {} });
      await flushAsyncWork();

      const socket = getSocket(agent)!;
      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");

      subscription.unsubscribe();

      expect(channel.left).toBe(true);
      expect(socket.disconnected).toBe(true);
    });
  });

  describe("credentials forwarding", () => {
    it("forwards credentials on run fetch when configured", async () => {
      const agent = new IntelligenceAgent({
        url: "ws://localhost:4000/client",
        runtimeUrl: "http://localhost:4000",
        agentId: "my-agent",
        credentials: "include",
      });
      agent.run(defaultInput).subscribe({ next: () => {}, error: () => {} });
      await flushAsyncWork();

      const [, options] = mockFetch.mock.calls[0]!;
      expect(options.credentials).toBe("include");
    });

    it("omits credentials when not configured", async () => {
      const agent = createAgent();
      agent.run(defaultInput).subscribe({ next: () => {}, error: () => {} });
      await flushAsyncWork();

      const [, options] = mockFetch.mock.calls[0]!;
      expect(options.credentials).toBeUndefined();
    });
  });

  describe("connect", () => {
    function connectAgent(
      agent: InstanceType<typeof IntelligenceAgent>,
      input = defaultInput,
    ) {
      const events: BaseEvent[] = [];
      let completed = false;
      let error: Error | null = null;

      return new Promise<{
        events: BaseEvent[];
        completed: boolean;
        error: Error | null;
        channel: MockChannel | null;
        socket: MockSocket | null;
      }>((resolve) => {
        connectWithTestAccess(agent, input).subscribe({
          next: (event: BaseEvent) => events.push(event),
          complete: () => {
            completed = true;
            resolve({
              events,
              completed,
              error,
              channel: getChannel(agent),
              socket: getSocket(agent),
            });
          },
          error: (err: Error) => {
            error = err;
            resolve({
              events,
              completed,
              error,
              channel: getChannel(agent),
              socket: getSocket(agent),
            });
          },
        });
      });
    }

    async function expectConnectAgentToResolve(
      promise: Promise<RunAgentResult>,
    ): Promise<RunAgentResult> {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          setTimeout(
            () => reject(new Error("connectAgent did not resolve")),
            1_000,
          );
        }),
      ]);
    }

    it("fetches a live connect plan and joins the thread topic without pushing connect", async () => {
      mockFetch.mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));

      const agent = createAgent();
      connectWithTestAccess(agent, defaultInput).subscribe({
        next: () => {},
        error: () => {},
      });
      await waitForConnection(agent);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [url] = mockFetch.mock.calls[0]!;
      expect(url).toContain("/agent/my-agent/connect");

      const socket = getSocket(agent)!;
      expect(socket.opts.params).toEqual({
        token: "test-token",
        copilotkit_version: COPILOTKIT_VERSION,
        join_token: "jt-123",
      });

      const channel = getChannel(agent)!;
      expect(channel.topic).toBe("thread:thread-1");
      expect(channel.params).toEqual({
        stream_mode: "connect",
        last_seen_event_id: null,
      });

      channel.triggerJoin("ok");
      expect(channel.pushLog).toHaveLength(0);
    });

    // Opening a long thread must cost what the screen shows: a runtime with
    // `connectReplayRunLimit` hands the limit over with the join credentials,
    // and the join asks the gateway for only the thread's newest runs.
    it("asks the gateway for only the runtime's newest runs when the credentials carry a limit", async () => {
      const credentials = runtimeCredentials();
      mockFetch.mockResolvedValueOnce(
        await jsonResponse({
          ...credentials,
          realtime: { ...credentials.realtime, replayRunLimit: 3 },
        }),
      );

      const agent = createAgent();
      connectWithTestAccess(agent, defaultInput).subscribe({
        next: () => {},
        error: () => {},
      });
      await waitForConnection(agent);

      const channel = getChannel(agent)!;
      expect(channel.params).toEqual({
        stream_mode: "connect",
        last_seen_event_id: null,
        replay_run_limit: 3,
      });
    });

    it.each([0, -2, 1.5, "3", null])(
      "joins as before when the credentials' limit is not a positive integer (%s)",
      async (replayRunLimit) => {
        const credentials = runtimeCredentials();
        mockFetch.mockResolvedValueOnce(
          await jsonResponse({
            ...credentials,
            realtime: { ...credentials.realtime, replayRunLimit },
          }),
        );

        const agent = createAgent();
        connectWithTestAccess(agent, defaultInput).subscribe({
          next: () => {},
          error: () => {},
        });
        await waitForConnection(agent);

        expect(getChannel(agent)!.params).toEqual({
          stream_mode: "connect",
          last_seen_event_id: null,
        });
      },
    );

    // The reconnect cursor is now controlled explicitly by the caller.
    // `connect()` preserves whatever cursor is in `sharedState.lastSeenEventIds`
    // so churn re-connects can resume from `lastSeenEventId` instead of
    // forcing the gateway to replay the entire thread history. Callers
    // that *want* a full historical replay (e.g. RunHandler on a detected
    // thread switch) call `agent.clearReconnectCursor(threadId)` first.
    it("preserves the cursor on a direct connect() (resume semantics)", async () => {
      const agent = createAgent();
      agent.run(defaultInput).subscribe({ next: () => {}, error: () => {} });
      await waitForConnection(agent);

      const runChannel = getChannel(agent)!;
      runChannel.triggerJoin("ok");
      runChannel.serverPush("ag_ui_event", {
        type: EventType.TEXT_MESSAGE_CONTENT,
        metadata: {
          cpki_event_id: "event-1",
          cpki_event_seq: 1,
        },
      } as BaseEvent);

      mockFetch.mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));

      connectWithTestAccess(agent, defaultInput).subscribe({
        next: () => {},
        error: () => {},
      });
      await waitForConnection(agent);

      const connectChannel = getChannel(agent)!;
      expect(connectChannel.params).toEqual({
        stream_mode: "connect",
        last_seen_event_id: "event-1",
      });
    });

    it("clearReconnectCursor() empties the cursor for the next connect", async () => {
      const agent = createAgent();
      agent.run(defaultInput).subscribe({ next: () => {}, error: () => {} });
      await waitForConnection(agent);

      const runChannel = getChannel(agent)!;
      runChannel.triggerJoin("ok");
      runChannel.serverPush("ag_ui_event", {
        type: EventType.TEXT_MESSAGE_CONTENT,
        metadata: {
          cpki_event_id: "event-1",
          cpki_event_seq: 1,
        },
      } as BaseEvent);

      // Explicitly clear the cursor — this is what RunHandler does on a
      // detected thread switch.
      agent.clearReconnectCursor("thread-1");

      mockFetch.mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));

      connectWithTestAccess(agent, defaultInput).subscribe({
        next: () => {},
        error: () => {},
      });
      await waitForConnection(agent);

      const connectChannel = getChannel(agent)!;
      expect(connectChannel.params).toEqual({
        stream_mode: "connect",
        last_seen_event_id: null,
      });
    });

    it("rehydrates a restored thread after switching A to B and back to A", async () => {
      mockFetch
        .mockResolvedValueOnce(
          await jsonResponse(runtimeCredentials({ threadId: "thread-a" })),
        )
        .mockResolvedValueOnce(
          await jsonResponse(runtimeCredentials({ threadId: "thread-b" })),
        )
        .mockResolvedValueOnce(
          await jsonResponse(runtimeCredentials({ threadId: "thread-a" })),
        );

      const agent = createAgent();

      setThreadIdForTest(agent, "thread-a");
      replaceMessagesForTest(agent, []);
      const firstThreadAPromise = agent.connectAgent({ runId: "run-a" });
      await waitForConnection(agent);

      const firstThreadAChannel = getChannel(agent)!;
      firstThreadAChannel.triggerJoin("ok");
      firstThreadAChannel.serverPush("ag_ui_event", {
        type: EventType.RUN_STARTED,
        threadId: "thread-a",
        run_id: "backend-run-a",
        input: {
          messages: [{ id: "msg-a", role: "user", content: "thread A" }],
        },
        metadata: {
          cpki_event_id: "event-a-1",
          cpki_event_seq: 1,
        },
      } as BaseEvent);
      firstThreadAChannel.serverPush("replay_complete", {
        latestEventId: "event-a-1",
      });
      firstThreadAChannel.serverPush("stream_idle", {
        latestEventId: "event-a-1",
      });

      await firstThreadAPromise;

      setThreadIdForTest(agent, "thread-b");
      replaceMessagesForTest(agent, []);
      const threadBPromise = agent.connectAgent({ runId: "run-b" });
      await waitForConnection(agent);

      const threadBChannel = getChannel(agent)!;
      threadBChannel.triggerJoin("ok");
      threadBChannel.serverPush("ag_ui_event", {
        type: EventType.RUN_STARTED,
        threadId: "thread-b",
        run_id: "backend-run-b",
        input: {
          messages: [{ id: "msg-b", role: "user", content: "thread B" }],
        },
        metadata: {
          cpki_event_id: "event-b-1",
          cpki_event_seq: 1,
        },
      } as BaseEvent);
      threadBChannel.serverPush("replay_complete", {
        latestEventId: "event-b-1",
      });
      threadBChannel.serverPush("stream_idle", {
        latestEventId: "event-b-1",
      });

      await threadBPromise;

      setThreadIdForTest(agent, "thread-a");
      replaceMessagesForTest(agent, []);
      // Mimic RunHandler's behaviour on a detected thread switch:
      // explicitly clear the cursor so the gateway is asked for a full
      // historical replay of thread-a. Without this, the cursor from
      // the first thread-a pass ("event-a-1") is preserved and the
      // gateway would resume from there.
      agent.clearReconnectCursor("thread-a");
      const secondThreadAPromise = agent.connectAgent({ runId: "run-a" });
      await waitForConnection(agent);

      const secondThreadAChannel = getChannel(agent)!;
      expect(JSON.parse(mockFetch.mock.calls[2]![1].body)).toMatchObject({
        lastSeenEventId: null,
      });
      expect(secondThreadAChannel.params).toEqual({
        stream_mode: "connect",
        last_seen_event_id: null,
      });

      // Mike's regression: persisted replays reuse the original
      // `cpki_event_id`. Push event-a-1 (NOT event-a-2) and verify the
      // rehydrate still produces the user message — i.e. nothing
      // downstream is suppressing it as a duplicate of the earlier
      // pass.
      secondThreadAChannel.triggerJoin("ok");
      secondThreadAChannel.serverPush("ag_ui_event", {
        type: EventType.RUN_STARTED,
        threadId: "thread-a",
        run_id: "backend-run-a",
        input: {
          messages: [{ id: "msg-a", role: "user", content: "thread A" }],
        },
        metadata: {
          cpki_event_id: "event-a-1",
          cpki_event_seq: 1,
        },
      } as BaseEvent);
      secondThreadAChannel.serverPush("replay_complete", {
        latestEventId: "event-a-1",
      });
      secondThreadAChannel.serverPush("stream_idle", {
        latestEventId: "event-a-1",
      });

      const secondThreadAResult = await secondThreadAPromise;

      expect(secondThreadAResult.newMessages).toEqual([
        { id: "msg-a", role: "user", content: "thread A" },
      ]);
    });

    it("does not complete passive connect on replayed RUN_FINISHED before replay_complete", async () => {
      mockFetch.mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));

      const agent = createAgent();
      let resolved = false;
      const promise = connectAgent(agent).then((result) => {
        resolved = true;
        return result;
      });
      await waitForConnection(agent);

      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");
      await flushAsyncWork();

      channel.serverPush("ag_ui_event", {
        type: EventType.RUN_FINISHED,
        threadId: "thread-1",
        runId: "run-1",
      } as BaseEvent);
      await flushAsyncWork();

      expect(resolved).toBe(false);
      expect(channel.left).toBe(false);

      channel.serverPush("replay_complete", { latestEventId: "event-1" });
      channel.serverPush("stream_idle", { latestEventId: "event-1" });

      const result = await promise;
      expect(result.completed).toBe(true);
      expect(result.error).toBeNull();
    });

    it("completes immediately without creating a socket on 204 connect", async () => {
      mockFetch.mockResolvedValueOnce(await emptyResponse());

      const agent = createAgent();
      const result = await connectAgent(agent);

      expect(result.completed).toBe(true);
      expect(result.error).toBeNull();
      expect(result.events).toHaveLength(0);
      expect(result.socket).toBeNull();
      expect(result.channel).toBeNull();
    });

    it("brackets empty history with replay hooks before completing a 204 connect", async () => {
      mockFetch.mockResolvedValueOnce(await emptyResponse());
      const agent = createAgent();
      const order: string[] = [];
      await new Promise<void>((resolve, reject) => {
        connectWithTestAccess(agent, defaultInput, {
          onReplayStarted: () => order.push("started"),
          onReplayFinished: () => order.push("finished"),
        }).subscribe({
          complete: () => {
            order.push("completed");
            resolve();
          },
          error: reject,
        });
      });
      expect(order).toEqual(["started", "finished", "completed"]);
      expect(getSocket(agent)).toBeNull();
      expect(getChannel(agent)).toBeNull();
    });

    it("completes on RUN_ERROR from server", async () => {
      mockFetch.mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));

      const agent = createAgent();
      const promise = connectAgent(agent);
      await waitForConnection(agent);

      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");
      await flushAsyncWork();

      channel.serverPush("ag_ui_event", {
        type: EventType.RUN_ERROR,
        message: "something went wrong",
      } as BaseEvent);
      channel.serverPush("replay_complete", { latestEventId: "event-1" });
      channel.serverPush("stream_idle", { latestEventId: "event-1" });
      await flushAsyncWork();

      const result = await promise;
      expect(result.completed).toBe(true);
      expect(result.error).toBeNull();
      expect(result.events).toEqual([
        {
          type: EventType.RUN_ERROR,
          message: "something went wrong",
        },
      ]);
    });

    it("hydrates messages from gateway replay events through connectAgent", async () => {
      mockFetch.mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));

      const agent = createAgent();
      setThreadIdForTest(agent, "thread-1");

      const promise = agent.connectAgent({ runId: "run-1" });
      await waitForConnection(agent);

      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");
      channel.serverPush("ag_ui_event", {
        type: EventType.RUN_STARTED,
        threadId: "thread-1",
        run_id: "backend-run-1",
        input: {
          messages: [
            {
              id: "msg-1",
              role: "user",
              content: "hello",
            },
          ],
        },
      } as BaseEvent);
      channel.serverPush("replay_complete", { latestEventId: "event-2" });
      channel.serverPush("stream_idle", { latestEventId: "event-2" });

      const result = await promise;

      expect(result.newMessages).toEqual([
        {
          id: "msg-1",
          role: "user",
          content: "hello",
        },
      ]);
      expect(agent.messages).toEqual([
        {
          id: "msg-1",
          role: "user",
          content: "hello",
        },
      ]);
      expect(getCanonicalRunIdForTest(agent)).toBeNull();
      expect(channel.left).toBe(true);
    });

    it("waits for replay_complete before completing connect on stream_idle", async () => {
      mockFetch.mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));

      const agent = createAgent();
      setThreadIdForTest(agent, "thread-1");

      let resolved = false;
      const promise = agent.connectAgent({ runId: "run-1" }).then((result) => {
        resolved = true;
        return result;
      });
      await waitForConnection(agent);

      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");
      channel.serverPush("stream_idle", { latestEventId: "event-2" });
      await new Promise((resolve) => setTimeout(resolve, 150));
      await flushAsyncWork();

      expect(resolved).toBe(false);
      expect(channel.left).toBe(false);

      channel.serverPush("ag_ui_event", {
        type: EventType.RUN_STARTED,
        threadId: "thread-1",
        run_id: "backend-run-1",
        input: {
          messages: [
            {
              id: "msg-after-idle",
              role: "user",
              content: "replayed after idle",
            },
          ],
        },
      } as BaseEvent);
      channel.serverPush("replay_complete", { latestEventId: "event-2" });

      const result = await promise;

      expect(result.newMessages).toEqual([
        {
          id: "msg-after-idle",
          role: "user",
          content: "replayed after idle",
        },
      ]);
      expect(channel.left).toBe(true);
    });

    it("falls back and completes connect when stream_idle arrives without replay_complete", async () => {
      mockFetch.mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));

      const agent = createAgent();
      setThreadIdForTest(agent, "thread-1");

      const promise = agent.connectAgent({ runId: "run-1" });
      await waitForConnection(agent);

      const channel = getChannel(agent)!;
      const socket = getSocket(agent)!;
      channel.triggerJoin("ok");
      channel.serverPush("stream_idle", {});
      await flushAsyncWork();

      expect(channel.left).toBe(false);
      expect(socket.disconnected).toBe(false);

      const result = await expectConnectAgentToResolve(promise);

      expect(result.newMessages).toEqual([]);
      expect(channel.left).toBe(true);
      expect(socket.disconnected).toBe(true);
    });

    it("uses snake_case latest_event_id control cursors for subsequent reconnects", async () => {
      mockFetch.mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));
      mockFetch.mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));

      const agent = createAgent();
      setThreadIdForTest(agent, "thread-1");

      const firstConnectPromise = agent.connectAgent({ runId: "run-1" });
      await waitForConnection(agent);

      const firstChannel = getChannel(agent)!;
      firstChannel.triggerJoin("ok");
      firstChannel.serverPush("replay_complete", {
        latest_event_id: "event-snake",
      });
      firstChannel.serverPush("stream_idle", {
        latest_event_id: "event-snake",
      });
      await firstConnectPromise;

      const secondConnectPromise = agent.connectAgent({ runId: "run-2" });
      await waitForConnection(agent);

      const secondChannel = getChannel(agent)!;
      expect(JSON.parse(mockFetch.mock.calls[1]![1].body)).toMatchObject({
        lastSeenEventId: "event-snake",
      });
      expect(secondChannel.params).toEqual({
        stream_mode: "connect",
        last_seen_event_id: "event-snake",
      });

      secondChannel.triggerJoin("ok");
      secondChannel.serverPush("replay_complete", {
        latest_event_id: "event-snake",
      });
      secondChannel.serverPush("stream_idle", {
        latest_event_id: "event-snake",
      });
      await secondConnectPromise;
    });

    it("hydrates agent state from gateway replay events through connectAgent", async () => {
      const finalSnapshot = {
        todos: [
          { id: "1", title: "Read CopilotKit docs", status: "pending" },
          { id: "2", title: "Build a CopilotKit prototype", status: "pending" },
          { id: "3", title: "Explore agent state", status: "pending" },
        ],
      };

      mockFetch.mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));

      const agent = createAgent();
      setThreadIdForTest(agent, "thread-1");

      const promise = agent.connectAgent({ runId: "run-1" });
      await waitForConnection(agent);

      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");
      channel.serverPush("ag_ui_event", {
        type: EventType.RUN_STARTED,
        threadId: "thread-1",
        run_id: "backend-run-1",
        input: { messages: [] },
      } as BaseEvent);
      channel.serverPush("ag_ui_event", {
        type: EventType.STATE_SNAPSHOT,
        snapshot: {
          todos: [
            { id: "1", title: "Read CopilotKit docs", status: "pending" },
          ],
        },
      } as BaseEvent);
      channel.serverPush("ag_ui_event", {
        type: EventType.STATE_SNAPSHOT,
        snapshot: finalSnapshot,
      } as BaseEvent);
      channel.serverPush("ag_ui_event", {
        type: EventType.RUN_FINISHED,
      } as BaseEvent);
      channel.serverPush("replay_complete", { latestEventId: "event-4" });
      channel.serverPush("stream_idle", { latestEventId: "event-4" });

      await promise;

      expect(agent.state).toEqual(finalSnapshot);
    });

    it.each([true, false])(
      "finishes replay before completion with idleFirst=%s",
      async (idleFirst) => {
        mockFetch.mockResolvedValueOnce(
          await jsonResponse(runtimeCredentials()),
        );
        const agent = createAgent();
        const order: string[] = [];
        connectWithTestAccess(agent, defaultInput, {
          onReplayStarted: () => order.push("started"),
          onReplayFinished: () => order.push("finished"),
        }).subscribe({ complete: () => order.push("completed") });
        await waitForConnection(agent);
        const channel = getChannel(agent)!;
        channel.triggerJoin("ok");
        const controls = idleFirst
          ? ["stream_idle", "replay_complete"]
          : ["replay_complete", "stream_idle"];
        for (const control of controls)
          channel.serverPush(control, { latestEventId: "event-1" });
        await flushAsyncWork();
        expect(order).toEqual(["started", "finished", "completed"]);
      },
    );

    it("completes connect streams on stream_idle after replay_complete", async () => {
      mockFetch.mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));

      const agent = createAgent();
      const events: BaseEvent[] = [];
      let completed = false;

      connectWithTestAccess(agent, defaultInput).subscribe({
        next: (event: BaseEvent) => events.push(event),
        complete: () => {
          completed = true;
        },
        error: () => {},
      });
      await waitForConnection(agent);

      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");
      channel.serverPush("ag_ui_event", {
        type: EventType.RUN_STARTED,
        threadId: "thread-1",
        run_id: "backend-run-1",
        input: {
          messages: [
            {
              id: "msg-1",
              role: "user",
              content: "hello",
            },
          ],
        },
      } as BaseEvent);
      channel.serverPush("replay_complete", { latestEventId: "event-2" });
      expect(completed).toBe(false);

      channel.serverPush("stream_idle", { latestEventId: "event-2" });
      await flushAsyncWork();

      expect(events).toHaveLength(1);
      expect(events[0]).toEqual({
        type: EventType.RUN_STARTED,
        threadId: "thread-1",
        run_id: "backend-run-1",
        input: {
          messages: [
            {
              id: "msg-1",
              role: "user",
              content: "hello",
            },
          ],
        },
      });
      expect(completed).toBe(true);
      expect(getCanonicalRunIdForTest(agent)).toBeNull();
    });

    it("resolves connectAgent and tears down the channel on stream_idle after replay", async () => {
      mockFetch.mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));

      const agent = createAgent();
      setThreadIdForTest(agent, "thread-1");

      const promise = agent.connectAgent({ runId: "run-1" });
      await waitForConnection(agent);

      const socket = getSocket(agent)!;
      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");
      channel.serverPush("ag_ui_event", {
        type: EventType.RUN_STARTED,
        threadId: "thread-1",
        run_id: "backend-run-1",
        input: {
          messages: [
            {
              id: "msg-1",
              role: "user",
              content: "hello",
            },
          ],
        },
        metadata: {
          cpki_event_id: "event-1",
          cpki_event_seq: 1,
        },
      } as BaseEvent);
      channel.serverPush("replay_complete", { latestEventId: "event-1" });
      await flushAsyncWork();

      expect(channel.left).toBe(false);
      expect(socket.disconnected).toBe(false);

      channel.serverPush("stream_idle", { latestEventId: "event-1" });

      const result = await expectConnectAgentToResolve(promise);

      expect(result.newMessages).toEqual([
        {
          id: "msg-1",
          role: "user",
          content: "hello",
        },
      ]);
      expect(channel.left).toBe(true);
      expect(socket.disconnected).toBe(true);
      expect(getChannel(agent)).toBeNull();
      expect(getSocket(agent)).toBeNull();
    });

    it("sends the advanced replay cursor on the next connectAgent reconnect", async () => {
      mockFetch
        .mockResolvedValueOnce(await jsonResponse(runtimeCredentials()))
        .mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));

      const agent = createAgent();
      setThreadIdForTest(agent, "thread-1");

      const firstConnectPromise = agent.connectAgent({ runId: "run-1" });
      await waitForConnection(agent);

      const firstChannel = getChannel(agent)!;
      firstChannel.triggerJoin("ok");
      firstChannel.serverPush("ag_ui_event", {
        type: EventType.RUN_STARTED,
        threadId: "thread-1",
        run_id: "backend-run-1",
        input: { messages: [] },
        metadata: {
          cpki_event_id: "event-1",
          cpki_event_seq: 1,
        },
      } as BaseEvent);
      firstChannel.serverPush("replay_complete", {
        latestEventId: "event-2",
      });
      firstChannel.serverPush("stream_idle", {
        latestEventId: "event-3",
      });
      await expectConnectAgentToResolve(firstConnectPromise);

      const secondConnectPromise = agent.connectAgent({ runId: "run-2" });
      await waitForConnection(agent);

      expect(JSON.parse(mockFetch.mock.calls[1]![1].body)).toMatchObject({
        lastSeenEventId: "event-3",
      });
      expect(getChannel(agent)!.params).toEqual({
        stream_mode: "connect",
        last_seen_event_id: "event-3",
      });

      getChannel(agent)!.triggerJoin("ok");
      getChannel(agent)!.serverPush("replay_complete", {
        latestEventId: "event-3",
      });
      getChannel(agent)!.serverPush("stream_idle", {
        latestEventId: "event-3",
      });
      await expectConnectAgentToResolve(secondConnectPromise);
    });

    it("keeps live progress when stream_idle repeats the older replay checkpoint", async () => {
      mockFetch
        .mockResolvedValueOnce(await jsonResponse(runtimeCredentials()))
        .mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));

      const agent = createAgent();
      setThreadIdForTest(agent, "thread-1");

      const firstConnectPromise = agent.connectAgent({ runId: "run-1" });
      await waitForConnection(agent);

      // Production order from an older gateway: history ends at event 3, the
      // run streams live to event 1073, then stream_idle repeats event 3.
      const firstChannel = getChannel(agent)!;
      firstChannel.triggerJoin("ok");
      firstChannel.serverPush("ag_ui_event", {
        type: EventType.RUN_STARTED,
        threadId: "thread-1",
        run_id: "backend-run-1",
        input: { messages: [] },
        metadata: { cpki_event_id: "event-3", cpki_event_seq: 3 },
      } as BaseEvent);
      firstChannel.serverPush("replay_complete", { latestEventId: "event-3" });
      firstChannel.serverPush("ag_ui_event", {
        type: EventType.RUN_FINISHED,
        threadId: "thread-1",
        run_id: "backend-run-1",
        metadata: { cpki_event_id: "event-1073", cpki_event_seq: 1073 },
      } as BaseEvent);
      firstChannel.serverPush("stream_idle", { latestEventId: "event-3" });
      await expectConnectAgentToResolve(firstConnectPromise);

      const secondConnectPromise = agent.connectAgent({ runId: "run-2" });
      await waitForConnection(agent);

      expect(JSON.parse(mockFetch.mock.calls[1]![1].body)).toMatchObject({
        lastSeenEventId: "event-1073",
      });
      expect(getChannel(agent)!.params).toEqual({
        stream_mode: "connect",
        last_seen_event_id: "event-1073",
      });

      getChannel(agent)!.triggerJoin("ok");
      getChannel(agent)!.serverPush("replay_complete", {
        latestEventId: "event-1073",
      });
      getChannel(agent)!.serverPush("stream_idle", {
        latestEventId: "event-1073",
      });
      await expectConnectAgentToResolve(secondConnectPromise);
    });

    // The gateway can fail to load a thread's history partway. It then sends
    // replay_failed, may already have streamed part of the history, and holds
    // the cursor where the join started. The connect drops what it held, leaves
    // the channel and loads the history again from that cursor.
    function pushHistory(channel: MockChannel, eventId: string) {
      channel.serverPush("ag_ui_event", {
        type: EventType.RUN_STARTED,
        threadId: "thread-1",
        run_id: "backend-run-old",
        input: {
          messages: [{ id: "history-1", role: "user", content: "streamed" }],
        },
        metadata: { cpki_event_id: eventId, cpki_event_seq: 1 },
      } as BaseEvent);
    }

    it("loads the history again after replay_failed and applies it once", async () => {
      vi.useFakeTimers();
      try {
        mockFetch
          .mockResolvedValueOnce(
            await jsonResponse(runtimeCredentials({ joinToken: "jt-1" })),
          )
          .mockResolvedValueOnce(
            await jsonResponse(runtimeCredentials({ joinToken: "jt-2" })),
          );

        const agent = createAgent();
        setThreadIdForTest(agent, "thread-1");

        const connectPromise = agent.connectAgent({ runId: "run-1" });
        await waitForConnection(agent);

        const firstChannel = getChannel(agent)!;
        firstChannel.triggerJoin("ok");
        pushHistory(firstChannel, "history-event");
        firstChannel.serverPush("replay_failed", { reason: "crash" });
        expect(firstChannel.left).toBe(true);
        // What the gateway sends after the failure follows a gap and is not
        // applied: the legacy completion and the live events it held back.
        firstChannel.serverPush("replay_complete", { latestEventId: null });
        firstChannel.serverPush("ag_ui_event", {
          type: EventType.TEXT_MESSAGE_START,
          messageId: "live-message",
          role: "assistant",
          metadata: { cpki_event_id: "live-9", cpki_event_seq: 9 },
        } as BaseEvent);
        expect(mockFetch).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1_000);
        await waitForConnection(agent);
        expect(mockFetch).toHaveBeenCalledTimes(2);
        // A first open has no cursor, so the whole history is asked for again.
        expect(JSON.parse(mockFetch.mock.calls[1]![1].body)).toMatchObject({
          lastSeenEventId: null,
        });
        const secondChannel = getChannel(agent)!;
        expect(secondChannel).not.toBe(firstChannel);
        expect(secondChannel.params).toEqual({
          stream_mode: "connect",
          last_seen_event_id: null,
        });

        secondChannel.triggerJoin("ok");
        pushHistory(secondChannel, "history-event");
        secondChannel.serverPush("replay_complete", {
          latestEventId: "history-event",
        });
        secondChannel.serverPush("stream_idle", {
          latestEventId: "history-event",
        });
        await connectPromise;

        expect(agent.messages.map((message) => message.id)).toEqual([
          "history-1",
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("applies the history once when replay_failed arrives after it was passed on", async () => {
      vi.useFakeTimers();
      try {
        mockFetch
          .mockResolvedValueOnce(
            await jsonResponse(runtimeCredentials({ joinToken: "jt-1" })),
          )
          .mockResolvedValueOnce(
            await jsonResponse(runtimeCredentials({ joinToken: "jt-2" })),
          );

        const agent = createAgent();
        setThreadIdForTest(agent, "thread-1");
        const pushReply = (channel: MockChannel) => {
          const events = [
            { type: EventType.RUN_STARTED, threadId: "thread-1" },
            {
              type: EventType.TEXT_MESSAGE_START,
              messageId: "reply",
              role: "assistant",
            },
            {
              type: EventType.TEXT_MESSAGE_CONTENT,
              messageId: "reply",
              delta: "Hello",
            },
            { type: EventType.TEXT_MESSAGE_END, messageId: "reply" },
            { type: EventType.RUN_FINISHED, threadId: "thread-1" },
          ];
          events.forEach((event, index) => {
            channel.serverPush("ag_ui_event", {
              ...event,
              run_id: "backend-run-old",
              metadata: {
                cpki_event_id: `reply-${index + 1}`,
                cpki_event_seq: index + 1,
              },
            } as BaseEvent);
          });
        };

        const connectPromise = agent.connectAgent({ runId: "run-1" });
        await waitForConnection(agent);

        // The history is complete and passed on; then the gateway reports a
        // failure, and the client loads it again from where the join started.
        const firstChannel = getChannel(agent)!;
        firstChannel.triggerJoin("ok");
        pushReply(firstChannel);
        firstChannel.serverPush("replay_complete", {});
        firstChannel.serverPush("replay_failed", { reason: "run_replay_gap" });

        await vi.advanceTimersByTimeAsync(1_000);
        await waitForConnection(agent);
        const secondChannel = getChannel(agent)!;
        expect(secondChannel).not.toBe(firstChannel);
        expect(secondChannel.params.last_seen_event_id).toBeNull();

        secondChannel.triggerJoin("ok");
        pushReply(secondChannel);
        secondChannel.serverPush("replay_complete", {});
        secondChannel.serverPush("stream_idle", {});
        await connectPromise;

        expect(
          agent.messages.map((message) => [message.id, message.content]),
        ).toEqual([["reply", "Hello"]]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("loads the history again from the cursor the join started from", async () => {
      vi.useFakeTimers();
      try {
        mockFetch.mockImplementation(() => jsonResponse(runtimeCredentials()));

        const agent = createAgent();
        setThreadIdForTest(agent, "thread-1");

        const firstConnectPromise = agent.connectAgent({ runId: "run-1" });
        await waitForConnection(agent);
        getChannel(agent)!.triggerJoin("ok");
        getChannel(agent)!.serverPush("replay_complete", {
          latestEventId: "prior-cursor",
        });
        getChannel(agent)!.serverPush("stream_idle", {
          latestEventId: "prior-cursor",
        });
        await firstConnectPromise;

        const secondConnectPromise = agent.connectAgent({ runId: "run-2" });
        await waitForConnection(agent);
        const failingChannel = getChannel(agent)!;
        failingChannel.triggerJoin("ok");
        pushHistory(failingChannel, "new-history");
        failingChannel.serverPush("replay_failed", { reason: "timeout" });

        await vi.advanceTimersByTimeAsync(1_000);
        await waitForConnection(agent);
        expect(mockFetch).toHaveBeenCalledTimes(3);
        expect(JSON.parse(mockFetch.mock.calls[2]![1].body)).toMatchObject({
          lastSeenEventId: "prior-cursor",
        });
        expect(getChannel(agent)!.params).toEqual({
          stream_mode: "connect",
          last_seen_event_id: "prior-cursor",
        });

        getChannel(agent)!.triggerJoin("ok");
        getChannel(agent)!.serverPush("replay_complete", {
          latestEventId: "prior-cursor",
        });
        getChannel(agent)!.serverPush("stream_idle", {
          latestEventId: "prior-cursor",
        });
        await secondConnectPromise;
      } finally {
        vi.useRealTimers();
      }
    });

    it("fails the connect when the history fails to load four times", async () => {
      vi.useFakeTimers();
      try {
        mockFetch.mockImplementation(() => jsonResponse(runtimeCredentials()));

        const agent = createAgent();
        setThreadIdForTest(agent, "thread-1");

        const outcome = agent.connectAgent({ runId: "run-1" }).then(
          () => null,
          (error: unknown) => error,
        );
        const delays = [1_000, 2_000, 4_000, 0];
        for (const delayMs of delays) {
          await waitForConnection(agent);
          const channel = getChannel(agent)!;
          channel.triggerJoin("ok");
          pushHistory(channel, "history-event");
          channel.serverPush("replay_failed", { reason: "timeout" });
          await vi.advanceTimersByTimeAsync(delayMs);
        }

        const error = await outcome;
        expect(mockFetch).toHaveBeenCalledTimes(4);
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toBe(
          "Thread history failed to load (timeout). Gave up after 4 attempts.",
        );
        expect(agent.messages).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("asks for the held history again after a rejoin and applies it once", async () => {
      mockFetch.mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));

      const agent = createAgent();
      setThreadIdForTest(agent, "thread-1");

      const connectPromise = agent.connectAgent({ runId: "run-1" });
      await waitForConnection(agent);

      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");
      pushHistory(channel, "history-event");
      channel.serverPush("phx_error", {});

      // The held event was dropped and never passed on, so the rejoin does
      // not resume after it.
      expect(channel.params).toEqual({
        stream_mode: "connect",
        last_seen_event_id: null,
      });

      // The gateway sends it again. It is not a repeat of a delivered event.
      pushHistory(channel, "history-event");
      channel.serverPush("replay_complete", { latestEventId: "history-event" });
      channel.serverPush("stream_idle", { latestEventId: "history-event" });
      await connectPromise;

      expect(agent.messages.map((message) => message.id)).toEqual([
        "history-1",
      ]);
    });

    it("does not load the history again when the gateway says the failure is permanent", async () => {
      mockFetch.mockImplementation(() => jsonResponse(runtimeCredentials()));

      const agent = createAgent();
      setThreadIdForTest(agent, "thread-1");

      const outcome = agent.connectAgent({ runId: "run-1" }).then(
        () => null,
        (error: unknown) => error,
      );
      await waitForConnection(agent);
      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");
      pushHistory(channel, "history-event");
      channel.serverPush("replay_failed", {
        reason: "history_event_limit",
        retryable: false,
      });

      const error = await outcome;
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(
        "Thread history failed to load (history_event_limit).",
      );
      expect(agent.messages).toEqual([]);
    });

    it("keeps the replay_complete cursor when the released history ends earlier", async () => {
      mockFetch
        .mockResolvedValueOnce(await jsonResponse(runtimeCredentials()))
        .mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));

      const agent = createAgent();
      setThreadIdForTest(agent, "thread-1");

      const firstConnectPromise = agent.connectAgent({ runId: "run-1" });
      await waitForConnection(agent);

      // Compaction left out the thread's last events, so the replay ends
      // before the cursor replay_complete reports.
      const firstChannel = getChannel(agent)!;
      firstChannel.triggerJoin("ok");
      firstChannel.serverPush("ag_ui_event", {
        type: EventType.RUN_STARTED,
        threadId: "thread-1",
        run_id: "backend-run-old",
        input: { messages: [] },
        metadata: { cpki_event_id: "history-earlier", cpki_event_seq: 1 },
      } as BaseEvent);
      firstChannel.serverPush("replay_complete", {
        latestEventId: "history-latest",
      });
      firstChannel.serverPush("stream_idle", {
        latestEventId: "history-latest",
      });
      await expectConnectAgentToResolve(firstConnectPromise);

      const secondConnectPromise = agent.connectAgent({ runId: "run-2" });
      await waitForConnection(agent);

      expect(JSON.parse(mockFetch.mock.calls[1]![1].body)).toMatchObject({
        lastSeenEventId: "history-latest",
      });

      getChannel(agent)!.triggerJoin("ok");
      getChannel(agent)!.serverPush("replay_complete", {
        latestEventId: "history-latest",
      });
      getChannel(agent)!.serverPush("stream_idle", {
        latestEventId: "history-latest",
      });
      await expectConnectAgentToResolve(secondConnectPromise);
    });

    it("keeps the durable event cursor when control events only carry ingestion ids", async () => {
      mockFetch
        .mockResolvedValueOnce(await jsonResponse(runtimeCredentials()))
        .mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));

      const agent = createAgent();
      setThreadIdForTest(agent, "thread-1");

      const firstConnectPromise = agent.connectAgent({ runId: "run-1" });
      await waitForConnection(agent);

      const firstChannel = getChannel(agent)!;
      firstChannel.triggerJoin("ok");
      firstChannel.serverPush("ag_ui_event", {
        type: EventType.RUN_STARTED,
        threadId: "thread-1",
        run_id: "backend-run-1",
        input: { messages: [] },
        metadata: {
          cpki_event_id: "zzzz-runner-event",
          cpki_event_seq: 3,
        },
      } as BaseEvent);
      firstChannel.serverPush("replay_complete", {
        latestEventId: "cpki_ingested_00000000000000000002",
      });
      firstChannel.serverPush("stream_idle", {
        latestEventId: "cpki_ingested_00000000000000000002",
      });
      await expectConnectAgentToResolve(firstConnectPromise);

      const secondConnectPromise = agent.connectAgent({ runId: "run-2" });
      await waitForConnection(agent);

      expect(JSON.parse(mockFetch.mock.calls[1]![1].body)).toMatchObject({
        lastSeenEventId: "zzzz-runner-event",
      });
      expect(getChannel(agent)!.params).toEqual({
        stream_mode: "connect",
        last_seen_event_id: "zzzz-runner-event",
      });

      getChannel(agent)!.triggerJoin("ok");
      getChannel(agent)!.serverPush("replay_complete", {
        latestEventId: "zzzz-runner-event",
      });
      getChannel(agent)!.serverPush("stream_idle", {
        latestEventId: "zzzz-runner-event",
      });
      await expectConnectAgentToResolve(secondConnectPromise);
    });

    it("does not use metadata cpki_ingested as a durable reconnect cursor", async () => {
      mockFetch
        .mockResolvedValueOnce(await jsonResponse(runtimeCredentials()))
        .mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));

      const agent = createAgent();
      setThreadIdForTest(agent, "thread-1");

      const firstConnectPromise = agent.connectAgent({ runId: "run-1" });
      await waitForConnection(agent);

      const firstChannel = getChannel(agent)!;
      firstChannel.triggerJoin("ok");
      firstChannel.serverPush("ag_ui_event", {
        type: EventType.RUN_STARTED,
        threadId: "thread-1",
        run_id: "backend-run-1",
        input: { messages: [] },
        metadata: {
          cpki_ingested: "cpki_ingested_00000000000000000011",
        },
      } as BaseEvent);
      firstChannel.serverPush("replay_complete", {});
      firstChannel.serverPush("stream_idle", {});
      await expectConnectAgentToResolve(firstConnectPromise);

      const secondConnectPromise = agent.connectAgent({ runId: "run-2" });
      await waitForConnection(agent);

      expect(JSON.parse(mockFetch.mock.calls[1]![1].body)).toMatchObject({
        lastSeenEventId: null,
      });
      expect(getChannel(agent)!.params).toEqual({
        stream_mode: "connect",
        last_seen_event_id: null,
      });

      getChannel(agent)!.triggerJoin("ok");
      getChannel(agent)!.serverPush("replay_complete", {});
      getChannel(agent)!.serverPush("stream_idle", {});
      await expectConnectAgentToResolve(secondConnectPromise);
    });

    it("errors the observable on connect fetch failure", async () => {
      mockFetch.mockRejectedValueOnce(new Error("Network error"));

      const agent = createAgent();
      const result = await new Promise<{
        error: Error | null;
      }>((resolve) => {
        connectWithTestAccess(agent, defaultInput).subscribe({
          next: () => {},
          error: (error: Error) => resolve({ error }),
        });
      });

      expect(result.error).toBeInstanceOf(Error);
      expect(result.error!.message).toContain("REST connect request failed");
      expect(getSocket(agent)).toBeNull();
    });

    it("errors the observable on join error", async () => {
      mockFetch.mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));

      const agent = createAgent();
      const promise = connectAgent(agent);
      await waitForConnection(agent);

      getChannel(agent)!.triggerJoin("error", { reason: "unauthorized" });

      const result = await promise;
      expect(result.error).toBeInstanceOf(Error);
      expect(result.error!.message).toContain("Failed to join channel");
    });

    it("does not error the observable on a single channel crash (Phoenix retries)", async () => {
      mockFetch.mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));

      const agent = createAgent();
      let error: Error | null = null;
      connectWithTestAccess(agent, defaultInput).subscribe({
        next: () => {},
        error: (err: Error) => {
          error = err;
        },
      });
      await waitForConnection(agent);

      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");
      channel.triggerError("server crash");

      expect(error).toBeNull();
    });

    it("reacquires connect credentials after MAX_CONSECUTIVE_ERRORS socket errors", async () => {
      mockFetch.mockResolvedValueOnce(
        await jsonResponse(runtimeCredentials({ joinToken: "jt-1" })),
      );
      mockFetch.mockResolvedValueOnce(
        await jsonResponse(runtimeCredentials({ joinToken: "jt-2" })),
      );

      const agent = createAgent();
      connectWithTestAccess(agent, defaultInput).subscribe({
        next: () => {},
        error: () => {},
      });
      await waitForConnection(agent);

      getChannel(agent)!.triggerJoin("ok");

      for (let i = 0; i < 5; i++) {
        getSocket(agent)!.triggerError(new Error("network failure"));
      }

      await waitForConnection(agent);

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(getSocket(agent)!.opts.params).toMatchObject({
        join_token: "jt-2",
      });
    });

    it("uses one captured replay cursor for REST refresh and Phoenix rejoin after socket exhaustion", async () => {
      let resolveRefreshCredentials: (response: Response) => void = () => {};
      const refreshCredentials = new Promise<Response>((resolve) => {
        resolveRefreshCredentials = resolve;
      });
      mockFetch
        .mockResolvedValueOnce(
          await jsonResponse(runtimeCredentials({ joinToken: "jt-1" })),
        )
        .mockReturnValueOnce(refreshCredentials);

      const agent = createAgent();
      connectWithTestAccess(agent, defaultInput).subscribe({
        next: () => {},
        error: () => {},
      });
      await waitForConnection(agent);

      const firstChannel = getChannel(agent)!;
      firstChannel.triggerJoin("ok");
      // Once the replay is complete, events are passed on as they arrive and
      // move the cursor.
      firstChannel.serverPush("replay_complete", {});
      firstChannel.serverPush("ag_ui_event", {
        type: EventType.TEXT_MESSAGE_CONTENT,
        metadata: {
          cpki_event_id: "event-before-refresh",
          cpki_event_seq: 1,
        },
      } as BaseEvent);

      for (let index = 0; index < 5; index += 1) {
        getSocket(agent)!.triggerError(new Error("network failure"));
      }
      await flushAsyncWork();

      firstChannel.serverPush("ag_ui_event", {
        type: EventType.TEXT_MESSAGE_CONTENT,
        metadata: {
          cpki_event_id: "event-after-rest-request",
          cpki_event_seq: 2,
        },
      } as BaseEvent);
      resolveRefreshCredentials(
        await jsonResponse(runtimeCredentials({ joinToken: "jt-2" })),
      );
      await waitForConnection(agent);

      expect(JSON.parse(mockFetch.mock.calls[1]![1].body)).toMatchObject({
        lastSeenEventId: "event-before-refresh",
      });
      expect(getChannel(agent)!.params).toMatchObject({
        stream_mode: "connect",
        last_seen_event_id: "event-before-refresh",
      });
    });

    it("asks for held history again when the socket gives out during the replay", async () => {
      mockFetch
        .mockResolvedValueOnce(
          await jsonResponse(runtimeCredentials({ joinToken: "jt-1" })),
        )
        .mockResolvedValueOnce(
          await jsonResponse(runtimeCredentials({ joinToken: "jt-2" })),
        );

      const agent = createAgent();
      connectWithTestAccess(agent, defaultInput).subscribe({
        next: () => {},
        error: () => {},
      });
      await waitForConnection(agent);

      const firstChannel = getChannel(agent)!;
      firstChannel.triggerJoin("ok");
      firstChannel.serverPush("ag_ui_event", {
        type: EventType.TEXT_MESSAGE_CONTENT,
        metadata: { cpki_event_id: "held-history", cpki_event_seq: 1 },
      } as BaseEvent);

      // The session ends while the event is still held, so it is never
      // passed on; the refresh must not resume after it.
      for (let index = 0; index < 5; index += 1) {
        getSocket(agent)!.triggerError(new Error("network failure"));
      }
      await flushAsyncWork();
      await waitForConnection(agent);

      expect(JSON.parse(mockFetch.mock.calls[1]![1].body)).toMatchObject({
        lastSeenEventId: null,
      });
      expect(getChannel(agent)!.params).toMatchObject({
        stream_mode: "connect",
        last_seen_event_id: null,
      });
    });

    it("does not treat a synthetic connect run id as abortable run identity", async () => {
      mockFetch.mockResolvedValueOnce(
        await jsonResponse(runtimeCredentials({ runId: null })),
      );

      const agent = createAgent();
      connectWithTestAccess(agent, {
        ...defaultInput,
        runId: "synthetic-connect-run",
      }).subscribe({
        next: () => {},
        error: () => {},
      });
      await waitForConnection(agent);

      const channel = getChannel(agent)!;
      channel.triggerJoin("ok");

      expect(getCanonicalRunIdForTest(agent)).toBeNull();

      agent.abortRun();

      expect(channel.pushLog).toHaveLength(0);
      expect(channel.left).toBe(true);
    });
  });

  describe("clone", () => {
    it("returns a new IntelligenceAgent with the same config", () => {
      const agent = createAgent();
      const cloned = agent.clone();

      expect(cloned).toBeInstanceOf(IntelligenceAgent);
      expect(cloned).not.toBe(agent);
      expect(getConfigForTest(cloned)).toEqual(getConfigForTest(agent));
    });

    it("shares the replay cursor across clones (clearing on one clears for both)", async () => {
      const agent = createAgent();
      agent.run(defaultInput).subscribe({ next: () => {}, error: () => {} });
      await waitForConnection(agent);

      const runChannel = getChannel(agent)!;
      runChannel.triggerJoin("ok");
      runChannel.serverPush("ag_ui_event", {
        type: EventType.TEXT_MESSAGE_CONTENT,
        metadata: {
          cpki_event_id: "event-2",
          cpki_event_seq: 2,
        },
      } as BaseEvent);

      const cloned = agent.clone();
      // Clearing the cursor on the original should be reflected on the
      // clone because they share `sharedState`. This is what makes a
      // RunHandler-driven thread switch work end-to-end across the
      // proxy clones returned by useAgent's per-thread WeakMap.
      agent.clearReconnectCursor("thread-1");

      const reconnectInput: RunAgentInput = {
        ...defaultInput,
        messages: [
          {
            id: "msg-1",
            role: "user",
            content: "hello",
          },
        ],
      };
      mockFetch.mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));
      connectWithTestAccess(cloned, reconnectInput).subscribe({
        next: () => {},
        error: () => {},
      });
      await waitForConnection(cloned);

      const connectChannel = getChannel(cloned)!;
      expect(connectChannel.params).toEqual({
        stream_mode: "connect",
        last_seen_event_id: null,
      });
    });

    it("a clone's connect() resumes from the cursor inherited via sharedState", async () => {
      const agent = createAgent();
      agent.run(defaultInput).subscribe({ next: () => {}, error: () => {} });
      await waitForConnection(agent);

      const runChannel = getChannel(agent)!;
      runChannel.triggerJoin("ok");
      runChannel.serverPush("ag_ui_event", {
        type: EventType.TEXT_MESSAGE_CONTENT,
        metadata: {
          cpki_event_id: "event-2",
          cpki_event_seq: 2,
        },
      } as BaseEvent);

      const cloned = agent.clone();
      mockFetch.mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));
      connectWithTestAccess(cloned, defaultInput).subscribe({
        next: () => {},
        error: () => {},
      });
      await waitForConnection(cloned);

      // No explicit clearReconnectCursor — the clone inherits the
      // original's `lastSeenEventIds` map and resumes from event-2.
      expect(JSON.parse(mockFetch.mock.calls[1]![1].body)).toMatchObject({
        lastSeenEventId: "event-2",
      });

      const connectChannel = getChannel(cloned)!;
      expect(connectChannel.params).toEqual({
        stream_mode: "connect",
        last_seen_event_id: "event-2",
      });
    });
  });
});

describe("ProxiedCopilotRuntimeAgent (intelligence mode)", () => {
  it.each(["run", "connect"])(
    "preserves approvals and incremental history after %s on the proxy and its clone",
    async (source) => {
      const agent = new ProxiedCopilotRuntimeAgent({
        runtimeUrl: "http://localhost:4000/api/copilotkit",
        agentId: "default",
        runtimeMode: RUNTIME_MODE_INTELLIGENCE,
        intelligence: { wsUrl: "ws://localhost:4401/client" },
      });
      agent.threadId = "thread-1";
      const core = new CopilotKitCore({});
      core.addAgent__unsafe_dev_only({ id: "default", agent });
      const first =
        source === "run"
          ? core.runAgent({ agent, runId: "run-1" })
          : core.connectAgent({ agent });
      await flushAsyncWork();
      const delegate = (
        agent as unknown as { delegate: IntelligenceAgentInstance }
      ).delegate;
      await waitForConnection(delegate);
      const channel = getChannel(delegate)!;
      channel.triggerJoin("ok");
      channel.serverPush("ag_ui_event", {
        type: EventType.RUN_STARTED,
        threadId: "thread-1",
        runId: "run-1",
      });
      channel.serverPush("ag_ui_event", {
        type: EventType.MESSAGES_SNAPSHOT,
        messages: [
          { id: "approval-message", role: "assistant", content: "Approve?" },
        ],
      });
      channel.serverPush("ag_ui_event", {
        type: EventType.STATE_SNAPSHOT,
        snapshot: { approval: "pending" },
      });
      channel.serverPush("ag_ui_event", {
        type: EventType.RUN_FINISHED,
        threadId: "thread-1",
        runId: "run-1",
        metadata: { cpki_event_id: "approval-end" },
        outcome: {
          type: "interrupt",
          interrupts: [{ id: "approval-one", reason: "approval" }],
        },
      });
      channel.serverPush("replay_complete", { latestEventId: "approval-end" });
      channel.serverPush("stream_idle", { latestEventId: "approval-end" });
      await first;
      expect(agent.pendingInterrupts.map((interrupt) => interrupt.id)).toEqual([
        "approval-one",
      ]);
      expect(agent.clone().pendingInterrupts).toEqual(agent.pendingInterrupts);
      const requests = mockFetch.mock.calls.length;
      await expect(agent.runAgent()).rejects.toThrow(/resume/i);
      expect(mockFetch).toHaveBeenCalledTimes(requests);

      const second = core.connectAgent({ agent });
      await waitForConnection(delegate);
      const incremental = getChannel(delegate)!;
      expect(incremental.params).toMatchObject({
        last_seen_event_id: "approval-end",
      });
      expect(agent.messages.map((message) => message.content)).toEqual([
        "Approve?",
      ]);
      expect(agent.state).toEqual({ approval: "pending" });
      incremental.triggerJoin("ok");
      incremental.serverPush("replay_complete", {
        latestEventId: "approval-end",
      });
      incremental.serverPush("stream_idle", { latestEventId: "approval-end" });
      await second;
      expect(agent.messages.map((message) => message.content)).toEqual([
        "Approve?",
      ]);
      expect(agent.state).toEqual({ approval: "pending" });
      expect(agent.pendingInterrupts.map((interrupt) => interrupt.id)).toEqual([
        "approval-one",
      ]);
    },
  );

  it("ignores an old delegate completion after a successor connects", async () => {
    let releaseOld = () => {};
    const oldCompletion = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    const originalConnect = IntelligenceAgent.prototype.connectAgent;
    let calls = 0;
    const connectSpy = vi
      .spyOn(IntelligenceAgent.prototype, "connectAgent")
      .mockImplementation(
        async function (
          this: IntelligenceAgentInstance,
          parameters,
          subscriber,
        ) {
          const call = ++calls;
          const result = await originalConnect.call(
            this,
            parameters,
            subscriber,
          );
          if (call === 1) await oldCompletion;
          return result;
        },
      );
    const agent = new ProxiedCopilotRuntimeAgent({
      runtimeUrl: "http://localhost:4000/api/copilotkit",
      agentId: "default",
      runtimeMode: RUNTIME_MODE_INTELLIGENCE,
      intelligence: { wsUrl: "ws://localhost:4401/client" },
    });
    agent.threadId = "thread-1";
    const old = agent.connectAgent();
    await flushAsyncWork();
    const delegate = (
      agent as unknown as { delegate: IntelligenceAgentInstance }
    ).delegate;
    await waitForConnection(delegate);
    getChannel(delegate)!.triggerJoin("ok");
    await agent.detachActiveRun();
    expect(agent.isRunning).toBe(false);
    const current = agent.connectAgent();
    await waitForConnection(delegate);
    const channel = getChannel(delegate)!;
    channel.triggerJoin("ok");
    channel.serverPush("ag_ui_event", {
      type: EventType.STATE_SNAPSHOT,
      snapshot: { current: true },
    });
    channel.serverPush("replay_complete", {});
    await flushAsyncWork();
    expect(agent.isRunning).toBe(true);
    releaseOld();
    await old;
    expect(agent.isRunning).toBe(true);
    expect(agent.state).toEqual({ current: true });
    await agent.detachActiveRun();
    await current;
    expect(agent.isRunning).toBe(false);
    connectSpy.mockRestore();
  });

  // Mirrors the real demo wiring: Vite app → BFF runtime that exposes a
  // ProxiedCopilotRuntimeAgent in intelligence mode → IntelligenceAgent delegate
  // talking to the realtime gateway. On thread resume, gateway replay emits
  // STATE_SNAPSHOT events captured during the original run;
  // the proxy bridges delegate.state → proxy.state so useAgent re-renders.
  it("hydrates proxy state from gateway replay STATE_SNAPSHOT events via the intelligence delegate", async () => {
    const finalSnapshot = {
      todos: [
        { id: "1", title: "Read CopilotKit docs", status: "pending" },
        { id: "2", title: "Build a CopilotKit prototype", status: "pending" },
        { id: "3", title: "Explore agent state", status: "pending" },
      ],
    };

    mockFetch.mockResolvedValueOnce(await jsonResponse(runtimeCredentials()));

    const agent = new ProxiedCopilotRuntimeAgent({
      runtimeUrl: "http://localhost:4000/api/copilotkit",
      agentId: "default",
      runtimeMode: RUNTIME_MODE_INTELLIGENCE,
      intelligence: { wsUrl: "ws://localhost:4401/client" },
    });
    agent.threadId = "thread-1";

    const promise = agent.connectAgent({ runId: "run-1" });
    await flushAsyncWork();
    await waitForConnection(
      (agent as unknown as { delegate: IntelligenceAgentInstance }).delegate,
    );

    const delegate = (
      agent as unknown as { delegate: IntelligenceAgentInstance }
    ).delegate;
    const channel = getChannel(delegate)!;
    channel.triggerJoin("ok");
    channel.serverPush("ag_ui_event", {
      type: EventType.RUN_STARTED,
      threadId: "thread-1",
      run_id: "backend-run-1",
      input: { messages: [] },
    } as BaseEvent);
    channel.serverPush("ag_ui_event", {
      type: EventType.STATE_SNAPSHOT,
      snapshot: {
        todos: [{ id: "1", title: "Read CopilotKit docs", status: "pending" }],
      },
    } as BaseEvent);
    channel.serverPush("ag_ui_event", {
      type: EventType.STATE_SNAPSHOT,
      snapshot: finalSnapshot,
    } as BaseEvent);
    channel.serverPush("ag_ui_event", {
      type: EventType.RUN_FINISHED,
    } as BaseEvent);
    channel.serverPush("replay_complete", { latestEventId: "event-4" });
    channel.serverPush("stream_idle", { latestEventId: "event-4" });

    await promise;

    expect(agent.state).toEqual(finalSnapshot);
  });

  // The delegate is created once and cached for the lifetime of the proxy, so
  // anything it copied out of the proxy at construction time goes stale the
  // moment the proxy is updated. `CopilotKitCore.setHeaders` /
  // `applyHeadersToAgent` write the proxy's `headers`; the Intelligence join
  // request must read that live value, not the construction-time copy.
  describe("delegate reads live proxy headers", () => {
    /** Drive one full connect cycle to resolution. */
    async function completeConnect(
      agent: InstanceType<typeof ProxiedCopilotRuntimeAgent>,
      runId: string,
      eventId: string,
    ) {
      const promise = agent.connectAgent({ runId });
      await flushAsyncWork();
      const delegate = (
        agent as unknown as { delegate: IntelligenceAgentInstance }
      ).delegate;
      await waitForConnection(delegate);
      const channel = getChannel(delegate)!;
      channel.triggerJoin("ok");
      channel.serverPush("replay_complete", { latestEventId: eventId });
      channel.serverPush("stream_idle", { latestEventId: eventId });
      await promise;
    }

    function joinHeaders(callIndex: number) {
      return mockFetch.mock.calls[callIndex]![1].headers as Record<
        string,
        string
      >;
    }

    it("sends a header changed after the delegate was created", async () => {
      const agent = new ProxiedCopilotRuntimeAgent({
        runtimeUrl: "http://localhost:4000/api/copilotkit",
        agentId: "default",
        runtimeMode: RUNTIME_MODE_INTELLIGENCE,
        intelligence: { wsUrl: "ws://localhost:4401/client" },
        headers: { "X-Tenant": "tenant-a" },
      });
      agent.threadId = "thread-1";

      // First connect: builds and caches the delegate under tenant A.
      await completeConnect(agent, "run-1", "event-1");
      expect(joinHeaders(0)).toMatchObject({ "X-Tenant": "tenant-a" });

      // Tenant switch — this is exactly what applyHeadersToAgent does to the
      // proxy when the `headers` prop changes.
      agent.headers = { "X-Tenant": "tenant-b" };

      await completeConnect(agent, "run-2", "event-2");

      expect(joinHeaders(1)).toMatchObject({ "X-Tenant": "tenant-b" });
    });

    // The report names both endpoints. `/run` reaches the delegate through
    // `#runViaDelegate`, which shares `resolveDelegate` with the connect path —
    // pin that rather than infer it from the shared call site.
    it("sends a changed header on the run path too", async () => {
      const agent = new ProxiedCopilotRuntimeAgent({
        runtimeUrl: "http://localhost:4000/api/copilotkit",
        agentId: "default",
        runtimeMode: RUNTIME_MODE_INTELLIGENCE,
        intelligence: { wsUrl: "ws://localhost:4401/client" },
        headers: { "X-Tenant": "tenant-a" },
      });
      agent.threadId = "thread-1";

      // First connect builds and caches the delegate under tenant A.
      await completeConnect(agent, "run-1", "event-1");

      agent.headers = { "X-Tenant": "tenant-b" };

      // `run` is protected on AbstractAgent; concrete agents expose it.
      (agent as unknown as { run(input: RunAgentInput): Observable<BaseEvent> })
        .run({ ...defaultInput, runId: "run-2" })
        .subscribe({ next: () => {}, error: () => {} });
      await flushAsyncWork();

      const runCall = mockFetch.mock.calls.find((call) =>
        String(call[0]).includes("/run"),
      );
      expect(runCall).toBeDefined();
      expect(runCall![1].headers).toMatchObject({ "X-Tenant": "tenant-b" });
    });

    it("sends credentials changed after the delegate was created", async () => {
      const agent = new ProxiedCopilotRuntimeAgent({
        runtimeUrl: "http://localhost:4000/api/copilotkit",
        agentId: "default",
        runtimeMode: RUNTIME_MODE_INTELLIGENCE,
        intelligence: { wsUrl: "ws://localhost:4401/client" },
      });
      agent.threadId = "thread-1";

      await completeConnect(agent, "run-1", "event-1");
      expect(mockFetch.mock.calls[0]![1].credentials).toBeUndefined();

      agent.credentials = "include";

      await completeConnect(agent, "run-2", "event-2");

      expect(mockFetch.mock.calls[1]![1].credentials).toBe("include");
    });

    // `IntelligenceAgent.clone()` hands the copy the same config object, so the
    // headers setter must replace that object rather than write through it.
    // The join path alone would mask an in-place write (syncDelegate rewrites
    // headers just before every join), but the credential re-acquisition inside
    // a running pipeline does not re-sync — so a clone's tenant could ride out
    // on the original's refresh. This pins the invariant directly.
    it("does not let a clone's header update reach the original", () => {
      const original = new IntelligenceAgent({
        url: "ws://localhost:4401/client",
        runtimeUrl: "http://localhost:4000",
        agentId: "default",
        headers: { "X-Tenant": "tenant-a" },
      });

      const copy = original.clone();
      copy.headers = { "X-Tenant": "tenant-b" };

      expect(copy.headers).toEqual({ "X-Tenant": "tenant-b" });
      expect(original.headers).toEqual({ "X-Tenant": "tenant-a" });
    });

    it("keeps a per-thread clone's headers independent of the original", async () => {
      const agent = new ProxiedCopilotRuntimeAgent({
        runtimeUrl: "http://localhost:4000/api/copilotkit",
        agentId: "default",
        runtimeMode: RUNTIME_MODE_INTELLIGENCE,
        intelligence: { wsUrl: "ws://localhost:4401/client" },
        headers: { "X-Tenant": "tenant-a" },
      });
      agent.threadId = "thread-1";

      await completeConnect(agent, "run-1", "event-1");

      // End-to-end companion to the invariant test above: each proxy's joins
      // carry its own tenant. This does NOT guard the copy-on-write setter —
      // syncDelegate rewrites headers before every join, so it passes even with
      // an in-place write. The test above is what pins that.
      const clone = agent.clone();
      clone.headers = { "X-Tenant": "tenant-b" };
      await completeConnect(clone, "run-2", "event-2");

      await completeConnect(agent, "run-3", "event-3");

      expect(joinHeaders(1)).toMatchObject({ "X-Tenant": "tenant-b" });
      expect(joinHeaders(2)).toMatchObject({ "X-Tenant": "tenant-a" });
    });
  });
});
