import { AbstractAgent, EventType } from "@ag-ui/client";
import type { Message, RunAgentInput } from "@ag-ui/client";
import { logger } from "@copilotkit/shared";
import { EMPTY, of } from "rxjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CopilotIntelligenceRuntime } from "../core/runtime";
import { CopilotKitIntelligence } from "../intelligence-platform/client";
import { IntelligenceAgentRunner } from "../runner/intelligence";
import type { AgentRunnerRunRequest } from "../runner/agent-runner";
import { handleIntelligenceRun } from "../handlers/intelligence/run";
import {
  FILL_THREAD_HISTORY_FORWARDED_PROP,
  FILL_THREAD_HISTORY_THROUGH_FORWARDED_PROP,
} from "../handlers/intelligence/thread-history";

class TestAgent extends AbstractAgent {
  run() {
    return EMPTY;
  }
}

const threadId = "550e8400-e29b-41d4-a716-446655440000";

/** The thread as Intelligence stores it, in its wire shape. */
const storedThread = [
  { id: "u1", role: "user", content: "Find the report" },
  {
    id: "a1",
    role: "assistant",
    content: "",
    toolCalls: [{ id: "call-1", name: "search", args: '{"q":"report"}' }],
  },
  { id: "t1", role: "tool", content: "found it", toolCallId: "call-1" },
  { id: "a2", role: "assistant", content: "Here is the report." },
  { id: "u2", role: "user", content: "Summarise it" },
  { id: "a3", role: "assistant", content: "It says three things." },
];

/** The same messages as the agent sees them (AG-UI shape). */
const storedAsAgentMessages: Message[] = [
  { id: "u1", role: "user", content: "Find the report" },
  {
    id: "a1",
    role: "assistant",
    content: "",
    toolCalls: [
      {
        id: "call-1",
        type: "function",
        function: { name: "search", arguments: '{"q":"report"}' },
      },
    ],
  },
  { id: "t1", role: "tool", content: "found it", toolCallId: "call-1" },
  { id: "a2", role: "assistant", content: "Here is the report." },
  { id: "u2", role: "user", content: "Summarise it" },
  { id: "a3", role: "assistant", content: "It says three things." },
];

const newUserMessage: Message = {
  id: "u3",
  role: "user",
  content: "Now email it",
};

/**
 * Uses the real platform client so the thread read is tested on the wire.
 * `historyResponse` is what the messages endpoint returns.
 */
function setup(
  historyResponse: () => Response = () =>
    Response.json({ messages: storedThread }),
) {
  const transport = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/lock") && init?.method === "POST") {
        return Response.json({ threadId, runId: "run-1", joinToken: "join" });
      }
      if (path.endsWith("/lock") && init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (path.endsWith("/messages")) {
        return historyResponse();
      }
      throw new Error("Unexpected request: " + String(url));
    });
  const intelligence = new CopilotKitIntelligence({ apiKey: "test-key" });
  vi.spyOn(intelligence, "getOrCreateThread").mockResolvedValue({
    thread: { id: threadId, name: "Existing" },
    created: false,
  });
  const agent = new TestAgent({ threadId });
  const runtime = new CopilotIntelligenceRuntime({
    agents: { test: agent },
    intelligence,
    identifyUser: () => ({ id: "user-1", name: "User One" }),
    generateThreadNames: false,
  });
  if (!(runtime.runner instanceof IntelligenceAgentRunner))
    throw new Error("expected intelligence runner");
  /** What the agent holds when the runner starts it. */
  const seen: { agentMessages?: Message[]; request?: AgentRunnerRunRequest } =
    {};
  const run = vi.spyOn(runtime.runner, "run").mockImplementation((request) => {
    seen.agentMessages = request.agent.messages;
    seen.request = request;
    return of({ type: EventType.RUN_FINISHED, threadId, runId: "run-1" });
  });
  vi.spyOn(runtime.runner, "runWithStartupBoundary").mockImplementation(
    (request) => ({
      events: runtime.runner.run(request),
      startup: Promise.resolve(),
    }),
  );
  return { runtime, agent, run, transport, seen };
}

/** A run with the fill on, kept through `through`. */
function fill(through: string | null): Record<string, unknown> {
  return {
    [FILL_THREAD_HISTORY_FORWARDED_PROP]: true,
    [FILL_THREAD_HISTORY_THROUGH_FORWARDED_PROP]: through,
  };
}

function runInput(
  messages: Message[],
  forwardedProps: Record<string, unknown>,
): RunAgentInput {
  return {
    threadId,
    runId: "run-1",
    messages,
    tools: [],
    context: [],
    state: {},
    forwardedProps,
  };
}

/** Runs the handler the way `handleRunAgent` does: messages set on the agent first. */
async function startRun(
  fixture: ReturnType<typeof setup>,
  input: RunAgentInput,
): Promise<Response> {
  fixture.agent.setMessages(input.messages);
  return handleIntelligenceRun({
    runtime: fixture.runtime,
    request: new Request("https://runtime.example/run"),
    agentId: "test",
    agent: fixture.agent,
    input,
  });
}

function historyUrls(fixture: ReturnType<typeof setup>): URL[] {
  return fixture.transport.mock.calls
    .map(([url]) => new URL(String(url)))
    .filter((url) => url.pathname.endsWith("/messages"));
}

function lockRequests(fixture: ReturnType<typeof setup>, method: string) {
  return fixture.transport.mock.calls.filter(
    ([url, init]) => String(url).endsWith("/lock") && init?.method === method,
  );
}

describe("intelligence run fills history from the stored thread", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["no flag", {}],
    [
      "a flag that is not exactly true",
      { [FILL_THREAD_HISTORY_FORWARDED_PROP]: "true" },
    ],
    [
      "a fork point but no flag",
      { [FILL_THREAD_HISTORY_THROUGH_FORWARDED_PROP]: "a2" },
    ],
  ])("leaves the input unchanged with %s", async (_name, forwardedProps) => {
    const fixture = setup(() =>
      Response.json({ messages: [{ id: "u2" }, { id: "a3" }] }),
    );
    const clientMessages: Message[] = [
      { id: "u2", role: "user", content: "Summarise it" },
      { id: "a3", role: "assistant", content: "It says three things." },
      newUserMessage,
    ];
    const input = runInput(clientMessages, forwardedProps);

    const response = await startRun(fixture, input);

    expect(response.status).toBe(200);
    const urls = historyUrls(fixture);
    expect(urls).toHaveLength(1);
    expect(urls[0]?.searchParams.get("fields")).toBe("id");
    expect(fixture.seen.agentMessages).toEqual(clientMessages);
    expect(fixture.seen.request?.input).toEqual({
      ...input,
      threadId,
      runId: "run-1",
    });
    expect(fixture.seen.request?.input.messages).toBe(input.messages);
    expect(fixture.seen.request?.persistedInputMessages).toEqual([
      newUserMessage,
    ]);
  });

  it("normal send: gives the agent the stored thread through the last message, then the new one", async () => {
    const fixture = setup();

    const response = await startRun(
      fixture,
      runInput([newUserMessage], fill("a3")),
    );

    expect(response.status).toBe(200);
    const urls = historyUrls(fixture);
    expect(urls).toHaveLength(1);
    expect(urls[0]?.searchParams.get("fields")).toBeNull();
    expect(urls[0]?.searchParams.get("userId")).toBe("user-1");
    const expected = [...storedAsAgentMessages, newUserMessage];
    expect(fixture.seen.agentMessages).toEqual(expected);
    expect(fixture.seen.request?.input.messages).toEqual(expected);
    expect(fixture.seen.request?.persistedInputMessages).toEqual([
      newUserMessage,
    ]);
  });

  it("normal send with a tail that repeats stored messages: no duplicates", async () => {
    const fixture = setup();
    const tail: Message[] = [
      { id: "a3", role: "assistant", content: "It says three things." },
      newUserMessage,
    ];

    await startRun(fixture, runInput(tail, fill("a3")));

    expect(fixture.seen.agentMessages).toEqual([
      ...storedAsAgentMessages,
      newUserMessage,
    ]);
    expect(fixture.seen.request?.persistedInputMessages).toEqual([
      newUserMessage,
    ]);
  });

  it("adds nothing when the client sends the full history", async () => {
    const fixture = setup();
    const full = [...storedAsAgentMessages, newUserMessage];

    await startRun(fixture, runInput(full, fill("a3")));

    const urls = historyUrls(fixture);
    expect(urls).toHaveLength(1);
    expect(urls[0]?.searchParams.get("fields")).toBeNull();
    expect(fixture.seen.agentMessages).toEqual(full);
    expect(fixture.seen.request?.input.messages).toBe(full);
    expect(fixture.seen.request?.persistedInputMessages).toEqual([
      newUserMessage,
    ]);
  });

  it("edit: drops the stored messages after the fork point and uses the edited message", async () => {
    const fixture = setup();
    // The user edits u2. The app names the message before it.
    const edited: Message = {
      id: "u2-edit",
      role: "user",
      content: "Summarise it in one line",
    };

    const response = await startRun(fixture, runInput([edited], fill("a2")));

    expect(response.status).toBe(200);
    expect(fixture.seen.agentMessages).toEqual([
      ...storedAsAgentMessages.slice(0, 4),
      edited,
    ]);
    expect(fixture.seen.agentMessages?.some((m) => m.id === "a3")).toBe(false);
    expect(fixture.seen.request?.persistedInputMessages).toEqual([edited]);
  });

  it("edit of the first message: a null fork point keeps no stored message", async () => {
    const fixture = setup();
    const edited: Message = { id: "u1-edit", role: "user", content: "Hi" };

    await startRun(fixture, runInput([edited], fill(null)));

    expect(fixture.seen.agentMessages).toEqual([edited]);
    expect(fixture.seen.request?.persistedInputMessages).toEqual([edited]);
  });

  it("first send on a new thread: a null fork point and an empty stored thread", async () => {
    const fixture = setup(() => Response.json({ messages: [] }));

    await startRun(fixture, runInput([newUserMessage], fill(null)));

    expect(fixture.seen.agentMessages).toEqual([newUserMessage]);
    expect(fixture.seen.request?.persistedInputMessages).toEqual([
      newUserMessage,
    ]);
  });

  it.each([
    [
      "names the message before the retried one and sends it again",
      "a2",
      [storedAsAgentMessages[4]!],
    ],
    ["names the retried user message and sends nothing", "u2", []],
  ])("retry: %s", async (_name, through: string, clientMessages: Message[]) => {
    const fixture = setup();

    const response = await startRun(
      fixture,
      runInput(clientMessages, fill(through)),
    );

    expect(response.status).toBe(200);
    expect(fixture.seen.agentMessages).toEqual(
      storedAsAgentMessages.slice(0, 5),
    );
    expect(fixture.seen.request?.persistedInputMessages).toEqual([]);
  });

  it("keeps the client's copy and order from its first stored message on", async () => {
    const fixture = setup(() =>
      Response.json({
        messages: [
          ...storedThread.slice(0, 2),
          // A remote agent answered the frontend tool call with a placeholder.
          {
            id: "t-placeholder",
            role: "tool",
            content: "Forwarded to client",
            toolCallId: "call-1",
          },
        ],
      }),
    );
    // CopilotKit core removed the placeholder and put the real result, with
    // a new id, right after the tool call. The client also holds its own
    // copy of the assistant message.
    const realResult: Message = {
      id: "t-real",
      role: "tool",
      content: "found it",
      toolCallId: "call-1",
    };
    const clientAssistant: Message = {
      ...storedAsAgentMessages[1]!,
      content: "client copy",
    } as Message;
    const tail: Message[] = [clientAssistant, realResult];

    await startRun(fixture, runInput(tail, fill("t-placeholder")));

    expect(fixture.seen.agentMessages).toEqual([
      storedAsAgentMessages[0],
      clientAssistant,
      realResult,
    ]);
    expect(
      fixture.seen.agentMessages?.some((m) => m.id === "t-placeholder"),
    ).toBe(false);
    expect(fixture.seen.request?.persistedInputMessages).toEqual([realResult]);
  });

  it("returns 422, persists nothing and releases the lock when the fork point is not stored", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const fixture = setup();

    const response = await startRun(
      fixture,
      runInput([newUserMessage], fill("not-stored")),
    );

    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      error: "Thread history fork point not found",
      message:
        'The stored thread has no message "not-stored". Load the stored thread again and name a message in it.',
    });
    const cleanupCalls = lockRequests(fixture, "DELETE");
    expect(cleanupCalls).toHaveLength(1);
    expect(JSON.parse(String(cleanupCalls[0]?.[1]?.body))).toEqual({
      runId: "run-1",
    });
    expect(fixture.run).not.toHaveBeenCalled();
  });

  it.each([
    ["no fork point", { [FILL_THREAD_HISTORY_FORWARDED_PROP]: true }],
    ["an empty fork point", fill("")],
    [
      "a fork point that is not a string",
      {
        [FILL_THREAD_HISTORY_FORWARDED_PROP]: true,
        [FILL_THREAD_HISTORY_THROUGH_FORWARDED_PROP]: 3,
      },
    ],
  ])(
    "returns 400 before taking the lock when the fill is on with %s",
    async (_name, forwardedProps) => {
      const fixture = setup();

      const response = await startRun(
        fixture,
        runInput([newUserMessage], forwardedProps),
      );

      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: "Invalid thread history fork point",
        message:
          "With __copilotkitFillThreadHistory on, set __copilotkitFillThreadHistoryThrough to the id of the last stored message to keep, or to null to keep none.",
      });
      expect(lockRequests(fixture, "POST")).toHaveLength(0);
      expect(historyUrls(fixture)).toHaveLength(0);
      expect(fixture.run).not.toHaveBeenCalled();
    },
  );

  it("returns 502 and releases the lock when the thread read fails", async () => {
    vi.spyOn(logger, "error").mockImplementation(() => {});
    const fixture = setup(() =>
      Response.json({ code: "INTERNAL" }, { status: 500 }),
    );

    const response = await startRun(
      fixture,
      runInput([newUserMessage], fill("a3")),
    );

    expect(response.status).toBe(502);
    const urls = historyUrls(fixture);
    expect(urls).toHaveLength(1);
    expect(urls[0]?.searchParams.get("fields")).toBeNull();
    expect(await response.json()).toEqual({
      error: "Thread history lookup failed",
    });
    const cleanupCall = lockRequests(fixture, "DELETE")[0];
    expect(JSON.parse(String(cleanupCall?.[1]?.body))).toEqual({
      runId: "run-1",
    });
    expect(fixture.run).not.toHaveBeenCalled();
  });
});
