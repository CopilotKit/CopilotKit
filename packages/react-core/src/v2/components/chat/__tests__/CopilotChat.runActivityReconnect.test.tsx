import React from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { AbstractAgent } from "@ag-ui/client";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import { DEFAULT_AGENT_ID } from "@copilotkit/shared";
import type * as CopilotKitCoreModule from "@copilotkit/core";
import { CopilotKitCoreRuntimeConnectionStatus } from "@copilotkit/core";
import type {
  ThreadRunActivityNotification,
  ɵThreadStore,
} from "@copilotkit/core";
import type { Observable } from "rxjs";
import { EMPTY, Subject, Subscription } from "rxjs";
import { CopilotKitContext, EMPTY_SET } from "../../../context";
import { CopilotChat } from "../CopilotChat";

const coreMocks = vi.hoisted(() => ({
  createThreadStore: vi.fn(),
}));

vi.mock("@copilotkit/core", async (importOriginal) => {
  const actual = await importOriginal<typeof CopilotKitCoreModule>();
  return {
    ...actual,
    ɵcreateThreadStore: coreMocks.createThreadStore,
  };
});

afterEach(() => {
  coreMocks.createThreadStore.mockReset();
  cleanup();
});

vi.mock("../CopilotChatView", () => {
  const CopilotChatView = (props: {
    onSubmitMessage?: (value: string) => void;
  }) => (
    <button
      data-testid="mock-copilot-chat-submit"
      onClick={() => props.onSubmitMessage?.("hello")}
      type="button"
    >
      submit
    </button>
  );
  return {
    CopilotChatView,
    default: CopilotChatView,
  };
});

type ConnectCall = {
  agent: TestAgent;
  agentId?: string;
  threadId?: string;
};

type RunCall = {
  agent: TestAgent;
  runId?: string;
};

type TestCoreOptions = {
  runtimeConnectionStatus?: CopilotKitCoreRuntimeConnectionStatus;
  intelligence?: { wsUrl: string };
  threadEndpoints?: { realtimeMetadata?: boolean; list?: boolean };
  deferInitialConnect?: boolean;
  registeredStore?: RunActivityStore | null;
  // Delegate `copilotkit.runAgent` to the real `agent.runAgent`, once per leg,
  // the way core does (a frontend-tool follow-up is a second leg with a fresh
  // runId). Each leg's stream stays open until the test completes it.
  delegatedRunLegs?: number;
};

type RunActivityStore = Pick<ɵThreadStore, "subscribeToRunActivity"> & {
  emit(notification: ThreadRunActivityNotification): void;
  setContext: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
};

class TestAgent extends AbstractAgent {
  detachActiveRunCalls = 0;
  controlledRuns = false;
  runStreams: Array<Subject<BaseEvent>> = [];

  connect(_input: RunAgentInput): Observable<BaseEvent> {
    return EMPTY;
  }

  async detachActiveRun(): Promise<void> {
    this.detachActiveRunCalls += 1;
  }

  run(_input: RunAgentInput): Observable<BaseEvent> {
    if (!this.controlledRuns) return EMPTY;
    const stream = new Subject<BaseEvent>();
    this.runStreams.push(stream);
    return stream;
  }
}

function createDeferred(): {
  promise: Promise<void>;
  resolve: () => void;
} {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((innerResolve) => {
    resolve = innerResolve;
  });
  return { promise, resolve };
}

function createRunActivityStore(): RunActivityStore {
  const callbacks = new Set<
    (notification: ThreadRunActivityNotification) => void
  >();
  return {
    setContext: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    subscribeToRunActivity(callback) {
      callbacks.add(callback);
      return new Subscription(() => {
        callbacks.delete(callback);
      });
    },
    emit(notification) {
      callbacks.forEach((callback) => callback(notification));
    },
  };
}

function createTestCore(
  agent: TestAgent,
  store: RunActivityStore,
  options: TestCoreOptions = {},
) {
  const secondaryAgent = new TestAgent();
  secondaryAgent.agentId = "secondary";
  const agents = { [DEFAULT_AGENT_ID]: agent, secondary: secondaryAgent };
  const connectAgentCalls: ConnectCall[] = [];
  const connectDeferrals: Array<ReturnType<typeof createDeferred>> = [];
  const runAgentCalls: RunCall[] = [];
  const runDeferrals: Array<ReturnType<typeof createDeferred>> = [];
  const connectAgent = vi.fn((call: ConnectCall) => {
    connectAgentCalls.push({
      agent: call.agent,
      agentId: call.agent.agentId,
      threadId: call.agent.threadId,
    });
    const deferred = connectDeferrals.shift();
    return deferred ? deferred.promise : Promise.resolve();
  });
  const delegatedRunLegs = options.delegatedRunLegs;
  const runAgent = vi.fn((call: RunCall) => {
    runAgentCalls.push({
      agent: call.agent,
      runId: call.runId,
    });
    if (delegatedRunLegs !== undefined) {
      return (async () => {
        await call.agent.runAgent(
          call.runId ? { runId: call.runId } : undefined,
        );
        for (let leg = 1; leg < delegatedRunLegs; leg += 1) {
          await call.agent.runAgent();
        }
      })();
    }
    call.agent.isRunning = true;
    const deferred = runDeferrals.shift();
    const promise = deferred ? deferred.promise : Promise.resolve();
    return promise.finally(() => {
      call.agent.isRunning = false;
    });
  });
  const core = {
    agents,
    applyHeadersToAgent: vi.fn(),
    connectAgent,
    defaultThrottleMs: undefined,
    getAgent: vi.fn(
      (agentId: string) => agents[agentId as keyof typeof agents],
    ),
    clearSuggestions: vi.fn(),
    getSuggestions: vi.fn(() => ({ isLoading: false, suggestions: [] })),
    getThreadStore: vi.fn(() =>
      options.registeredStore === null
        ? undefined
        : (options.registeredStore ?? store),
    ),
    headers: {},
    ɵheadersGeneration: 0,
    intelligence: options.intelligence,
    registerThreadStore: vi.fn(),
    runtimeConnectionStatus:
      options.runtimeConnectionStatus ??
      CopilotKitCoreRuntimeConnectionStatus.Connected,
    runtimeTransport: "auto",
    runtimeUrl: "https://runtime.example",
    ɵruntimeFetch: vi.fn() as unknown as typeof fetch,
    subscribe: vi.fn(() => ({ unsubscribe: vi.fn() })),
    subscribeToAgentWithOptions: vi.fn(() => ({ unsubscribe: vi.fn() })),
    registerOpenThread: vi.fn(() => ({ update: vi.fn(), unregister: vi.fn() })),
    reloadSuggestions: vi.fn(),
    runAgent,
    threadEndpoints: options.threadEndpoints ?? { realtimeMetadata: true },
    unregisterThreadStore: vi.fn(),
  };

  return {
    connectAgent,
    connectAgentCalls,
    connectDeferrals,
    core,
    runAgent,
    runAgentCalls,
    runDeferrals,
  };
}

function renderChatWithCore(options: TestCoreOptions = {}) {
  const agent = new TestAgent();
  agent.agentId = DEFAULT_AGENT_ID;
  agent.controlledRuns = options.delegatedRunLegs !== undefined;
  const store = createRunActivityStore();
  const core = createTestCore(agent, store, options);
  const initialConnect = options.deferInitialConnect
    ? createDeferred()
    : undefined;
  if (initialConnect) {
    core.connectDeferrals.push(initialConnect);
  }
  const rendered = render(
    <CopilotKitContext.Provider
      value={{
        copilotkit: core.core as never,
        executingToolCallIds: EMPTY_SET,
      }}
    >
      <CopilotChat threadId="thread-current" welcomeScreen={false} />
    </CopilotKitContext.Provider>,
  );

  return { agent, initialConnect, store, ...core, ...rendered };
}

async function settleInitialConnect(
  rendered: ReturnType<typeof renderChatWithCore>,
) {
  await waitFor(() => {
    expect(rendered.connectAgent).toHaveBeenCalledTimes(1);
  });
  rendered.connectAgent.mockClear();
  rendered.connectAgentCalls.length = 0;
}

function emitRunActivity(store: RunActivityStore, threadId = "thread-current") {
  act(() => {
    store.emit({
      type: "thread_run_activity",
      threadId,
      eventType: "run_finished",
    });
  });
}

function emitRunEvent(
  store: RunActivityStore,
  runId: string | undefined,
  eventType: string,
) {
  act(() => {
    store.emit({
      type: "thread_run_activity",
      threadId: "thread-current",
      agentId: DEFAULT_AGENT_ID,
      runId,
      eventType,
    });
  });
}

function captureRunIds(agent: TestAgent): string[] {
  const runIds: string[] = [];
  agent.subscribe({
    onRunInitialized: ({ input }) => {
      runIds.push(input.runId);
    },
  });
  return runIds;
}

async function completeRunLeg(agent: TestAgent, leg: number) {
  await act(async () => {
    agent.runStreams[leg]?.complete();
  });
}

async function failRunLeg(agent: TestAgent, leg: number) {
  await act(async () => {
    agent.runStreams[leg]?.error(new Error("run failed"));
  });
}

function connectCallThreadIds(calls: ConnectCall[]): Array<string | undefined> {
  return calls.map((call) => call.threadId);
}

test("the standalone run-activity store is built with the core's instrumented fetch", async () => {
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { realtimeMetadata: true },
    // No registered store, so CopilotChat falls back to its own.
    registeredStore: null,
  });
  await settleInitialConnect(rendered);

  expect(coreMocks.createThreadStore).toHaveBeenCalledWith({
    fetch: rendered.core.ɵruntimeFetch,
  });
});

test("v2 requests paged history on first connect and when the current thread wakes", async () => {
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { realtimeMetadata: true },
  });
  const expected = { agent: rendered.agent, intelligenceRunHistory: "paged" };
  await waitFor(() =>
    expect(rendered.connectAgent).toHaveBeenCalledWith(expected),
  );
  await settleInitialConnect(rendered);

  emitRunActivity(rendered.store);

  await waitFor(() => {
    expect(rendered.connectAgent).toHaveBeenCalledTimes(1);
  });
  expect(rendered.connectAgent).toHaveBeenCalledWith(expected);
});

test("standalone explicit Intelligence chat subscribes to run activity without a registered useThreads store", async () => {
  const standaloneStore = createRunActivityStore();
  coreMocks.createThreadStore.mockReturnValue(standaloneStore);
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { list: true, realtimeMetadata: true },
    registeredStore: null,
  });
  await settleInitialConnect(rendered);

  emitRunActivity(standaloneStore);

  await waitFor(() => {
    expect(rendered.connectAgent).toHaveBeenCalledTimes(1);
  });
  expect(rendered.connectAgentCalls[0]?.agent).toBe(rendered.agent);
  expect(rendered.core.registerThreadStore).not.toHaveBeenCalled();
});

test("thread_run_activity does not reconnect for non-Intelligence runtime info", async () => {
  const rendered = renderChatWithCore({
    intelligence: undefined,
    threadEndpoints: { realtimeMetadata: true },
  });
  await settleInitialConnect(rendered);

  emitRunActivity(rendered.store);

  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(rendered.connectAgent).not.toHaveBeenCalled();
});

test("thread_run_activity for another thread does not reconnect", async () => {
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { realtimeMetadata: true },
  });
  await settleInitialConnect(rendered);

  emitRunActivity(rendered.store, "thread-other");

  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(rendered.connectAgent).not.toHaveBeenCalled();
});

test("thread_run_activity from the local active run does not reconnect the originating chat", async () => {
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { realtimeMetadata: true },
  });
  await settleInitialConnect(rendered);
  const activeRun = createDeferred();
  rendered.runDeferrals.push(activeRun);
  rendered.connectAgent.mockClear();
  rendered.connectAgentCalls.length = 0;

  fireEvent.click(screen.getByTestId("mock-copilot-chat-submit"));
  await waitFor(() => {
    expect(rendered.runAgent).toHaveBeenCalledTimes(1);
  });
  expect(typeof rendered.runAgentCalls[0]?.runId).toBe("string");

  act(() => {
    rendered.store.emit({
      type: "thread_run_activity",
      threadId: "thread-current",
      agentId: DEFAULT_AGENT_ID,
      runId: rendered.runAgentCalls[0]?.runId,
      eventType: "RUN_FINISHED",
    });
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(rendered.connectAgent).not.toHaveBeenCalled();

  await act(async () => {
    activeRun.resolve();
    await activeRun.promise;
  });
});

test("delayed terminal thread_run_activity from the settled local run does not reconnect the originating chat", async () => {
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { realtimeMetadata: true },
  });
  await settleInitialConnect(rendered);
  const activeRun = createDeferred();
  rendered.runDeferrals.push(activeRun);
  rendered.connectAgent.mockClear();
  rendered.connectAgentCalls.length = 0;

  fireEvent.click(screen.getByTestId("mock-copilot-chat-submit"));
  await waitFor(() => {
    expect(rendered.runAgent).toHaveBeenCalledTimes(1);
  });
  const localRunId = rendered.runAgentCalls[0]?.runId;
  expect(typeof localRunId).toBe("string");

  await act(async () => {
    activeRun.resolve();
    await activeRun.promise;
  });

  act(() => {
    rendered.store.emit({
      type: "thread_run_activity",
      threadId: "thread-current",
      agentId: DEFAULT_AGENT_ID,
      runId: localRunId,
      eventType: "RUN_FINISHED",
    });
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(rendered.connectAgent).not.toHaveBeenCalled();
});

test("thread_run_activity from a same-agent different run waits for the local run to finish", async () => {
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { realtimeMetadata: true },
  });
  await settleInitialConnect(rendered);
  const activeRun = createDeferred();
  rendered.runDeferrals.push(activeRun);
  rendered.connectAgent.mockClear();
  rendered.connectAgentCalls.length = 0;

  fireEvent.click(screen.getByTestId("mock-copilot-chat-submit"));
  await waitFor(() => {
    expect(rendered.runAgent).toHaveBeenCalledTimes(1);
  });
  expect(typeof rendered.runAgentCalls[0]?.runId).toBe("string");

  act(() => {
    rendered.store.emit({
      type: "thread_run_activity",
      threadId: "thread-current",
      agentId: DEFAULT_AGENT_ID,
      runId: "run-remote",
      eventType: "RUN_FINISHED",
    });
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(rendered.connectAgent).not.toHaveBeenCalled();

  await act(async () => {
    activeRun.resolve();
    await activeRun.promise;
  });

  await waitFor(() => {
    expect(rendered.connectAgent).toHaveBeenCalledTimes(1);
  });
});

test("thread_run_activity from a same-agent different run waits for an external active run to finish", async () => {
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { realtimeMetadata: true },
  });
  await settleInitialConnect(rendered);
  const activeExternalRun = createDeferred();
  rendered.runDeferrals.push(activeExternalRun);

  const externalRunPromise = rendered.core.runAgent({
    agent: rendered.agent,
    runId: "external-run",
  });
  expect(rendered.agent.isRunning).toBe(true);

  act(() => {
    rendered.store.emit({
      type: "thread_run_activity",
      threadId: "thread-current",
      agentId: DEFAULT_AGENT_ID,
      runId: "run-remote",
      eventType: "RUN_FINISHED",
    });
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(rendered.connectAgent).not.toHaveBeenCalled();

  await act(async () => {
    activeExternalRun.resolve();
    await externalRunPromise;
  });

  await waitFor(() => {
    expect(rendered.connectAgent).toHaveBeenCalledTimes(1);
  });
});

test("thread_run_activity for another agent on the same thread does not reconnect", async () => {
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { realtimeMetadata: true },
  });
  await settleInitialConnect(rendered);

  act(() => {
    rendered.store.emit({
      type: "thread_run_activity",
      threadId: "thread-current",
      agentId: "secondary",
      runId: "run-secondary",
      eventType: "RUN_FINISHED",
    });
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(rendered.connectAgent).not.toHaveBeenCalled();
});

test("thread_run_activity still reconnects a passive chat when another device runs", async () => {
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { realtimeMetadata: true },
  });
  await settleInitialConnect(rendered);

  act(() => {
    rendered.store.emit({
      type: "thread_run_activity",
      threadId: "thread-current",
      agentId: DEFAULT_AGENT_ID,
      runId: "run-remote",
      eventType: "RUN_FINISHED",
    });
  });

  await waitFor(() => {
    expect(rendered.connectAgent).toHaveBeenCalledTimes(1);
  });
});

test("multiple thread_run_activity notifications during initial connect queue exactly one follow-up reconnect", async () => {
  const rendered = renderChatWithCore({
    deferInitialConnect: true,
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { realtimeMetadata: true },
  });

  await waitFor(() => {
    expect(rendered.connectAgent).toHaveBeenCalledTimes(1);
  });

  emitRunActivity(rendered.store);
  emitRunActivity(rendered.store);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(rendered.connectAgent).toHaveBeenCalledTimes(1);

  await act(async () => {
    rendered.initialConnect?.resolve();
    await rendered.initialConnect?.promise;
  });

  await waitFor(() => {
    expect(rendered.connectAgent).toHaveBeenCalledTimes(2);
  });
});

test("thread_run_activity notifications during an in-flight wake reconnect do not trigger a redundant same-generation reconnect", async () => {
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { realtimeMetadata: true },
  });
  await settleInitialConnect(rendered);
  const activeWakeReconnect = createDeferred();
  rendered.connectDeferrals.push(activeWakeReconnect);

  emitRunActivity(rendered.store);

  await waitFor(() => {
    expect(rendered.connectAgent).toHaveBeenCalledTimes(1);
  });

  emitRunActivity(rendered.store);
  emitRunActivity(rendered.store);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(rendered.connectAgent).toHaveBeenCalledTimes(1);

  await act(async () => {
    activeWakeReconnect.resolve();
    await activeWakeReconnect.promise;
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(rendered.connectAgent).toHaveBeenCalledTimes(1);
});

test("terminal thread_run_activity for a run already covered by a wake reconnect does not reconnect again", async () => {
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { realtimeMetadata: true },
  });
  await settleInitialConnect(rendered);
  const activeWakeReconnect = createDeferred();
  rendered.connectDeferrals.push(activeWakeReconnect);

  act(() => {
    rendered.store.emit({
      type: "thread_run_activity",
      threadId: "thread-current",
      agentId: DEFAULT_AGENT_ID,
      runId: "run-remote",
      eventType: "RUN_STARTED",
    });
  });

  await waitFor(() => {
    expect(rendered.connectAgent).toHaveBeenCalledTimes(1);
  });

  await act(async () => {
    activeWakeReconnect.resolve();
    await activeWakeReconnect.promise;
  });

  act(() => {
    rendered.store.emit({
      type: "thread_run_activity",
      threadId: "thread-current",
      agentId: DEFAULT_AGENT_ID,
      runId: "run-remote",
      eventType: "RUN_FINISHED",
    });
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(rendered.connectAgent).toHaveBeenCalledTimes(1);
});

test("queued thread_run_activity reconnect is discarded on unmount", async () => {
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { realtimeMetadata: true },
  });
  await settleInitialConnect(rendered);
  const activeConnect = createDeferred();
  rendered.connectDeferrals.push(activeConnect);

  emitRunActivity(rendered.store);
  await waitFor(() => {
    expect(rendered.connectAgent).toHaveBeenCalledTimes(1);
  });
  emitRunActivity(rendered.store);
  rendered.unmount();

  await act(async () => {
    activeConnect.resolve();
    await activeConnect.promise;
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(rendered.connectAgent).toHaveBeenCalledTimes(1);
});

test("in-flight thread_run_activity reconnect is detached on unmount", async () => {
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { realtimeMetadata: true },
  });
  await settleInitialConnect(rendered);
  const detachCallsBeforeReconnect = rendered.agent.detachActiveRunCalls;
  const activeConnect = createDeferred();
  rendered.connectDeferrals.push(activeConnect);

  emitRunActivity(rendered.store);
  await waitFor(() => {
    expect(rendered.connectAgent).toHaveBeenCalledTimes(1);
  });
  rendered.unmount();

  expect(rendered.agent.detachActiveRunCalls).toBe(
    detachCallsBeforeReconnect + 2,
  );

  await act(async () => {
    activeConnect.resolve();
    await activeConnect.promise;
  });
});

test("queued thread_run_activity reconnect is discarded on thread change", async () => {
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { realtimeMetadata: true },
  });
  await settleInitialConnect(rendered);
  const activeConnect = createDeferred();
  rendered.connectDeferrals.push(activeConnect);

  emitRunActivity(rendered.store);
  await waitFor(() => {
    expect(rendered.connectAgent).toHaveBeenCalledTimes(1);
  });
  emitRunActivity(rendered.store);
  rendered.rerender(
    <CopilotKitContext.Provider
      value={{
        copilotkit: rendered.core as never,
        executingToolCallIds: EMPTY_SET,
      }}
    >
      <CopilotChat threadId="thread-next" welcomeScreen={false} />
    </CopilotKitContext.Provider>,
  );

  await act(async () => {
    activeConnect.resolve();
    await activeConnect.promise;
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(rendered.connectAgent).toHaveBeenCalledTimes(2);
  expect(connectCallThreadIds(rendered.connectAgentCalls)).toEqual([
    "thread-current",
    "thread-next",
  ]);
});

test("queued thread_run_activity reconnect is discarded on agent change", async () => {
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { realtimeMetadata: true },
  });
  await settleInitialConnect(rendered);
  const activeConnect = createDeferred();
  rendered.connectDeferrals.push(activeConnect);

  emitRunActivity(rendered.store);
  await waitFor(() => {
    expect(rendered.connectAgent).toHaveBeenCalledTimes(1);
  });
  emitRunActivity(rendered.store);
  rendered.rerender(
    <CopilotKitContext.Provider
      value={{
        copilotkit: rendered.core as never,
        executingToolCallIds: EMPTY_SET,
      }}
    >
      <CopilotChat
        agentId="secondary"
        threadId="thread-current"
        welcomeScreen={false}
      />
    </CopilotKitContext.Provider>,
  );

  await act(async () => {
    activeConnect.resolve();
    await activeConnect.promise;
  });

  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(rendered.connectAgent).toHaveBeenCalledTimes(2);
  expect(rendered.connectAgentCalls.map((call) => call.agentId)).toEqual([
    DEFAULT_AGENT_ID,
    "secondary",
  ]);
  expect(connectCallThreadIds(rendered.connectAgentCalls)).toEqual([
    "thread-current",
    "thread-current",
  ]);
});

function setRuntimeStatus(
  rendered: ReturnType<typeof renderChatWithCore>,
  status: CopilotKitCoreRuntimeConnectionStatus,
) {
  rendered.core.runtimeConnectionStatus = status;
  act(() => {
    rendered.rerender(
      <CopilotKitContext.Provider
        value={{
          copilotkit: rendered.core as never,
          executingToolCallIds: EMPTY_SET,
        }}
      >
        <CopilotChat threadId="thread-current" welcomeScreen={false} />
      </CopilotKitContext.Provider>,
    );
  });
}

async function roundTripTheRuntimeStatus(
  rendered: ReturnType<typeof renderChatWithCore>,
) {
  // connected -> error (outage) -> connecting (recovery re-sync) -> connected.
  setRuntimeStatus(rendered, CopilotKitCoreRuntimeConnectionStatus.Error);
  setRuntimeStatus(rendered, CopilotKitCoreRuntimeConnectionStatus.Connecting);
  setRuntimeStatus(rendered, CopilotKitCoreRuntimeConnectionStatus.Connected);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

test("a mid-session status round trip does not detach an in-flight run or reconnect it", async () => {
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { realtimeMetadata: true },
  });
  await settleInitialConnect(rendered);

  const activeRun = createDeferred();
  rendered.runDeferrals.push(activeRun);
  fireEvent.click(screen.getByTestId("mock-copilot-chat-submit"));
  await waitFor(() => {
    expect(rendered.runAgent).toHaveBeenCalledTimes(1);
  });
  const detachesBeforeRoundTrip = rendered.agent.detachActiveRunCalls;

  await roundTripTheRuntimeStatus(rendered);

  expect(rendered.agent.detachActiveRunCalls).toBe(detachesBeforeRoundTrip);
  // And nothing re-connected off the back of the status moving.
  expect(rendered.connectAgent).not.toHaveBeenCalled();

  await act(async () => {
    activeRun.resolve();
    await activeRun.promise;
  });
});

test("run activity still reconnects after a mid-session status round trip", async () => {
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { realtimeMetadata: true },
  });
  await settleInitialConnect(rendered);

  await roundTripTheRuntimeStatus(rendered);
  expect(rendered.connectAgent).not.toHaveBeenCalled();

  // The subscription was torn down while the status was not connected and must
  // be back now — otherwise the outage would silently cost the chat its wake
  // signal for the rest of the page's life.
  emitRunActivity(rendered.store);

  await waitFor(() => {
    expect(rendered.connectAgent).toHaveBeenCalledTimes(1);
  });
  expect(rendered.connectAgentCalls[0]?.agent).toBe(rendered.agent);
});

test("run activity arriving while the status is red is ignored rather than queued", async () => {
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { realtimeMetadata: true },
  });
  await settleInitialConnect(rendered);

  setRuntimeStatus(rendered, CopilotKitCoreRuntimeConnectionStatus.Error);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  emitRunActivity(rendered.store);
  await new Promise((resolve) => setTimeout(resolve, 20));

  // Nothing is subscribed while red, so the notification is dropped — and it
  // does not resurface when the status returns.
  expect(rendered.connectAgent).not.toHaveBeenCalled();
  setRuntimeStatus(rendered, CopilotKitCoreRuntimeConnectionStatus.Connected);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(rendered.connectAgent).not.toHaveBeenCalled();
});

test("a mid-session status round trip restarts the standalone run-activity store", async () => {
  const standaloneStore = createRunActivityStore();
  coreMocks.createThreadStore.mockReturnValue(standaloneStore);
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { list: true, realtimeMetadata: true },
    registeredStore: null,
  });
  await settleInitialConnect(rendered);
  const startsBefore = standaloneStore.start.mock.calls.length;

  await roundTripTheRuntimeStatus(rendered);

  // Documented rather than fixed: when this chat owns its run-activity store,
  // a status round trip stops and restarts it, so the thread-list and
  // subscribe requests are issued again. That is one extra pair of requests per
  // outage, caused by user activity and paid only on a transition — it does not
  // touch the "no background traffic" guarantee, which is about the idle case.
  expect(standaloneStore.stop).toHaveBeenCalled();
  expect(standaloneStore.start.mock.calls.length).toBeGreaterThan(startsBefore);
  // The store is the SAME instance across the round trip (it is component
  // state, not effect state), so nothing accumulates.
  expect(coreMocks.createThreadStore).toHaveBeenCalledTimes(1);
});

test("a headers builder's per-resolve object churn does not re-dispatch the run-activity store context (#1937)", async () => {
  // A headers builder resolves to a NEW object identity on every request
  // (`copilotkit.headers`'s reference changes) even when nothing meaningful
  // changed — `copilotkit.ɵheadersGeneration` only bumps on `setSource`.
  // Before the fix, this effect's dep array included `copilotkit.headers`,
  // so a run (which resolves headers) followed by any CopilotChat re-render
  // tore down and rebuilt the standalone run-activity store's subscription
  // for no reason.
  const standaloneStore = createRunActivityStore();
  coreMocks.createThreadStore.mockReturnValue(standaloneStore);
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { list: true, realtimeMetadata: true },
    registeredStore: null,
  });
  await settleInitialConnect(rendered);

  const activeRun = createDeferred();
  rendered.runDeferrals.push(activeRun);
  fireEvent.click(screen.getByTestId("mock-copilot-chat-submit"));
  await waitFor(() => {
    expect(rendered.runAgent).toHaveBeenCalledTimes(1);
  });
  await act(async () => {
    activeRun.resolve();
    await activeRun.promise;
  });

  const setContextCallsBefore = standaloneStore.setContext.mock.calls.length;
  const startCallsBefore = standaloneStore.start.mock.calls.length;
  const stopCallsBefore = standaloneStore.stop.mock.calls.length;

  // Simulate the run's header resolution swapping in a new (but
  // content-equal) snapshot object, then a ordinary CopilotChat re-render.
  rendered.core.headers = { ...rendered.core.headers };
  act(() => {
    rendered.rerender(
      <CopilotKitContext.Provider
        value={{
          copilotkit: rendered.core as never,
          executingToolCallIds: EMPTY_SET,
        }}
      >
        <CopilotChat threadId="thread-current" welcomeScreen={false} />
      </CopilotKitContext.Provider>,
    );
  });

  await new Promise((resolve) => setTimeout(resolve, 20));

  expect(standaloneStore.setContext.mock.calls.length).toBe(
    setContextCallsBefore,
  );
  expect(standaloneStore.start.mock.calls.length).toBe(startCallsBefore);
  expect(standaloneStore.stop.mock.calls.length).toBe(stopCallsBefore);
});

test("thread_run_activity from a run started through copilotkit.runAgent does not reconnect the originating chat (#7859)", async () => {
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { realtimeMetadata: true },
    delegatedRunLegs: 1,
  });
  await settleInitialConnect(rendered);
  const runIds = captureRunIds(rendered.agent);

  const run = rendered.core.runAgent({ agent: rendered.agent });
  await waitFor(() => {
    expect(runIds).toHaveLength(1);
  });
  emitRunEvent(rendered.store, runIds[0], "RUN_STARTED");

  await completeRunLeg(rendered.agent, 0);
  await act(async () => {
    await run;
  });
  emitRunEvent(rendered.store, runIds[0], "RUN_FINISHED");

  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(rendered.connectAgent).not.toHaveBeenCalled();
});

test("thread_run_activity from a frontend-tool follow-up of an external run does not reconnect the originating chat", async () => {
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { realtimeMetadata: true },
    delegatedRunLegs: 2,
  });
  await settleInitialConnect(rendered);
  const runIds = captureRunIds(rendered.agent);

  const run = rendered.core.runAgent({ agent: rendered.agent });
  await waitFor(() => {
    expect(runIds).toHaveLength(1);
  });
  await completeRunLeg(rendered.agent, 0);
  await waitFor(() => {
    expect(runIds).toHaveLength(2);
  });
  expect(runIds[1]).not.toBe(runIds[0]);
  emitRunEvent(rendered.store, runIds[1], "RUN_STARTED");

  await completeRunLeg(rendered.agent, 1);
  await act(async () => {
    await run;
  });
  emitRunEvent(rendered.store, runIds[1], "RUN_FINISHED");

  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(rendered.connectAgent).not.toHaveBeenCalled();
});

test("thread_run_activity from the input's frontend-tool follow-up no longer reconnects the originating chat", async () => {
  // Before #7859 the input only knew its own pinned runId, so the follow-up's
  // fresh runId was treated as remote and reconnected once the chain ended.
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { realtimeMetadata: true },
    delegatedRunLegs: 2,
  });
  await settleInitialConnect(rendered);
  const runIds = captureRunIds(rendered.agent);

  fireEvent.click(screen.getByTestId("mock-copilot-chat-submit"));
  await waitFor(() => {
    expect(runIds).toHaveLength(1);
  });
  expect(runIds[0]).toBe(rendered.runAgentCalls[0]?.runId);
  await completeRunLeg(rendered.agent, 0);
  await waitFor(() => {
    expect(runIds).toHaveLength(2);
  });
  emitRunEvent(rendered.store, runIds[1], "RUN_STARTED");

  await completeRunLeg(rendered.agent, 1);
  emitRunEvent(rendered.store, runIds[1], "RUN_FINISHED");

  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(rendered.connectAgent).not.toHaveBeenCalled();
});

test("thread_run_activity from another run during an external copilotkit.runAgent run reconnects once that run finalizes", async () => {
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { realtimeMetadata: true },
    delegatedRunLegs: 1,
  });
  await settleInitialConnect(rendered);
  const runIds = captureRunIds(rendered.agent);

  const run = rendered.core.runAgent({ agent: rendered.agent });
  await waitFor(() => {
    expect(runIds).toHaveLength(1);
  });
  emitRunEvent(rendered.store, "run-remote", "RUN_FINISHED");

  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(rendered.connectAgent).not.toHaveBeenCalled();

  await completeRunLeg(rendered.agent, 0);
  await act(async () => {
    await run;
  });

  await waitFor(() => {
    expect(rendered.connectAgent).toHaveBeenCalledTimes(1);
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(rendered.connectAgent).toHaveBeenCalledTimes(1);
});

test("thread_run_activity from an external copilotkit.runAgent run reconnects once it is more than 30 s old", async () => {
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { realtimeMetadata: true },
    delegatedRunLegs: 1,
  });
  await settleInitialConnect(rendered);
  const runIds = captureRunIds(rendered.agent);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const run = rendered.core.runAgent({ agent: rendered.agent });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(runIds).toHaveLength(1);
    await completeRunLeg(rendered.agent, 0);
    await act(async () => {
      await run;
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_001);
    });
    emitRunEvent(rendered.store, runIds[0], "RUN_FINISHED");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });

    expect(rendered.connectAgent).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

test("unmounting the chat removes its run lifecycle subscriber from the agent", async () => {
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { realtimeMetadata: true },
    delegatedRunLegs: 1,
  });
  await settleInitialConnect(rendered);
  expect(rendered.agent.subscribers).toHaveLength(1);

  rendered.unmount();

  expect(rendered.agent.subscribers).toHaveLength(0);
});

test("an external copilotkit.runAgent run in flight across a status round trip stays local", async () => {
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { realtimeMetadata: true },
    delegatedRunLegs: 1,
  });
  await settleInitialConnect(rendered);
  const runIds = captureRunIds(rendered.agent);

  const run = rendered.core.runAgent({ agent: rendered.agent });
  await waitFor(() => {
    expect(runIds).toHaveLength(1);
  });

  await roundTripTheRuntimeStatus(rendered);
  emitRunEvent(rendered.store, runIds[0], "RUN_STARTED");

  await completeRunLeg(rendered.agent, 0);
  await act(async () => {
    await run;
  });
  emitRunEvent(rendered.store, runIds[0], "RUN_FINISHED");

  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(rendered.connectAgent).not.toHaveBeenCalled();
});

test("thread_run_activity from an errored copilotkit.runAgent run does not reconnect the originating chat", async () => {
  const rendered = renderChatWithCore({
    intelligence: { wsUrl: "wss://intelligence.example/client" },
    threadEndpoints: { realtimeMetadata: true },
    delegatedRunLegs: 1,
  });
  await settleInitialConnect(rendered);
  const runIds = captureRunIds(rendered.agent);

  const run = rendered.core.runAgent({ agent: rendered.agent });
  await waitFor(() => {
    expect(runIds).toHaveLength(1);
  });
  emitRunEvent(rendered.store, runIds[0], "RUN_STARTED");

  await failRunLeg(rendered.agent, 0);
  await act(async () => {
    await run.catch(() => {});
  });
  emitRunEvent(rendered.store, runIds[0], "RUN_ERROR");

  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(rendered.connectAgent).not.toHaveBeenCalled();
});
