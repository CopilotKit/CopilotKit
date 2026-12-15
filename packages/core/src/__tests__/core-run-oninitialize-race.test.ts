import { AbstractAgent, EventType, HttpAgent } from "@ag-ui/client";
import type { AgentSubscriber, BaseEvent, RunAgentInput } from "@ag-ui/client";
import { Observable } from "rxjs";
import { describe, expect, it, vi } from "vitest";
import { CopilotKitCore, CopilotKitCoreErrorCode } from "../core";
import { isRunCompletionAware } from "../intelligence-agent";
import { THREAD_ALREADY_RUNNING_ERROR_CODE } from "@copilotkit/shared";
import { createTool } from "./test-utils";

/**
 * Post-await reentry tracking requires a runtime-native async context store
 * (`AsyncContext.Variable` or Node `>=20.16`'s `process.getBuiltinModule`).
 * Node 20.0–20.15 is inside `engines.node: ">=20"` and provides neither API, so
 * tests that specifically exercise post-await propagation run only when the
 * runtime exposes one of those stores.
 */
const hasAsyncContextStorage = (() => {
  const globalObj = globalThis as unknown as {
    AsyncContext?: { Variable?: unknown };
    process?: {
      getBuiltinModule?: (id: string) => unknown;
    };
  };
  if (typeof globalObj.AsyncContext?.Variable === "function") {
    return true;
  }
  try {
    const asyncHooks = globalObj.process?.getBuiltinModule?.(
      "node:async_hooks",
    ) as { AsyncLocalStorage?: unknown } | undefined;
    return typeof asyncHooks?.AsyncLocalStorage === "function";
  } catch {
    return false;
  }
})();

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out after ${ms}ms: ${label}`));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function getActiveRunCompletion(agent: unknown): Promise<void> | undefined {
  return isRunCompletionAware(agent)
    ? agent.activeRunCompletionPromise
    : undefined;
}

interface ActiveStream {
  kind: "run" | "connect";
  input: RunAgentInput;
  finish: (content?: string) => void;
  emitToolCall: (toolName: string, toolCallId: string) => void;
  tornDown: Promise<void>;
}

/**
 * Concrete `AbstractAgent` subclass that uses `@ag-ui/client`'s real
 * `runAgent`, `connectAgent`, `onInitialize`, and `detachActiveRun` pipelines
 * while giving tests deterministic control over stream lifetime and tracking
 * peak concurrency across both `run()` and `connect()`.
 */
class ControllableAbstractAgent extends AbstractAgent {
  public activeStreams = 0;
  public maxConcurrentStreams = 0;
  public startedOrder: Array<{ kind: "run" | "connect"; runId: string }> = [];
  public streams: ActiveStream[] = [];
  private streamWaiters: Array<() => void> = [];

  constructor(options?: { agentId?: string; threadId?: string }) {
    super({
      agentId: options?.agentId ?? "test-agent",
      threadId: options?.threadId ?? "thread-1",
    });
  }

  override clone(): ControllableAbstractAgent {
    return new ControllableAbstractAgent({
      agentId: this.agentId,
      threadId: this.threadId,
    });
  }

  waitForStreamCount(count: number): Promise<void> {
    if (this.streams.length >= count) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const check = () => {
        if (this.streams.length >= count) {
          resolve();
        } else {
          this.streamWaiters.push(check);
        }
      };
      this.streamWaiters.push(check);
    });
  }

  private createStream(
    kind: "run" | "connect",
    input: RunAgentInput,
  ): Observable<BaseEvent> {
    return new Observable<BaseEvent>((subscriber) => {
      this.activeStreams += 1;
      this.maxConcurrentStreams = Math.max(
        this.maxConcurrentStreams,
        this.activeStreams,
      );
      this.startedOrder.push({ kind, runId: input.runId });

      const tornDown = deferred();
      const handle: ActiveStream = {
        kind,
        input,
        tornDown: tornDown.promise,
        finish: (content = `reply-${input.runId}`) => {
          subscriber.next({
            type: EventType.RUN_STARTED,
            threadId: input.threadId,
            runId: input.runId,
          });
          subscriber.next({
            type: EventType.TEXT_MESSAGE_START,
            messageId: `msg-${input.runId}`,
            role: "assistant",
          });
          subscriber.next({
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId: `msg-${input.runId}`,
            delta: content,
          });
          subscriber.next({
            type: EventType.TEXT_MESSAGE_END,
            messageId: `msg-${input.runId}`,
          });
          subscriber.next({
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
          });
          subscriber.complete();
        },
        emitToolCall: (toolName: string, toolCallId: string) => {
          subscriber.next({
            type: EventType.RUN_STARTED,
            threadId: input.threadId,
            runId: input.runId,
          });
          subscriber.next({
            type: EventType.TOOL_CALL_START,
            toolCallId,
            toolCallName: toolName,
          });
          subscriber.next({
            type: EventType.TOOL_CALL_ARGS,
            toolCallId,
            delta: "{}",
          });
          subscriber.next({
            type: EventType.TOOL_CALL_END,
            toolCallId,
          });
          subscriber.next({
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
          });
          subscriber.complete();
        },
      };

      this.streams.push(handle);
      const waiters = this.streamWaiters.splice(0);
      for (const wake of waiters) {
        wake();
      }

      return () => {
        this.activeStreams -= 1;
        tornDown.resolve();
      };
    });
  }

  override run(input: RunAgentInput): Observable<BaseEvent> {
    return this.createStream("run", input);
  }

  override connect(input: RunAgentInput): Observable<BaseEvent> {
    return this.createStream("connect", input);
  }
}

describe("CopilotKitCore serialization during AbstractAgent await onInitialize (#6937)", () => {
  it("serializes a second core.runAgent arriving during the first run's await onInitialize window", async () => {
    const core = new CopilotKitCore({});
    const agent = new ControllableAbstractAgent();
    core.addAgent__unsafe_dev_only({ id: "test-agent", agent });

    const initEntered = deferred();
    const releaseInit = deferred();
    let initCalls = 0;

    agent.subscribe({
      onRunInitialized: async () => {
        initCalls += 1;
        if (initCalls === 1) {
          initEntered.resolve();
          await releaseInit.promise;
        }
      },
    });

    const run1 = core.runAgent({ agent, runId: "run-1" });
    await initEntered.promise;

    // During await onInitialize, agent.isRunning is true and external
    // serialization guards (isRunCompletionAware) must see an active completion
    // promise rather than failing open on undefined.
    expect(agent.isRunning).toBe(true);
    expect(isRunCompletionAware(agent)).toBe(true);
    const provisionalCompletion = getActiveRunCompletion(agent);
    expect(provisionalCompletion).toBeInstanceOf(Promise);
    let provisionalResolved = false;
    void provisionalCompletion!.then(() => {
      provisionalResolved = true;
    });

    // Second run arrives while run 1 is still suspended in onInitialize.
    const run2 = core.runAgent({ agent, runId: "run-2" });

    // Let microtasks flush; run 2 must not jump ahead of run 1.
    await Promise.resolve();
    await Promise.resolve();
    expect(agent.streams).toHaveLength(0);
    expect(provisionalResolved).toBe(false);

    // Release run 1's onInitialize -> run 1 starts streaming; run 2 still waits.
    releaseInit.resolve();
    await agent.waitForStreamCount(1);
    await Promise.resolve();
    await Promise.resolve();

    expect(agent.streams).toHaveLength(1);
    expect(agent.streams[0]?.input.runId).toBe("run-1");
    expect(agent.maxConcurrentStreams).toBe(1);

    // Complete run 1 -> run 2 now starts and completes cleanly.
    agent.streams[0]!.finish("first-answer");
    await run1;
    await expect(provisionalCompletion).resolves.toBeUndefined();
    expect(provisionalResolved).toBe(true);

    await agent.waitForStreamCount(2);
    expect(agent.streams[1]?.input.runId).toBe("run-2");
    expect(agent.maxConcurrentStreams).toBe(1);

    agent.streams[1]!.finish("second-answer");
    await run2;

    expect(agent.maxConcurrentStreams).toBe(1);
    expect(agent.startedOrder).toEqual([
      { kind: "run", runId: "run-1" },
      { kind: "run", runId: "run-2" },
    ]);
    expect(agent.isRunning).toBe(false);
    expect(getActiveRunCompletion(agent)).toBeUndefined();
  });

  it("serializes three concurrent core.runAgent calls in strict FIFO order", async () => {
    const core = new CopilotKitCore({});
    const agent = new ControllableAbstractAgent();
    core.addAgent__unsafe_dev_only({ id: "test-agent", agent });

    const releaseInit1 = deferred();
    let initCalls = 0;
    agent.subscribe({
      onRunInitialized: async () => {
        initCalls += 1;
        if (initCalls === 1) {
          await releaseInit1.promise;
        }
      },
    });

    const run1 = core.runAgent({ agent, runId: "run-1" });
    const run2 = core.runAgent({ agent, runId: "run-2" });
    const run3 = core.runAgent({ agent, runId: "run-3" });

    releaseInit1.resolve();

    await agent.waitForStreamCount(1);
    expect(agent.streams[0]?.input.runId).toBe("run-1");
    agent.streams[0]!.finish();

    await agent.waitForStreamCount(2);
    expect(agent.streams[1]?.input.runId).toBe("run-2");
    agent.streams[1]!.finish();

    await agent.waitForStreamCount(3);
    expect(agent.streams[2]?.input.runId).toBe("run-3");
    agent.streams[2]!.finish();

    await Promise.all([run1, run2, run3]);

    expect(agent.maxConcurrentStreams).toBe(1);
    expect(agent.startedOrder).toEqual([
      { kind: "run", runId: "run-1" },
      { kind: "run", runId: "run-2" },
      { kind: "run", runId: "run-3" },
    ]);
  });

  it("does not block runs on a different agent while one agent is in onInitialize", async () => {
    const core = new CopilotKitCore({});
    const agentA = new ControllableAbstractAgent({
      agentId: "agent-a",
      threadId: "thread-a",
    });
    const agentB = new ControllableAbstractAgent({
      agentId: "agent-b",
      threadId: "thread-b",
    });
    core.addAgent__unsafe_dev_only({ id: "agent-a", agent: agentA });
    core.addAgent__unsafe_dev_only({ id: "agent-b", agent: agentB });

    const initAEntered = deferred();
    const releaseInitA = deferred();
    agentA.subscribe({
      onRunInitialized: async () => {
        initAEntered.resolve();
        await releaseInitA.promise;
      },
    });

    const runA = core.runAgent({ agent: agentA, runId: "run-a" });
    await initAEntered.promise;

    const runB = core.runAgent({ agent: agentB, runId: "run-b" });
    await agentB.waitForStreamCount(1);
    agentB.streams[0]!.finish("answer-b");
    await runB;

    expect(agentA.streams).toHaveLength(0);
    expect(agentB.startedOrder).toEqual([{ kind: "run", runId: "run-b" }]);

    releaseInitA.resolve();
    await agentA.waitForStreamCount(1);
    agentA.streams[0]!.finish("answer-a");
    await runA;

    expect(agentA.maxConcurrentStreams).toBe(1);
    expect(agentB.maxConcurrentStreams).toBe(1);
  });

  it("releases the run queue and provisional completion promise if onRunInitialized throws", async () => {
    const core = new CopilotKitCore({});
    const agent = new ControllableAbstractAgent();
    core.addAgent__unsafe_dev_only({ id: "test-agent", agent });

    const initEntered = deferred();
    const releaseInit = deferred();
    let initCalls = 0;

    agent.subscribe({
      onRunInitialized: async () => {
        initCalls += 1;
        if (initCalls === 1) {
          initEntered.resolve();
          await releaseInit.promise;
          throw new Error("init boom");
        }
      },
    });

    const run1 = core.runAgent({ agent, runId: "run-1" });
    await initEntered.promise;

    const run2 = core.runAgent({ agent, runId: "run-2" });
    releaseInit.resolve();

    // Run 1 catches the error (AbstractAgent logs subscriber errors in N() and
    // proceeds, or throws if TypeError) — either way run 2 must execute
    // sequentially after run 1 without hanging or overlapping.
    await agent.waitForStreamCount(1);
    agent.streams[0]!.finish();
    if (agent.streams.length < 2) {
      await agent.waitForStreamCount(2);
    }
    agent.streams[1]!.finish();
    await Promise.all([run1, run2]);

    expect(agent.maxConcurrentStreams).toBe(1);
    expect(agent.isRunning).toBe(false);
    expect(getActiveRunCompletion(agent)).toBeUndefined();
  });

  it("releases the run queue and provisional completion promise when onInitialize rejects outright", async () => {
    const core = new CopilotKitCore({});
    const agent = new ControllableAbstractAgent();
    core.addAgent__unsafe_dev_only({ id: "test-agent", agent });

    const initEntered = deferred();
    const releaseInit = deferred();
    let initCalls = 0;

    agent.subscribe({
      onRunInitialized: async () => {
        initCalls += 1;
        if (initCalls === 1) {
          initEntered.resolve();
          await releaseInit.promise;
          // AbstractAgent's subscriber runner rethrows TypeError in test mode,
          // aborting runAgent before AbstractAgent ever creates activeRunDetach$
          // or activeRunCompletionPromise.
          throw new TypeError("fatal init failure");
        }
      },
    });

    const run1 = core.runAgent({ agent, runId: "run-1" });
    await initEntered.promise;

    const provisionalCompletion = getActiveRunCompletion(agent);
    expect(provisionalCompletion).toBeInstanceOf(Promise);
    let provisionalResolved = false;
    void provisionalCompletion!.then(() => {
      provisionalResolved = true;
    });

    const run2 = core.runAgent({ agent, runId: "run-2" });
    await Promise.resolve();
    expect(provisionalResolved).toBe(false);
    releaseInit.resolve();

    // Run 1 failed during onInitialize without starting a stream; run 2 must
    // still run cleanly and not wedge on run 1's provisional completion promise.
    await run1;
    await expect(provisionalCompletion).resolves.toBeUndefined();
    expect(provisionalResolved).toBe(true);

    await agent.waitForStreamCount(1);
    expect(agent.streams[0]?.input.runId).toBe("run-2");
    agent.streams[0]!.finish("recovered-answer");
    await run2;

    expect(agent.maxConcurrentStreams).toBe(1);
    expect(agent.startedOrder).toEqual([{ kind: "run", runId: "run-2" }]);
    expect(agent.isRunning).toBe(false);
    expect(getActiveRunCompletion(agent)).toBeUndefined();
  });

  it("serializes a second core.runAgent arriving after the first run has already started streaming", async () => {
    const core = new CopilotKitCore({});
    const agent = new ControllableAbstractAgent();
    core.addAgent__unsafe_dev_only({ id: "test-agent", agent });

    const run1 = core.runAgent({ agent, runId: "run-1" });
    await agent.waitForStreamCount(1);

    // Run 2 arrives mid-stream: run 1 must finish rather than be pre-empted.
    const run2 = core.runAgent({ agent, runId: "run-2" });
    await Promise.resolve();
    await Promise.resolve();
    expect(agent.streams).toHaveLength(1);
    expect(agent.activeStreams).toBe(1);

    agent.streams[0]!.finish("first-complete");
    await agent.waitForStreamCount(2);
    agent.streams[1]!.finish("second-complete");
    await Promise.all([run1, run2]);

    expect(agent.maxConcurrentStreams).toBe(1);
    expect(agent.startedOrder).toEqual([
      { kind: "run", runId: "run-1" },
      { kind: "run", runId: "run-2" },
    ]);
  });

  it("prevents overlap when core.connectAgent arrives during core.runAgent's await onInitialize (including stopPropagation)", async () => {
    const core = new CopilotKitCore({});
    const agent = new ControllableAbstractAgent();
    core.addAgent__unsafe_dev_only({ id: "test-agent", agent });

    // Also simulate ProxiedCopilotRuntimeAgent.detachActiveRun(), which flips
    // isRunning = false synchronously before delegating to super.detachActiveRun().
    const superDetach = agent.detachActiveRun.bind(agent);
    agent.detachActiveRun = async () => {
      agent.isRunning = false;
      await superDetach();
    };

    const initEntered = deferred();
    const releaseInit = deferred();
    let initCalls = 0;
    agent.subscribe({
      onRunInitialized: async () => {
        initCalls += 1;
        if (initCalls === 1) {
          initEntered.resolve();
          await releaseInit.promise;
          return { stopPropagation: true } as unknown as void;
        }
        return undefined;
      },
    });

    const run1 = core.runAgent({ agent, runId: "run-1" });
    await initEntered.promise;

    const conn = core.connectAgent({ agent });
    await Promise.resolve();
    await Promise.resolve();

    // Connect must not start while run 1 is still initializing.
    expect(agent.streams).toHaveLength(0);

    releaseInit.resolve();

    await agent.waitForStreamCount(2);
    expect(agent.maxConcurrentStreams).toBe(1);
    expect(agent.streams[1]?.kind).toBe("connect");

    agent.streams[1]!.finish("replayed");
    await Promise.all([run1, conn]);

    expect(agent.maxConcurrentStreams).toBe(1);
    expect(agent.isRunning).toBe(false);
  });

  it("prevents overlap when core.runAgent arrives during AbstractAgent.connectAgent's await onInitialize", async () => {
    const core = new CopilotKitCore({});
    const agent = new ControllableAbstractAgent();
    core.addAgent__unsafe_dev_only({ id: "test-agent", agent });

    const initEntered = deferred();
    const releaseInit = deferred();
    let initCalls = 0;
    agent.subscribe({
      onRunInitialized: async () => {
        initCalls += 1;
        if (initCalls === 1) {
          initEntered.resolve();
          await releaseInit.promise;
        }
      },
    });

    const conn = core.connectAgent({ agent });
    await initEntered.promise;

    const run1 = core.runAgent({ agent, runId: "run-1" });
    await Promise.resolve();
    await Promise.resolve();

    // Run 1 must not start while connectAgent is still initializing.
    expect(agent.streams).toHaveLength(0);

    releaseInit.resolve();

    await agent.waitForStreamCount(2);
    expect(agent.maxConcurrentStreams).toBe(1);
    expect(agent.streams[1]?.kind).toBe("run");
    expect(agent.streams[1]?.input.runId).toBe("run-1");

    agent.streams[1]!.finish("run-answer");
    await Promise.all([conn, run1]);

    expect(agent.maxConcurrentStreams).toBe(1);
    expect(agent.isRunning).toBe(false);
  });

  it("prevents overlap when a second core.connectAgent arrives during AbstractAgent.connectAgent's await onInitialize", async () => {
    const core = new CopilotKitCore({});
    const agent = new ControllableAbstractAgent();
    core.addAgent__unsafe_dev_only({ id: "test-agent", agent });

    const initEntered = deferred();
    const releaseInit = deferred();
    let initCalls = 0;
    agent.subscribe({
      onRunInitialized: async () => {
        initCalls += 1;
        if (initCalls === 1) {
          initEntered.resolve();
          await releaseInit.promise;
        }
      },
    });

    const conn1 = core.connectAgent({ agent });
    await initEntered.promise;

    const conn2 = core.connectAgent({ agent });
    await Promise.resolve();
    await Promise.resolve();
    expect(agent.streams).toHaveLength(0);

    releaseInit.resolve();

    await agent.waitForStreamCount(2);
    expect(agent.maxConcurrentStreams).toBe(1);
    agent.streams[1]!.finish("replayed-2");
    await Promise.all([conn1, conn2]);

    expect(agent.maxConcurrentStreams).toBe(1);
    expect(agent.isRunning).toBe(false);
  });

  it("does not deadlock on recursive frontend-tool follow-up runs", async () => {
    const core = new CopilotKitCore({});
    const agent = new ControllableAbstractAgent();
    core.addAgent__unsafe_dev_only({ id: "test-agent", agent });
    core.addTool(
      createTool({
        name: "lookup",
        followUp: true,
        handler: async () => "lookup-result",
      }),
    );

    const runPromise = core.runAgent({ agent, runId: "run-with-tool" });

    await agent.waitForStreamCount(1);
    agent.streams[0]!.emitToolCall("lookup", "call-1");

    await agent.waitForStreamCount(2);
    agent.streams[1]!.finish("final-after-tool");
    await runPromise;

    expect(agent.maxConcurrentStreams).toBe(1);
    expect(agent.streams).toHaveLength(2);
  });

  it("cancels a queued run when agent.threadId switches before dispatch while allowing runs on the new thread", async () => {
    const core = new CopilotKitCore({});
    const agent = new ControllableAbstractAgent({ threadId: "thread-1" });
    core.addAgent__unsafe_dev_only({ id: "test-agent", agent });

    const run1 = core.runAgent({
      agent,
      runId: "run-1",
      forwardedProps: { origin: "thread-1" },
    });
    await agent.waitForStreamCount(1);

    // Queue a run for thread-1 while run-1 is still streaming.
    const staleQueuedRun = core.runAgent({
      agent,
      runId: "run-stale-thread-1",
      forwardedProps: { origin: "thread-1-stale" },
    });

    // Switch the same agent instance to thread-2 and queue a new run there.
    agent.threadId = "thread-2";
    const thread2Run = core.runAgent({
      agent,
      runId: "run-thread-2",
      forwardedProps: { origin: "thread-2" },
    });

    agent.streams[0]!.finish("answer-1");
    await expect(staleQueuedRun).resolves.toEqual({
      result: undefined,
      newMessages: [],
    });

    await agent.waitForStreamCount(2);
    expect(agent.streams[1]?.input.runId).toBe("run-thread-2");
    expect(agent.streams[1]?.input.threadId).toBe("thread-2");
    expect(agent.streams[1]?.input.forwardedProps).toMatchObject({
      origin: "thread-2",
    });
    agent.streams[1]!.finish("answer-2");

    await Promise.all([run1, thread2Run]);

    expect(agent.maxConcurrentStreams).toBe(1);
    expect(agent.startedOrder).toEqual([
      { kind: "run", runId: "run-1" },
      { kind: "run", runId: "run-thread-2" },
    ]);
  });

  it("releases the run slot before awaiting onError subscribers when an invocation rejects so a same-agent retry succeeds", async () => {
    const core = new CopilotKitCore({});
    const agent = new ControllableAbstractAgent();
    core.addAgent__unsafe_dev_only({ id: "test-agent", agent });

    let shouldFailInit = true;
    agent.subscribe({
      onRunInitialized: async () => {
        if (shouldFailInit) {
          shouldFailInit = false;
          throw new TypeError("transient init failure");
        }
      },
    });

    let retryResult: unknown;
    let errorCount = 0;
    core.subscribe({
      onError: async ({ copilotkit }) => {
        errorCount += 1;
        if (errorCount === 1) {
          retryResult = await copilotkit.runAgent({
            agent,
            runId: "retry-after-reject",
          });
        }
      },
    });

    const failingRun = core.runAgent({ agent, runId: "failing-run" });

    // The retry launched from onError must be able to acquire the slot and
    // start streaming while the outer failing run is still awaiting emitError.
    await agent.waitForStreamCount(1);
    expect(agent.streams[0]?.input.runId).toBe("retry-after-reject");
    agent.streams[0]!.finish("recovered-via-onError");

    await expect(failingRun).resolves.toEqual({
      result: undefined,
      newMessages: [],
    });

    expect(errorCount).toBe(1);
    expect(retryResult).toMatchObject({
      newMessages: expect.arrayContaining([
        expect.objectContaining({ content: "recovered-via-onError" }),
      ]),
    });
    expect(agent.maxConcurrentStreams).toBe(1);
    expect(agent.startedOrder).toEqual([
      { kind: "run", runId: "retry-after-reject" },
    ]);
    expect(agent.isRunning).toBe(false);
    expect(getActiveRunCompletion(agent)).toBeUndefined();
  });

  it("releases the run slot before awaiting onError subscribers when header resolution fails so a same-agent retry succeeds", async () => {
    let tokenExpired = true;
    const core = new CopilotKitCore({
      headers: async () => {
        if (tokenExpired) {
          throw new Error("token expired");
        }
        return { Authorization: "Bearer refreshed-token" };
      },
    });

    const streamStarted = deferred<RunAgentInput>();
    const releaseStream = deferred<string>();
    const startedRunIds: string[] = [];
    class ControllableHttpAgent extends HttpAgent {
      override run(input: RunAgentInput): Observable<BaseEvent> {
        return new Observable<BaseEvent>((subscriber) => {
          startedRunIds.push(input.runId);
          streamStarted.resolve(input);
          void releaseStream.promise.then((content) => {
            subscriber.next({
              type: EventType.RUN_STARTED,
              threadId: input.threadId,
              runId: input.runId,
            });
            subscriber.next({
              type: EventType.TEXT_MESSAGE_START,
              messageId: `msg-${input.runId}`,
              role: "assistant",
            });
            subscriber.next({
              type: EventType.TEXT_MESSAGE_CONTENT,
              messageId: `msg-${input.runId}`,
              delta: content,
            });
            subscriber.next({
              type: EventType.TEXT_MESSAGE_END,
              messageId: `msg-${input.runId}`,
            });
            subscriber.next({
              type: EventType.RUN_FINISHED,
              threadId: input.threadId,
              runId: input.runId,
            });
            subscriber.complete();
          });
        });
      }
    }

    const agent = new ControllableHttpAgent({
      url: "http://example.test/agent",
      agentId: "test-agent",
      threadId: "thread-1",
    });
    core.addAgent__unsafe_dev_only({ id: "test-agent", agent });

    let retryResult: unknown;
    let errorCount = 0;
    core.subscribe({
      onError: async ({ copilotkit }) => {
        errorCount += 1;
        if (errorCount === 1) {
          tokenExpired = false;
          retryResult = await copilotkit.runAgent({
            agent,
            runId: "retry-after-header-fail",
          });
        }
      },
    });

    const failingRun = core.runAgent({ agent, runId: "header-fail-run" });

    const startedInput = await streamStarted.promise;
    expect(startedInput.runId).toBe("retry-after-header-fail");
    expect(agent.headers).toMatchObject({
      Authorization: "Bearer refreshed-token",
    });
    releaseStream.resolve("recovered-after-header-refresh");

    await expect(failingRun).resolves.toEqual({
      result: undefined,
      newMessages: [],
    });

    expect(errorCount).toBe(1);
    expect(retryResult).toMatchObject({
      newMessages: expect.arrayContaining([
        expect.objectContaining({ content: "recovered-after-header-refresh" }),
      ]),
    });
    expect(startedRunIds).toEqual(["retry-after-header-fail"]);
    expect(agent.isRunning).toBe(false);
  });

  it("cancels already-queued runs on stopAgent while allowing runs submitted after Stop to start", async () => {
    const core = new CopilotKitCore({});
    const agent = new ControllableAbstractAgent();
    core.addAgent__unsafe_dev_only({ id: "test-agent", agent });

    const run1 = core.runAgent({ agent, runId: "run-1" });
    await agent.waitForStreamCount(1);

    // Queue run-2 before Stop.
    const queuedBeforeStop = core.runAgent({ agent, runId: "run-2-stopped" });

    // User clicks Stop while run-1 is streaming and run-2 is queued.
    core.stopAgent({ agent });

    // User immediately submits run-3 after Stop while run-1 is still settling.
    const submittedAfterStop = core.runAgent({ agent, runId: "run-3-fresh" });

    // Settle run-1 -> run-2 must be skipped and run-3 must run with a fresh controller.
    agent.streams[0]!.finish("stopped-partial");
    await expect(queuedBeforeStop).resolves.toEqual({
      result: undefined,
      newMessages: [],
    });

    await agent.waitForStreamCount(2);
    expect(agent.streams[1]?.input.runId).toBe("run-3-fresh");
    agent.streams[1]!.finish("fresh-after-stop");

    await Promise.all([run1, submittedAfterStop]);

    expect(agent.maxConcurrentStreams).toBe(1);
    expect(agent.startedOrder).toEqual([
      { kind: "run", runId: "run-1" },
      { kind: "run", runId: "run-3-fresh" },
    ]);
    expect(agent.isRunning).toBe(false);
  });

  it("preserves FIFO order for an independent core.runAgent submitted while onAgentRunStarted awaits unrelated async work", async () => {
    const core = new CopilotKitCore({});
    const agent = new ControllableAbstractAgent();
    core.addAgent__unsafe_dev_only({ id: "test-agent", agent });

    const startEntered = deferred();
    const releaseStart = deferred();
    let startCalls = 0;
    core.subscribe({
      onAgentRunStarted: async () => {
        startCalls += 1;
        if (startCalls === 1) {
          startEntered.resolve();
          await releaseStart.promise;
        }
      },
    });

    const runA = core.runAgent({ agent, runId: "run-a" });
    await startEntered.promise;

    // An independent submission arriving while run A's onAgentRunStarted
    // awaits unrelated work must NOT cut ahead of run A.
    const runB = core.runAgent({ agent, runId: "run-b" });
    await Promise.resolve();
    await Promise.resolve();
    expect(agent.streams).toHaveLength(0);

    releaseStart.resolve();

    await agent.waitForStreamCount(1);
    expect(agent.streams[0]?.input.runId).toBe("run-a");
    agent.streams[0]!.finish("answer-a");

    await agent.waitForStreamCount(2);
    expect(agent.streams[1]?.input.runId).toBe("run-b");
    agent.streams[1]!.finish("answer-b");

    await Promise.all([runA, runB]);

    expect(agent.maxConcurrentStreams).toBe(1);
    expect(agent.startedOrder).toEqual([
      { kind: "run", runId: "run-a" },
      { kind: "run", runId: "run-b" },
    ]);
    expect(agent.isRunning).toBe(false);
  });

  it("does not deadlock when an async onAgentRunStarted subscriber immediately awaits a reentrant same-agent core.runAgent", async () => {
    const core = new CopilotKitCore({});
    const agent = new ControllableAbstractAgent();
    core.addAgent__unsafe_dev_only({ id: "test-agent", agent });
    const originalAbortRun = agent.abortRun;

    let startNotifications = 0;
    let nestedResult: unknown;
    core.subscribe({
      onAgentRunStarted: async ({ copilotkit, agent: startedAgent }) => {
        startNotifications += 1;
        nestedResult = await copilotkit.runAgent({
          agent: startedAgent,
          runId: "immediate-nested",
        });
      },
    });

    const outerRun = core.runAgent({ agent, runId: "outer-immediate" });

    await agent.waitForStreamCount(1);
    expect(agent.streams[0]?.input.runId).toBe("immediate-nested");
    agent.streams[0]!.finish("nested-ok");

    await agent.waitForStreamCount(2);
    expect(agent.streams[1]?.input.runId).toBe("outer-immediate");
    agent.streams[1]!.finish("outer-ok");

    await outerRun;

    expect(startNotifications).toBe(1);
    expect(nestedResult).toMatchObject({
      newMessages: expect.arrayContaining([
        expect.objectContaining({ content: "nested-ok" }),
      ]),
    });
    expect(agent.maxConcurrentStreams).toBe(1);
    expect(agent.startedOrder).toEqual([
      { kind: "run", runId: "immediate-nested" },
      { kind: "run", runId: "outer-immediate" },
    ]);
    expect(agent.isRunning).toBe(false);
    expect(agent.abortRun).toBe(originalAbortRun);
  });

  it("prevents overlap when a run and a second connect both wait on an initializing connect", async () => {
    const core = new CopilotKitCore({});
    const agent = new ControllableAbstractAgent();
    core.addAgent__unsafe_dev_only({ id: "test-agent", agent });

    const init1Entered = deferred();
    const releaseInit1 = deferred();
    const init2Entered = deferred();
    const releaseInit2 = deferred();
    let initCalls = 0;

    agent.subscribe({
      onRunInitialized: async () => {
        initCalls += 1;
        if (initCalls === 1) {
          init1Entered.resolve();
          await releaseInit1.promise;
        } else if (initCalls === 2) {
          init2Entered.resolve();
          await releaseInit2.promise;
        }
      },
    });

    // 1. Connect A starts and suspends inside await onInitialize.
    const connA = core.connectAgent({ agent });
    await init1Entered.promise;

    // 2. Run B waits on Connect A.
    const runB = core.runAgent({ agent, runId: "run-b" });
    await Promise.resolve();

    // 3. Connect C starts, supersedes connection generation, and also waits on Connect A.
    const connC = core.connectAgent({ agent });
    await Promise.resolve();
    await Promise.resolve();
    expect(agent.streams).toHaveLength(0);

    // 4. Release Connect A -> whichever of B or C wins next suspends in init2.
    releaseInit1.resolve();
    await init2Entered.promise;
    await Promise.resolve();
    await Promise.resolve();

    // The losing waiter must re-check _activePipelines and wait for init2
    // instead of dispatching concurrently and overwriting _activePipelines.
    expect(agent.maxConcurrentStreams).toBe(1);
    expect(agent.streams.length).toBeLessThanOrEqual(1);

    // 5. Release init2 -> the pipeline detaches cleanly and the last winner finishes.
    releaseInit2.resolve();
    await agent.waitForStreamCount(3);
    expect(agent.maxConcurrentStreams).toBe(1);

    agent.streams[agent.streams.length - 1]!.finish("final-stream");
    await Promise.all([connA, runB, connC]);

    expect(agent.maxConcurrentStreams).toBe(1);
    expect(agent.isRunning).toBe(false);
  });

  it("re-checks _activePipelines in both runAgent and connectAgent when both resume at their pre-invoke loops", async () => {
    const core = new CopilotKitCore({});
    const agent = new ControllableAbstractAgent();
    core.addAgent__unsafe_dev_only({ id: "test-agent", agent });

    const runStartEntered = deferred();
    const releaseRunStart = deferred();
    const connectCStartEntered = deferred();
    let startHookCalls = 0;

    core.subscribe({
      onAgentRunStarted: async () => {
        startHookCalls += 1;
        if (startHookCalls === 1) {
          runStartEntered.resolve();
          await releaseRunStart.promise;
        } else if (startHookCalls === 2) {
          // Connect A passes straight through to onInitialize.
        } else if (startHookCalls === 3) {
          connectCStartEntered.resolve();
        }
      },
    });

    const initAEntered = deferred();
    const releaseInitA = deferred();
    const initSecondEntered = deferred();
    const releaseInitSecond = deferred();
    let initCalls = 0;
    agent.subscribe({
      onRunInitialized: async () => {
        initCalls += 1;
        if (initCalls === 1) {
          initAEntered.resolve();
          await releaseInitA.promise;
        } else if (initCalls === 2) {
          initSecondEntered.resolve();
          await releaseInitSecond.promise;
        }
      },
    });

    // Run B pauses in onAgentRunStarted (already past its initial detach).
    const runB = core.runAgent({ agent, runId: "run-b" });
    await runStartEntered.promise;

    // Connect A starts and suspends in onInitialize.
    const connA = core.connectAgent({ agent });
    await initAEntered.promise;

    // Release Run B from onAgentRunStarted -> it waits on Connect A in its pre-invoke loop.
    releaseRunStart.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Connect C arrives and waits on Connect A too.
    const connC = core.connectAgent({ agent });
    await Promise.resolve();
    await Promise.resolve();

    // Release Connect A -> Run B wins next and suspends in initSecond while
    // Connect C advances past onAgentRunStarted into its pre-invoke loop.
    releaseInitA.resolve();
    await Promise.all([
      initSecondEntered.promise,
      connectCStartEntered.promise,
    ]);
    await Promise.resolve();
    await Promise.resolve();

    expect(agent.maxConcurrentStreams).toBe(1);
    expect(agent.streams.length).toBeLessThanOrEqual(1);

    releaseInitSecond.resolve();
    await agent.waitForStreamCount(3);
    expect(agent.maxConcurrentStreams).toBe(1);

    agent.streams[agent.streams.length - 1]!.finish("done");
    await Promise.all([runB, connA, connC]);

    expect(agent.maxConcurrentStreams).toBe(1);
    expect(agent.isRunning).toBe(false);
  });

  it("releases a queued slot when a prior run finished and went idle on an uncompleted observable", async () => {
    const core = new CopilotKitCore({});

    // Mirrors long-lived Subject-backed agents (e.g. MCP app proxy mocks)
    // whose observable emits RUN_FINISHED and flips isRunning = false without
    // completing the observable, and whose detachActiveRun() is a no-op.
    let runCalls = 0;
    const stream1Idle = deferred<void>();
    const stream2Started = deferred<string>();
    class OpenSubjectAgent extends AbstractAgent {
      override async detachActiveRun(): Promise<void> {}

      override run(input: RunAgentInput): Observable<BaseEvent> {
        runCalls += 1;
        const callIndex = runCalls;
        return new Observable<BaseEvent>((subscriber) => {
          if (callIndex === 1) {
            subscriber.next({
              type: EventType.RUN_STARTED,
              threadId: input.threadId,
              runId: input.runId,
            });
            subscriber.next({
              type: EventType.RUN_FINISHED,
              threadId: input.threadId,
              runId: input.runId,
            });
            this.isRunning = false;
            stream1Idle.resolve();
            // Deliberately keep subscriber open without calling complete().
            return;
          }
          stream2Started.resolve(input.runId);
          subscriber.next({
            type: EventType.RUN_STARTED,
            threadId: input.threadId,
            runId: input.runId,
          });
          subscriber.next({
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
          });
          subscriber.complete();
        });
      }
    }

    const agent = new OpenSubjectAgent({
      agentId: "open-subject-agent",
      threadId: "thread-1",
    });
    core.addAgent__unsafe_dev_only({ id: "open-subject-agent", agent });

    void core.runAgent({ agent, runId: "run-1-open" });
    await stream1Idle.promise;
    expect(runCalls).toBe(1);
    expect(agent.isRunning).toBe(false);

    const run2 = core.runAgent({ agent, runId: "run-2-followup" });
    await expect(stream2Started.promise).resolves.toBe("run-2-followup");
    await run2;
    expect(runCalls).toBe(2);
    expect(agent.isRunning).toBe(false);
  });

  it("wakes an already-queued run when an active predecessor goes idle without completing its observable", async () => {
    const core = new CopilotKitCore({});

    let finishRun1WithoutCompleting!: () => void;
    const run1Started = deferred<void>();
    const startedRunIds: string[] = [];

    class OpenActiveThenIdleAgent extends AbstractAgent {
      override async detachActiveRun(): Promise<void> {}

      override run(input: RunAgentInput): Observable<BaseEvent> {
        startedRunIds.push(input.runId);
        const isFirst = startedRunIds.length === 1;
        return new Observable<BaseEvent>((subscriber) => {
          subscriber.next({
            type: EventType.RUN_STARTED,
            threadId: input.threadId,
            runId: input.runId,
          });
          if (isFirst) {
            run1Started.resolve();
            finishRun1WithoutCompleting = () => {
              this.isRunning = false;
              subscriber.next({
                type: EventType.RUN_FINISHED,
                threadId: input.threadId,
                runId: input.runId,
              });
              // Deliberately leave observable open without calling complete().
            };
            return;
          }
          subscriber.next({
            type: EventType.TEXT_MESSAGE_START,
            messageId: `msg-${input.runId}`,
            role: "assistant",
          });
          subscriber.next({
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId: `msg-${input.runId}`,
            delta: `reply-${input.runId}`,
          });
          subscriber.next({
            type: EventType.TEXT_MESSAGE_END,
            messageId: `msg-${input.runId}`,
          });
          subscriber.next({
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
          });
          subscriber.complete();
        });
      }
    }

    const agent = new OpenActiveThenIdleAgent({
      agentId: "open-active-idle-agent",
      threadId: "thread-1",
    });
    core.addAgent__unsafe_dev_only({ id: "open-active-idle-agent", agent });

    // Run 1 starts and stays actively running.
    void core.runAgent({ agent, runId: "run-1-active" });
    await run1Started.promise;
    expect(agent.isRunning).toBe(true);

    // Run 2 and Run 3 queue WHILE run 1 is still active.
    const run2 = core.runAgent({ agent, runId: "run-2-queued" });
    const run3 = core.runAgent({ agent, runId: "run-3-queued" });
    await Promise.resolve();
    await Promise.resolve();
    expect(startedRunIds).toEqual(["run-1-active"]);

    // Run 1 now emits RUN_FINISHED and becomes idle without completing its observable.
    // Queued waiters must wake and execute in strict FIFO order.
    finishRun1WithoutCompleting();
    await Promise.all([run2, run3]);

    expect(startedRunIds).toEqual([
      "run-1-active",
      "run-2-queued",
      "run-3-queued",
    ]);
    expect(agent.isRunning).toBe(false);
  });

  it("retries detach when replacement resumes after onInitialize finishes but before activeRunDetach$ is published", async () => {
    const core = new CopilotKitCore({});

    const initEntered = deferred();
    let resolveRawInit!: () => void;
    let initCalls = 0;

    // Override onInitialize without an extra async wrapper so resolving the
    // raw promise and releaseFirstDetach in the same turn deterministically
    // schedules:
    //   1. wrappedOnInitialize's continuation (marks initialized = true and
    //      enqueues AbstractAgent.runAgent's continuation)
    //   2. detachTrackedPipeline's continuation (enters waitForDetachOrSettle
    //      with initialized === true while activeRunDetach$ is still undefined)
    //   3. AbstractAgent.runAgent's continuation (publishes activeRunDetach$)
    class PostInitGapAgent extends ControllableAbstractAgent {
      override onInitialize(
        input: RunAgentInput,
        subscribers: AgentSubscriber[],
      ): Promise<void> {
        initCalls += 1;
        if (initCalls === 1) {
          return new Promise<void>((resolve, reject) => {
            super.onInitialize(input, subscribers).then(() => {
              initEntered.resolve();
              resolveRawInit = resolve;
            }, reject);
          });
        }
        return super.onInitialize(input, subscribers);
      }
    }

    const agent = new PostInitGapAgent();
    core.addAgent__unsafe_dev_only({ id: "test-agent", agent });

    let activeRunDetachValue: unknown = undefined;
    let firstPublishObserved = false;
    let trackingRetryReads = false;
    const readsBeforeFirstPublish: unknown[] = [];
    Object.defineProperty(agent, "activeRunDetach$", {
      configurable: true,
      enumerable: true,
      get: () => {
        if (trackingRetryReads && !firstPublishObserved) {
          readsBeforeFirstPublish.push(activeRunDetachValue);
        }
        return activeRunDetachValue;
      },
      set: (value: unknown) => {
        activeRunDetachValue = value;
        if (value !== undefined && !firstPublishObserved) {
          firstPublishObserved = true;
        }
      },
    });

    const run1 = core.runAgent({ agent, runId: "run-1" });
    await initEntered.promise;

    const originalDetach = agent.detachActiveRun.bind(agent);
    let connDetachCalls = 0;
    const firstDetachEntered = deferred();
    const releaseFirstDetach = deferred();
    // Return releaseFirstDetach.promise directly (no extra async wrapper) so
    // detachTrackedPipeline's continuation runs immediately after
    // wrappedOnInitialize marks initialized = true and BEFORE runAgent
    // publishes activeRunDetach$.
    agent.detachActiveRun = () => {
      connDetachCalls += 1;
      if (connDetachCalls === 1) {
        void originalDetach();
        firstDetachEntered.resolve();
        return releaseFirstDetach.promise;
      }
      return originalDetach();
    };

    const conn = core.connectAgent({ agent });
    await firstDetachEntered.promise;

    expect(firstPublishObserved).toBe(false);
    trackingRetryReads = true;
    resolveRawInit();
    releaseFirstDetach.resolve();

    await withTimeout(
      agent.waitForStreamCount(2),
      500,
      "connectAgent should retry detach after post-init gap",
    );
    // Because `(!initialized || agentInternals.activeRunDetach$ === undefined)`
    // short-circuits when `initialized === false`, reading `activeRunDetach$`
    // as `undefined` before its first publication proves `initialized` was
    // already `true` while `activeRunDetach$` was still absent at the retry
    // decision point.
    expect(readsBeforeFirstPublish.length).toBeGreaterThan(0);
    expect(readsBeforeFirstPublish[0]).toBeUndefined();
    expect(connDetachCalls).toBeGreaterThanOrEqual(2);
    expect(agent.maxConcurrentStreams).toBe(1);
    expect(agent.streams[1]?.kind).toBe("connect");
    agent.streams[1]!.finish("replayed-after-retry");

    await Promise.all([run1, conn]);
    expect(agent.maxConcurrentStreams).toBe(1);
    expect(agent.isRunning).toBe(false);
  });

  it("rejects synchronous same-agent core.runAgent reentry from onRunInitialized without deadlocking the outer run", async () => {
    const core = new CopilotKitCore({});
    const agent = new ControllableAbstractAgent();
    core.addAgent__unsafe_dev_only({ id: "test-agent", agent });

    let reentryError: unknown;
    agent.subscribe({
      onRunInitialized: async () => {
        try {
          await core.runAgent({ agent, runId: "reentrant-run" });
        } catch (error) {
          reentryError = error;
        }
      },
    });

    const outerRun = core.runAgent({ agent, runId: "outer-run" });
    await agent.waitForStreamCount(1);
    expect(agent.streams[0]?.input.runId).toBe("outer-run");
    agent.streams[0]!.finish("outer-completed");
    await outerRun;

    expect(reentryError).toBeInstanceOf(Error);
    expect((reentryError as Error).message).toMatch(/onRunInitialized/);
    expect(agent.maxConcurrentStreams).toBe(1);
    expect(agent.startedOrder).toEqual([{ kind: "run", runId: "outer-run" }]);
    expect(agent.isRunning).toBe(false);
  });

  it("rejects synchronous same-agent core.connectAgent reentry from onRunInitialized without deadlocking the outer run", async () => {
    const core = new CopilotKitCore({});
    const agent = new ControllableAbstractAgent();
    core.addAgent__unsafe_dev_only({ id: "test-agent", agent });

    let reentryError: unknown;
    agent.subscribe({
      onRunInitialized: async () => {
        try {
          await core.connectAgent({ agent });
        } catch (error) {
          reentryError = error;
        }
      },
    });

    const outerRun = core.runAgent({ agent, runId: "outer-run" });
    await agent.waitForStreamCount(1);
    expect(agent.streams[0]?.input.runId).toBe("outer-run");
    agent.streams[0]!.finish("outer-completed");
    await outerRun;

    expect(reentryError).toBeInstanceOf(Error);
    expect((reentryError as Error).message).toMatch(/onRunInitialized/);
    expect(agent.maxConcurrentStreams).toBe(1);
    expect(agent.startedOrder).toEqual([{ kind: "run", runId: "outer-run" }]);
    expect(agent.isRunning).toBe(false);
  });

  it.runIf(hasAsyncContextStorage)(
    "rejects post-await same-agent core.runAgent reentry from onRunInitialized without deadlocking",
    async () => {
      const core = new CopilotKitCore({});
      const agent = new ControllableAbstractAgent();
      core.addAgent__unsafe_dev_only({ id: "test-agent", agent });

      let reentryError: unknown;
      agent.subscribe({
        onRunInitialized: async () => {
          await Promise.resolve();
          try {
            await core.runAgent({ agent, runId: "after-await-reentrant-run" });
          } catch (error) {
            reentryError = error;
          }
        },
      });

      const outerRun = core.runAgent({ agent, runId: "outer-run" });
      await withTimeout(
        agent.waitForStreamCount(1),
        500,
        "outer run should not deadlock on post-await runAgent reentry from onRunInitialized",
      );
      expect(agent.streams[0]?.input.runId).toBe("outer-run");
      agent.streams[0]!.finish("outer-completed");
      await withTimeout(outerRun, 500, "outerRun settlement");

      expect(reentryError).toBeInstanceOf(Error);
      expect((reentryError as Error).message).toMatch(/onRunInitialized/);
      expect(agent.maxConcurrentStreams).toBe(1);
      expect(agent.startedOrder).toEqual([{ kind: "run", runId: "outer-run" }]);
      expect(agent.isRunning).toBe(false);
    },
  );

  it.runIf(hasAsyncContextStorage)(
    "rejects post-await same-agent core.connectAgent reentry from onRunInitialized without deadlocking",
    async () => {
      const core = new CopilotKitCore({});
      const agent = new ControllableAbstractAgent();
      core.addAgent__unsafe_dev_only({ id: "test-agent", agent });

      let reentryError: unknown;
      agent.subscribe({
        onRunInitialized: async () => {
          await Promise.resolve();
          try {
            await core.connectAgent({ agent });
          } catch (error) {
            reentryError = error;
          }
        },
      });

      const outerRun = core.runAgent({ agent, runId: "outer-run" });
      await withTimeout(
        agent.waitForStreamCount(1),
        500,
        "outer run should not deadlock on post-await connectAgent reentry from onRunInitialized",
      );
      expect(agent.streams[0]?.input.runId).toBe("outer-run");
      agent.streams[0]!.finish("outer-completed");
      await withTimeout(outerRun, 500, "outerRun settlement");

      expect(reentryError).toBeInstanceOf(Error);
      expect((reentryError as Error).message).toMatch(/onRunInitialized/);
      expect(agent.maxConcurrentStreams).toBe(1);
      expect(agent.startedOrder).toEqual([{ kind: "run", runId: "outer-run" }]);
      expect(agent.isRunning).toBe(false);
    },
  );

  it.runIf(hasAsyncContextStorage)(
    "does not deadlock when onAgentRunStarted awaits before reentering core.runAgent for the same agent",
    async () => {
      const core = new CopilotKitCore({});
      const agent = new ControllableAbstractAgent();
      core.addAgent__unsafe_dev_only({ id: "test-agent", agent });
      const originalAbortRun = agent.abortRun;

      let startNotifications = 0;
      let nestedResult: unknown;
      core.subscribe({
        onAgentRunStarted: async ({ copilotkit, agent: startedAgent }) => {
          startNotifications += 1;
          await Promise.resolve();
          nestedResult = await copilotkit.runAgent({
            agent: startedAgent,
            runId: "after-await-nested",
          });
        },
      });

      const outerRun = core.runAgent({ agent, runId: "outer-after-await" });

      await withTimeout(
        agent.waitForStreamCount(1),
        500,
        "nested run after await in onAgentRunStarted should start without deadlocking",
      );
      expect(agent.streams[0]?.input.runId).toBe("after-await-nested");
      agent.streams[0]!.finish("nested-after-await-ok");

      await withTimeout(
        agent.waitForStreamCount(2),
        500,
        "outer run should resume after nested run completes",
      );
      expect(agent.streams[1]?.input.runId).toBe("outer-after-await");
      agent.streams[1]!.finish("outer-after-await-ok");

      await withTimeout(outerRun, 500, "outerRun completion");

      expect(startNotifications).toBe(1);
      expect(nestedResult).toMatchObject({
        newMessages: expect.arrayContaining([
          expect.objectContaining({ content: "nested-after-await-ok" }),
        ]),
      });
      expect(agent.maxConcurrentStreams).toBe(1);
      expect(agent.startedOrder).toEqual([
        { kind: "run", runId: "after-await-nested" },
        { kind: "run", runId: "outer-after-await" },
      ]);
      expect(agent.isRunning).toBe(false);
      expect(agent.abortRun).toBe(originalAbortRun);
    },
  );

  it("detaches a newer replacement pipeline when the pipeline targeted by detachActiveRun changes during the await", async () => {
    const core = new CopilotKitCore({});
    const agent = new ControllableAbstractAgent();
    core.addAgent__unsafe_dev_only({ id: "test-agent", agent });

    const initAEntered = deferred();
    const releaseInitA = deferred();
    let initCalls = 0;
    agent.subscribe({
      onRunInitialized: async () => {
        initCalls += 1;
        if (initCalls === 1) {
          initAEntered.resolve();
          await releaseInitA.promise;
        }
      },
    });

    // 1. Connect A suspends inside onInitialize (activeRunDetach$ unpublished).
    const connA = core.connectAgent({ agent });
    await initAEntered.promise;

    // 2. Run R enters detachTrackedPipeline targeting Connect A; its first
    // detachActiveRun misses A's unpublished handle and pauses.
    const originalDetach = agent.detachActiveRun.bind(agent);
    let detachCalls = 0;
    const runRFirstDetachPaused = deferred();
    const releaseRunRFirstDetach = deferred();
    agent.detachActiveRun = async () => {
      detachCalls += 1;
      if (detachCalls === 1) {
        await originalDetach();
        runRFirstDetachPaused.resolve();
        await releaseRunRFirstDetach.promise;
        return;
      }
      await originalDetach();
    };

    const runR = core.runAgent({ agent, runId: "run-r" });
    await runRFirstDetachPaused.promise;

    // 3. While Run R is still paused, Connect B arrives, detaches A once A
    // finishes init, and starts a live stream that stays open indefinitely.
    const connB = core.connectAgent({ agent });
    await Promise.resolve();
    releaseInitA.resolve();

    await withTimeout(
      agent.waitForStreamCount(2),
      500,
      "Connect B should detach Connect A and start streaming",
    );
    expect(agent.streams[1]?.kind).toBe("connect");
    expect(agent.isRunning).toBe(true);

    // 4. Resume Run R's paused detach. Run R must NOT wait indefinitely on
    // Connect B without detaching it; it must return to its guarded recheck,
    // detach Connect B, and start Run R.
    releaseRunRFirstDetach.resolve();

    await withTimeout(
      agent.waitForStreamCount(3),
      500,
      "Run R should recheck and detach Connect B instead of waiting on B indefinitely",
    );
    expect(agent.maxConcurrentStreams).toBe(1);
    expect(agent.streams[2]?.kind).toBe("run");
    expect(agent.streams[2]?.input.runId).toBe("run-r");

    agent.streams[2]!.finish("run-r-done");
    await withTimeout(
      Promise.all([connA, connB, runR]),
      500,
      "all pipelines settle",
    );
    expect(agent.maxConcurrentStreams).toBe(1);
    expect(agent.isRunning).toBe(false);
  });

  it("wakes an already-queued run when an open-observable predecessor goes idle even if an onRunFinishedEvent subscriber returns stopPropagation", async () => {
    const core = new CopilotKitCore({});

    let finishRun1WithoutCompleting!: () => void;
    let completeRun1Source!: () => void;
    const run1Started = deferred<void>();
    const startedRunIds: string[] = [];

    class DetachableOpenStreamAgent extends AbstractAgent {
      override run(input: RunAgentInput): Observable<BaseEvent> {
        startedRunIds.push(input.runId);
        const isFirst = startedRunIds.length === 1;
        return new Observable<BaseEvent>((subscriber) => {
          subscriber.next({
            type: EventType.RUN_STARTED,
            threadId: input.threadId,
            runId: input.runId,
          });
          if (isFirst) {
            run1Started.resolve();
            finishRun1WithoutCompleting = () => {
              this.isRunning = false;
              subscriber.next({
                type: EventType.RUN_FINISHED,
                threadId: input.threadId,
                runId: input.runId,
              });
            };
            completeRun1Source = () => {
              subscriber.complete();
            };
            return;
          }
          subscriber.next({
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
          });
          subscriber.complete();
        });
      }
    }

    const agent = new DetachableOpenStreamAgent({
      agentId: "stop-prop-open-agent",
      threadId: "thread-1",
    });
    core.addAgent__unsafe_dev_only({ id: "stop-prop-open-agent", agent });

    const subscriberOrder: string[] = [];
    agent.subscribe({
      onRunFinishedEvent: () => {
        subscriberOrder.push("app-first");
        return { stopPropagation: true };
      },
    });
    agent.subscribe({
      onRunFinishedEvent: () => {
        subscriberOrder.push("app-second-should-not-run");
      },
    });

    const run1 = core.runAgent({ agent, runId: "run-1-open" });
    await run1Started.promise;

    const run2 = core.runAgent({ agent, runId: "run-2-queued" });
    await Promise.resolve();
    await Promise.resolve();
    expect(startedRunIds).toEqual(["run-1-open"]);

    // Run 1 emits RUN_FINISHED (intercepted by stopPropagation) and goes idle
    // without completing its source observable.
    finishRun1WithoutCompleting();

    await withTimeout(
      Promise.all([run1, run2]),
      500,
      "queued run should wake even when onRunFinishedEvent returns stopPropagation",
    );
    completeRun1Source();

    expect(startedRunIds).toEqual(["run-1-open", "run-2-queued"]);
    // Existing application subscriber order and stopPropagation semantics are preserved.
    expect(subscriberOrder).toEqual(["app-first", "app-first"]);
    expect(agent.isRunning).toBe(false);
  });

  it("retires an idle open-observable predecessor before the successor publishes handles so late predecessor completion cannot clobber the successor", async () => {
    const core = new CopilotKitCore({});

    let finishRun1WithoutCompleting!: () => void;
    let completeRun1Source!: () => void;
    let finishRun2!: () => void;
    const run1Started = deferred<void>();
    const run2Started = deferred<void>();
    const startedRunIds: string[] = [];

    class LateCompletingNoOpDetachAgent extends AbstractAgent {
      override async detachActiveRun(): Promise<void> {}

      override run(input: RunAgentInput): Observable<BaseEvent> {
        startedRunIds.push(input.runId);
        const isFirst = startedRunIds.length === 1;
        return new Observable<BaseEvent>((subscriber) => {
          subscriber.next({
            type: EventType.RUN_STARTED,
            threadId: input.threadId,
            runId: input.runId,
          });
          if (isFirst) {
            run1Started.resolve();
            finishRun1WithoutCompleting = () => {
              this.isRunning = false;
              subscriber.next({
                type: EventType.RUN_FINISHED,
                threadId: input.threadId,
                runId: input.runId,
              });
            };
            completeRun1Source = () => {
              subscriber.complete();
            };
            return;
          }
          run2Started.resolve();
          finishRun2 = () => {
            subscriber.next({
              type: EventType.RUN_FINISHED,
              threadId: input.threadId,
              runId: input.runId,
            });
            subscriber.complete();
          };
        });
      }
    }

    const agent = new LateCompletingNoOpDetachAgent({
      agentId: "late-complete-agent",
      threadId: "thread-1",
    });
    core.addAgent__unsafe_dev_only({ id: "late-complete-agent", agent });

    const run1 = core.runAgent({ agent, runId: "run-1-open" });
    await run1Started.promise;

    const run2 = core.runAgent({ agent, runId: "run-2-successor" });
    await Promise.resolve();
    await Promise.resolve();
    expect(startedRunIds).toEqual(["run-1-open"]);

    finishRun1WithoutCompleting();
    await withTimeout(run2Started.promise, 500, "run 2 should start");

    const agentInternals = agent as unknown as {
      activeRunDetach$?: unknown;
      activeRunCompletionPromise?: Promise<void>;
    };
    const run2DetachHandle = agentInternals.activeRunDetach$;
    const run2CompletionHandle = agentInternals.activeRunCompletionPromise;
    expect(agent.isRunning).toBe(true);
    expect(run2DetachHandle).toBeDefined();
    expect(run2CompletionHandle).toBeDefined();

    // Now complete Run 1's source observable while Run 2 is actively streaming.
    // Because Run 1 was retired before Run 2 published handles, Run 1's late
    // completion must NOT run AbstractAgent's finalize() on top of Run 2.
    completeRun1Source();
    await Promise.resolve();
    await Promise.resolve();

    expect(agent.isRunning).toBe(true);
    expect(agentInternals.activeRunDetach$).toBe(run2DetachHandle);
    expect(agentInternals.activeRunCompletionPromise).toBe(
      run2CompletionHandle,
    );

    finishRun2();
    await withTimeout(Promise.all([run1, run2]), 500, "both runs settle");
    expect(agent.isRunning).toBe(false);
    expect(agentInternals.activeRunDetach$).toBeUndefined();
  });

  it("does not start a queued successor over an unsettled predecessor whose detach is genuinely non-functional", async () => {
    const core = new CopilotKitCore({});

    let finishRun1WithoutCompleting!: () => void;
    let completeRun1Source!: () => void;
    let finishRun2!: () => void;
    const run1Started = deferred<void>();
    const run2Started = deferred<void>();
    const startedRunIds: string[] = [];

    // Simulates a custom agent whose detachActiveRun is a no-op AND whose
    // activeRunDetach$ handle cannot retire the pipeline (cleared after start).
    class TrulyNonDetachableAgent extends AbstractAgent {
      override async detachActiveRun(): Promise<void> {}

      override run(input: RunAgentInput): Observable<BaseEvent> {
        startedRunIds.push(input.runId);
        const isFirst = startedRunIds.length === 1;
        return new Observable<BaseEvent>((subscriber) => {
          subscriber.next({
            type: EventType.RUN_STARTED,
            threadId: input.threadId,
            runId: input.runId,
          });
          if (isFirst) {
            // Remove the detach handle so no detach mechanism can retire Run 1
            // until its source observable genuinely completes.
            (
              this as unknown as { activeRunDetach$?: unknown }
            ).activeRunDetach$ = undefined;
            run1Started.resolve();
            finishRun1WithoutCompleting = () => {
              this.isRunning = false;
              subscriber.next({
                type: EventType.RUN_FINISHED,
                threadId: input.threadId,
                runId: input.runId,
              });
            };
            completeRun1Source = () => {
              subscriber.complete();
            };
            return;
          }
          run2Started.resolve();
          finishRun2 = () => {
            subscriber.next({
              type: EventType.RUN_FINISHED,
              threadId: input.threadId,
              runId: input.runId,
            });
            subscriber.complete();
          };
        });
      }
    }

    const agent = new TrulyNonDetachableAgent({
      agentId: "non-detachable-agent",
      threadId: "thread-1",
    });
    core.addAgent__unsafe_dev_only({ id: "non-detachable-agent", agent });

    const run1 = core.runAgent({ agent, runId: "run-1-undetachable" });
    await run1Started.promise;

    const run2 = core.runAgent({ agent, runId: "run-2-queued" });
    finishRun1WithoutCompleting();
    await new Promise((r) => setTimeout(r, 30));

    // Run 1 could not be retired, so Run 2 must wait until Run 1 settles.
    expect(startedRunIds).toEqual(["run-1-undetachable"]);

    // Once Run 1 actually completes and finalizes, Run 2 starts with intact handles.
    completeRun1Source();
    await withTimeout(
      run2Started.promise,
      500,
      "run 2 should start once non-detachable run 1 settles",
    );
    const agentInternals = agent as unknown as { activeRunDetach$?: unknown };
    expect(agent.isRunning).toBe(true);
    expect(agentInternals.activeRunDetach$).toBeDefined();

    finishRun2();
    await withTimeout(Promise.all([run1, run2]), 500, "both runs settle");
    expect(startedRunIds).toEqual(["run-1-undetachable", "run-2-queued"]);
    expect(agent.isRunning).toBe(false);
  });

  it("allows deferred same-agent queueMicrotask and cross-agent runs from onRunInitialized without false reentry rejection", async () => {
    const core = new CopilotKitCore({});
    const agentA = new ControllableAbstractAgent({
      agentId: "agent-a",
      threadId: "thread-a",
    });
    const agentB = new ControllableAbstractAgent({
      agentId: "agent-b",
      threadId: "thread-b",
    });
    core.addAgent__unsafe_dev_only({ id: "agent-a", agent: agentA });
    core.addAgent__unsafe_dev_only({ id: "agent-b", agent: agentB });

    let deferredRunPromise: Promise<unknown> | undefined;
    let initACalls = 0;
    agentA.subscribe({
      onRunInitialized: () => {
        initACalls += 1;
        if (initACalls === 1) {
          queueMicrotask(() => {
            deferredRunPromise = core.runAgent({
              agent: agentA,
              runId: "deferred-same-agent",
            });
          });
        }
      },
    });

    let crossAgentFinished = false;
    agentA.subscribe({
      onRunInitialized: async () => {
        if (initACalls === 1) {
          const crossRun = core.runAgent({
            agent: agentB,
            runId: "cross-agent-from-init",
          });
          await agentB.waitForStreamCount(1);
          agentB.streams[0]!.finish("agent-b-answer");
          await crossRun;
          crossAgentFinished = true;
        }
      },
    });

    const runA1 = core.runAgent({ agent: agentA, runId: "run-a-1" });
    await withTimeout(
      agentA.waitForStreamCount(1),
      500,
      "run-a-1 starts after cross-agent init completes",
    );
    expect(crossAgentFinished).toBe(true);
    expect(agentA.streams[0]?.input.runId).toBe("run-a-1");
    agentA.streams[0]!.finish("a-1-done");
    await withTimeout(runA1, 500, "runA1 settles");

    await withTimeout(
      agentA.waitForStreamCount(2),
      500,
      "deferred same-agent run starts after run-a-1",
    );
    expect(agentA.streams[1]?.input.runId).toBe("deferred-same-agent");
    agentA.streams[1]!.finish("a-2-done");
    await withTimeout(deferredRunPromise!, 500, "deferred same-agent settles");

    expect(agentA.maxConcurrentStreams).toBe(1);
    expect(agentA.startedOrder).toEqual([
      { kind: "run", runId: "run-a-1" },
      { kind: "run", runId: "deferred-same-agent" },
    ]);
    expect(agentB.startedOrder).toEqual([
      { kind: "run", runId: "cross-agent-from-init" },
    ]);
  });

  it("wakes an already-queued run when an async onRunFinishedEvent flips isRunning = false and returns stopPropagation", async () => {
    const core = new CopilotKitCore({});

    let emitRunFinishedWhileStillRunning!: () => void;
    const run1Started = deferred<void>();
    const releaseFinishedSub = deferred<void>();
    const finishedSubEntered = deferred<void>();
    const startedRunIds: string[] = [];

    class AsyncIdleStopPropAgent extends AbstractAgent {
      override run(input: RunAgentInput): Observable<BaseEvent> {
        startedRunIds.push(input.runId);
        const isFirst = startedRunIds.length === 1;
        return new Observable<BaseEvent>((subscriber) => {
          subscriber.next({
            type: EventType.RUN_STARTED,
            threadId: input.threadId,
            runId: input.runId,
          });
          if (isFirst) {
            run1Started.resolve();
            emitRunFinishedWhileStillRunning = () => {
              // Keep isRunning true until the async subscriber flips it later.
              subscriber.next({
                type: EventType.RUN_FINISHED,
                threadId: input.threadId,
                runId: input.runId,
              });
            };
            return;
          }
          subscriber.next({
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
          });
          subscriber.complete();
        });
      }
    }

    const agent = new AsyncIdleStopPropAgent({
      agentId: "async-idle-stop-prop",
      threadId: "thread-1",
    });
    core.addAgent__unsafe_dev_only({ id: "async-idle-stop-prop", agent });

    let finishedSubCalls = 0;
    agent.subscribe({
      onRunFinishedEvent: async () => {
        finishedSubCalls += 1;
        if (finishedSubCalls === 1) {
          finishedSubEntered.resolve();
          await releaseFinishedSub.promise;
          agent.isRunning = false;
          return { stopPropagation: true };
        }
        return undefined;
      },
    });

    const run1 = core.runAgent({ agent, runId: "run-1-async-idle" });
    await run1Started.promise;

    const run2 = core.runAgent({ agent, runId: "run-2-queued" });
    emitRunFinishedWhileStillRunning();
    await finishedSubEntered.promise;
    // Still running while subscriber awaits -> run 2 must not have started.
    expect(startedRunIds).toEqual(["run-1-async-idle"]);

    releaseFinishedSub.resolve();
    await withTimeout(
      Promise.all([run1, run2]),
      500,
      "run 2 wakes after async onRunFinishedEvent flips isRunning = false and stops propagation",
    );
    expect(startedRunIds).toEqual(["run-1-async-idle", "run-2-queued"]);
    expect(agent.isRunning).toBe(false);
  });

  it.runIf(hasAsyncContextStorage)(
    "handles post-await onAgentRunStarted reentry closing over core while an independent run is already queued",
    async () => {
      const core = new CopilotKitCore({});
      const agent = new ControllableAbstractAgent();
      core.addAgent__unsafe_dev_only({ id: "test-agent", agent });

      const startPaused = deferred<void>();
      const releaseStart = deferred<void>();
      let startCalls = 0;
      core.subscribe({
        onAgentRunStarted: async () => {
          startCalls += 1;
          if (startCalls === 1) {
            startPaused.resolve();
            await releaseStart.promise;
            // Uses closed-over `core` and `agent` directly after awaiting.
            await core.runAgent({ agent, runId: "nested-after-ext" });
          }
        },
      });

      const runA = core.runAgent({ agent, runId: "run-a" });
      await startPaused.promise;

      // Independent external run arrives while run A's onAgentRunStarted awaits.
      const runExt = core.runAgent({ agent, runId: "run-ext" });
      await Promise.resolve();
      await Promise.resolve();
      expect(agent.streams).toHaveLength(0);

      releaseStart.resolve();

      // All three runs must complete serially without deadlock or overlap.
      await withTimeout(agent.waitForStreamCount(1), 500, "stream 1");
      agent.streams[0]!.finish("done-1");
      await withTimeout(agent.waitForStreamCount(2), 500, "stream 2");
      agent.streams[1]!.finish("done-2");
      await withTimeout(agent.waitForStreamCount(3), 500, "stream 3");
      agent.streams[2]!.finish("done-3");

      await withTimeout(
        Promise.all([runA, runExt]),
        500,
        "all runs settle cleanly",
      );
      expect(agent.maxConcurrentStreams).toBe(1);
      expect(agent.startedOrder).toEqual([
        { kind: "run", runId: "run-ext" },
        { kind: "run", runId: "nested-after-ext" },
        { kind: "run", runId: "run-a" },
      ]);
      expect(agent.isRunning).toBe(false);
    },
  );

  it("returns promptly for a stale connectAgent when its targeted pipeline is replaced by a newer live connect during detachActiveRun", async () => {
    const core = new CopilotKitCore({});
    const agent = new ControllableAbstractAgent();
    core.addAgent__unsafe_dev_only({ id: "test-agent", agent });

    const initAEntered = deferred();
    const releaseInitA = deferred();
    let initCalls = 0;
    agent.subscribe({
      onRunInitialized: async () => {
        initCalls += 1;
        if (initCalls === 1) {
          initAEntered.resolve();
          await releaseInitA.promise;
        }
      },
    });

    const connA = core.connectAgent({ agent });
    await initAEntered.promise;

    const originalDetach = agent.detachActiveRun.bind(agent);
    let detachCalls = 0;
    const staleDetachPaused = deferred();
    const releaseStaleDetach = deferred();
    agent.detachActiveRun = async () => {
      detachCalls += 1;
      if (detachCalls === 1) {
        await originalDetach();
        staleDetachPaused.resolve();
        await releaseStaleDetach.promise;
        return;
      }
      await originalDetach();
    };

    const staleConn = core.connectAgent({ agent });
    await staleDetachPaused.promise;

    // Newer Connect B supersedes staleConn and starts a live stream.
    const liveConnB = core.connectAgent({ agent });
    await Promise.resolve();
    releaseInitA.resolve();
    await withTimeout(
      agent.waitForStreamCount(2),
      500,
      "Connect B starts live stream",
    );
    expect(agent.streams[1]?.kind).toBe("connect");
    expect(agent.isRunning).toBe(true);

    // Resuming staleConn must discard itself immediately without hanging on or
    // detaching Connect B's live stream.
    releaseStaleDetach.resolve();
    await expect(
      withTimeout(staleConn, 500, "stale connect should return immediately"),
    ).resolves.toEqual({
      result: undefined,
      newMessages: [],
    });
    expect(agent.activeStreams).toBe(1);
    expect(agent.isRunning).toBe(true);

    agent.streams[1]!.finish("live-b-done");
    await withTimeout(Promise.all([connA, liveConnB]), 500, "connA & connB");
    expect(agent.maxConcurrentStreams).toBe(1);
    expect(agent.isRunning).toBe(false);
  });

  it("preserves class subscriber receiver and private fields across all unwrapped hooks during apply and onInitialize", async () => {
    const core = new CopilotKitCore({});
    const agent = new ControllableAbstractAgent();
    core.addAgent__unsafe_dev_only({ id: "test-agent", agent });

    class PrivateFieldSubscriber implements AgentSubscriber {
      #eventCount = 0;
      #contentCount = 0;
      #messagesChangedCount = 0;
      #deltas: string[] = [];
      public hookOrder: string[] = [];
      public publicCount = 0;

      get counts() {
        return {
          events: this.#eventCount,
          content: this.#contentCount,
          messagesChanged: this.#messagesChangedCount,
          deltas: [...this.#deltas],
        };
      }

      onRunInitialized({
        messages,
      }: {
        messages: readonly { id: string; role: string; content?: unknown }[];
      }) {
        this.hookOrder.push("onRunInitialized");
        return {
          messages: [
            ...(messages as any[]),
            { id: "init-msg", role: "user", content: "seeded" },
          ],
        };
      }

      onMessagesChanged() {
        this.#messagesChangedCount += 1;
        this.hookOrder.push("onMessagesChanged");
      }

      onEvent({ event }: { event: BaseEvent }) {
        this.#eventCount += 1;
        this.hookOrder.push(`onEvent:${event.type}`);
      }

      onTextMessageContentEvent({ event }: { event: { delta: string } }) {
        this.#contentCount += 1;
        this.publicCount += 1;
        this.#deltas.push(event.delta);
        this.hookOrder.push(`onTextMessageContentEvent:${event.delta}`);
      }
    }

    const classSub = new PrivateFieldSubscriber();
    agent.subscribe(classSub);

    // Also verify frozen plain-object subscribers don't violate Proxy invariants.
    const frozenEvents: string[] = [];
    const frozenSub = Object.freeze({
      onEvent({ event }: { event: BaseEvent }) {
        frozenEvents.push(event.type);
      },
      onTextMessageContentEvent({ event }: { event: { delta: string } }) {
        frozenEvents.push(`content:${event.delta}`);
      },
    });
    agent.subscribe(frozenSub);

    // Run with NO queued successor.
    const run = core.runAgent({ agent, runId: "private-field-run" });
    await withTimeout(agent.waitForStreamCount(1), 500, "stream 1 starts");
    agent.streams[0]!.finish("hello-private");
    await withTimeout(run, 500, "run completes with class subscriber");

    expect(classSub.counts.content).toBe(1);
    expect(classSub.counts.deltas).toEqual(["hello-private"]);
    expect(classSub.counts.events).toBeGreaterThanOrEqual(5);
    expect(classSub.counts.messagesChanged).toBeGreaterThanOrEqual(1);
    expect(classSub.publicCount).toBe(1);
    expect(classSub.hookOrder).toContain("onRunInitialized");
    expect(classSub.hookOrder).toContain("onMessagesChanged");
    expect(classSub.hookOrder).toContain(
      "onTextMessageContentEvent:hello-private",
    );
    expect(frozenEvents).toContain("content:hello-private");
    expect(agent.isRunning).toBe(false);
  });

  it("preserves receiver, private fields, hook order, and stopPropagation on a class subscriber defining onEvent and onTextMessageContentEvent without onRunInitialized", async () => {
    const core = new CopilotKitCore({});
    const agent = new ControllableAbstractAgent();
    core.addAgent__unsafe_dev_only({ id: "test-agent", agent });

    class ApplyOnlyPrivateSubscriber implements AgentSubscriber {
      #count = 0;
      #seen: string[] = [];

      get count() {
        return this.#count;
      }

      get seen() {
        return [...this.#seen];
      }

      onEvent({ event }: { event: BaseEvent }) {
        this.#seen.push(`first:onEvent:${event.type}`);
      }

      onTextMessageContentEvent({ event }: { event: { delta: string } }) {
        this.#count += 1;
        this.#seen.push(`first:content:${event.delta}`);
        return { stopPropagation: true };
      }
    }

    const secondContentCalls: string[] = [];
    const sub = new ApplyOnlyPrivateSubscriber();
    agent.subscribe(sub);
    agent.subscribe({
      onTextMessageContentEvent: ({ event }) => {
        secondContentCalls.push(event.delta);
      },
    });

    const run = core.runAgent({ agent, runId: "apply-only-private" });
    await withTimeout(agent.waitForStreamCount(1), 500, "stream starts");
    agent.streams[0]!.finish("chunk-1");
    await withTimeout(run, 500, "run completes");

    expect(sub.count).toBe(1);
    expect(sub.seen).toContain("first:onEvent:TEXT_MESSAGE_CONTENT");
    expect(sub.seen).toContain("first:content:chunk-1");
    expect(sub.seen.indexOf("first:onEvent:TEXT_MESSAGE_CONTENT")).toBeLessThan(
      sub.seen.indexOf("first:content:chunk-1"),
    );
    expect(secondContentCalls).toEqual([]);
    expect(agent.isRunning).toBe(false);
  });

  it("delivers onRunErrorEvent and allows same-agent retry on an open-observable stream that goes idle on RUN_ERROR", async () => {
    const core = new CopilotKitCore({});
    const startedRunIds: string[] = [];
    let emitRunErrorWithoutCompleting!: () => void;
    const run1Started = deferred<void>();

    class OpenErrorStreamAgent extends AbstractAgent {
      override run(input: RunAgentInput): Observable<BaseEvent> {
        startedRunIds.push(input.runId);
        const isFirst = startedRunIds.length === 1;
        return new Observable<BaseEvent>((subscriber) => {
          subscriber.next({
            type: EventType.RUN_STARTED,
            threadId: input.threadId,
            runId: input.runId,
          });
          if (isFirst) {
            run1Started.resolve();
            emitRunErrorWithoutCompleting = () => {
              this.isRunning = false;
              subscriber.next({
                type: EventType.RUN_ERROR,
                message: "open stream error",
                code: "server_error",
              });
            };
            return;
          }
          subscriber.next({
            type: EventType.TEXT_MESSAGE_START,
            messageId: `msg-${input.runId}`,
            role: "assistant",
          });
          subscriber.next({
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId: `msg-${input.runId}`,
            delta: "open-retry-ok",
          });
          subscriber.next({
            type: EventType.TEXT_MESSAGE_END,
            messageId: `msg-${input.runId}`,
          });
          subscriber.next({
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
          });
          subscriber.complete();
        });
      }
    }

    const agent = new OpenErrorStreamAgent({
      agentId: "open-error-agent",
      threadId: "thread-1",
    });
    core.addAgent__unsafe_dev_only({ id: "open-error-agent", agent });

    let retryPromise: Promise<unknown> | undefined;
    const errorCodes: CopilotKitCoreErrorCode[] = [];
    core.subscribe({
      onError: async ({ code }) => {
        errorCodes.push(code);
        if (
          code === CopilotKitCoreErrorCode.AGENT_RUN_ERROR_EVENT &&
          !retryPromise
        ) {
          retryPromise = core.runAgent({ agent, runId: "open-retry" });
          await retryPromise;
        }
      },
    });

    const run1 = core.runAgent({ agent, runId: "open-initial-error" });
    await run1Started.promise;
    emitRunErrorWithoutCompleting();

    await withTimeout(
      run1,
      500,
      "open stream error should retire once onError triggers retry",
    );
    expect(retryPromise).toBeDefined();
    await withTimeout(retryPromise!, 500, "retry completes");
    expect(startedRunIds).toEqual(["open-initial-error", "open-retry"]);
    expect(errorCodes).toEqual([CopilotKitCoreErrorCode.AGENT_RUN_ERROR_EVENT]);
    expect(agent.isRunning).toBe(false);
  });

  it("degrades safely when process.getBuiltinModule and AsyncContext are unavailable (Node 20.0-20.15 / browsers) while preserving synchronous reentry guards", async () => {
    const processRecord = process as unknown as Record<string, unknown>;
    const globalRecord = globalThis as unknown as Record<string, unknown>;
    const originalGetBuiltinDescriptor = Object.getOwnPropertyDescriptor(
      processRecord,
      "getBuiltinModule",
    );
    const originalAsyncContextDescriptor = Object.getOwnPropertyDescriptor(
      globalRecord,
      "AsyncContext",
    );

    try {
      Object.defineProperty(processRecord, "getBuiltinModule", {
        value: undefined,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalRecord, "AsyncContext", {
        value: undefined,
        configurable: true,
        writable: true,
      });
      vi.resetModules();

      const { CopilotKitCore: FreshCore } = await import("../core");
      const freshCore = new FreshCore({});
      const agent = new ControllableAbstractAgent();
      freshCore.addAgent__unsafe_dev_only({ id: "test-agent", agent });

      let reentryError: unknown;
      agent.subscribe({
        onRunInitialized: async () => {
          try {
            await freshCore.runAgent({ agent, runId: "sync-reentry-no-als" });
          } catch (error) {
            reentryError = error;
          }
        },
      });

      const outerRun = freshCore.runAgent({ agent, runId: "outer-no-als" });
      await withTimeout(
        agent.waitForStreamCount(1),
        500,
        "outer stream starts",
      );
      agent.streams[0]!.finish("done-no-als");
      await withTimeout(outerRun, 500, "outer run settles");

      expect(reentryError).toBeInstanceOf(Error);
      expect((reentryError as Error).message).toMatch(/onRunInitialized/);
      expect(agent.startedOrder).toEqual([
        { kind: "run", runId: "outer-no-als" },
      ]);
      expect(agent.isRunning).toBe(false);
    } finally {
      if (originalGetBuiltinDescriptor) {
        Object.defineProperty(
          processRecord,
          "getBuiltinModule",
          originalGetBuiltinDescriptor,
        );
      } else {
        delete processRecord.getBuiltinModule;
      }
      if (originalAsyncContextDescriptor) {
        Object.defineProperty(
          globalRecord,
          "AsyncContext",
          originalAsyncContextDescriptor,
        );
      } else {
        delete globalRecord.AsyncContext;
      }
      vi.resetModules();
    }
  });

  it("does not deadlock when a core onError subscriber awaits a same-agent retry on onRunFailed with no-op detachActiveRun", async () => {
    const core = new CopilotKitCore({});
    const startedRunIds: string[] = [];

    class FailOnceNoOpDetachAgent extends AbstractAgent {
      override async detachActiveRun(): Promise<void> {}

      override run(input: RunAgentInput): Observable<BaseEvent> {
        startedRunIds.push(input.runId);
        const attempt = startedRunIds.length;
        return new Observable<BaseEvent>((subscriber) => {
          subscriber.next({
            type: EventType.RUN_STARTED,
            threadId: input.threadId,
            runId: input.runId,
          });
          if (attempt === 1) {
            subscriber.error(new Error("transient source error"));
            return;
          }
          subscriber.next({
            type: EventType.TEXT_MESSAGE_START,
            messageId: `msg-${input.runId}`,
            role: "assistant",
          });
          subscriber.next({
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId: `msg-${input.runId}`,
            delta: "retry-succeeded",
          });
          subscriber.next({
            type: EventType.TEXT_MESSAGE_END,
            messageId: `msg-${input.runId}`,
          });
          subscriber.next({
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
          });
          subscriber.complete();
        });
      }
    }

    const agent = new FailOnceNoOpDetachAgent({
      agentId: "fail-once-agent",
      threadId: "thread-1",
    });
    core.addAgent__unsafe_dev_only({ id: "fail-once-agent", agent });

    const errorCodes: CopilotKitCoreErrorCode[] = [];
    let retried = false;
    let retryResult: unknown;
    core.subscribe({
      onError: async ({ code }) => {
        errorCodes.push(code);
        if (
          code === CopilotKitCoreErrorCode.AGENT_RUN_FAILED_EVENT &&
          !retried
        ) {
          retried = true;
          retryResult = await core.runAgent({
            agent,
            runId: "retry-after-fail",
          });
        }
      },
    });

    await withTimeout(
      core.runAgent({ agent, runId: "initial-fail" }),
      500,
      "initial failed run and awaited retry should not deadlock",
    );

    expect(retried).toBe(true);
    expect(startedRunIds).toEqual(["initial-fail", "retry-after-fail"]);
    expect(errorCodes).toEqual([
      CopilotKitCoreErrorCode.AGENT_RUN_FAILED_EVENT,
      CopilotKitCoreErrorCode.AGENT_RUN_FAILED,
    ]);
    expect(retryResult).toMatchObject({
      newMessages: expect.arrayContaining([
        expect.objectContaining({ content: "retry-succeeded" }),
      ]),
    });
    expect(agent.isRunning).toBe(false);
  });

  it("does not deadlock when a core onError subscriber awaits a same-agent retry on onRunErrorEvent with no-op detachActiveRun while preserving abort suppression and classification", async () => {
    const core = new CopilotKitCore({});
    const startedRunIds: string[] = [];

    class RunErrorThenSucceedNoOpDetachAgent extends AbstractAgent {
      override async detachActiveRun(): Promise<void> {}

      override run(input: RunAgentInput): Observable<BaseEvent> {
        startedRunIds.push(input.runId);
        return new Observable<BaseEvent>((subscriber) => {
          subscriber.next({
            type: EventType.RUN_STARTED,
            threadId: input.threadId,
            runId: input.runId,
          });
          if (input.runId === "run-error-initial") {
            subscriber.next({
              type: EventType.RUN_ERROR,
              message: "backend error",
              code: "server_error",
            });
            subscriber.complete();
            return;
          }
          if (input.runId === "run-error-locked") {
            subscriber.next({
              type: EventType.RUN_ERROR,
              message: "Thread already running",
              code: THREAD_ALREADY_RUNNING_ERROR_CODE,
            });
            subscriber.complete();
            return;
          }
          if (input.runId === "run-error-aborted") {
            this.abortRun();
            subscriber.next({
              type: EventType.RUN_ERROR,
              message: "cancelled",
              code: "server_error",
            });
            subscriber.complete();
            return;
          }
          subscriber.next({
            type: EventType.TEXT_MESSAGE_START,
            messageId: `msg-${input.runId}`,
            role: "assistant",
          });
          subscriber.next({
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId: `msg-${input.runId}`,
            delta: "retry-after-run-error-ok",
          });
          subscriber.next({
            type: EventType.TEXT_MESSAGE_END,
            messageId: `msg-${input.runId}`,
          });
          subscriber.next({
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
          });
          subscriber.complete();
        });
      }
    }

    const agent = new RunErrorThenSucceedNoOpDetachAgent({
      agentId: "run-error-retry-agent",
      threadId: "thread-1",
    });
    core.addAgent__unsafe_dev_only({ id: "run-error-retry-agent", agent });

    const errorCodes: CopilotKitCoreErrorCode[] = [];
    let retried = false;
    let retryResult: unknown;
    core.subscribe({
      onError: async ({ code }) => {
        errorCodes.push(code);
        if (
          code === CopilotKitCoreErrorCode.AGENT_RUN_ERROR_EVENT &&
          !retried
        ) {
          retried = true;
          retryResult = await core.runAgent({
            agent,
            runId: "retry-after-run-error",
          });
        }
      },
    });

    await withTimeout(
      core.runAgent({ agent, runId: "run-error-initial" }),
      500,
      "RUN_ERROR and awaited retry should not deadlock",
    );
    expect(retried).toBe(true);
    expect(startedRunIds).toEqual([
      "run-error-initial",
      "retry-after-run-error",
    ]);
    expect(retryResult).toMatchObject({
      newMessages: expect.arrayContaining([
        expect.objectContaining({ content: "retry-after-run-error-ok" }),
      ]),
    });

    // Verify THREAD_ALREADY_RUNNING classification and local-abort suppression.
    await withTimeout(
      core.runAgent({ agent, runId: "run-error-locked" }),
      500,
      "locked run error",
    );
    await withTimeout(
      core.runAgent({ agent, runId: "run-error-aborted" }),
      500,
      "aborted run error",
    );

    expect(errorCodes).toEqual([
      CopilotKitCoreErrorCode.AGENT_RUN_ERROR_EVENT,
      CopilotKitCoreErrorCode.AGENT_THREAD_LOCKED,
    ]);
    expect(agent.isRunning).toBe(false);
  });

  it("hides the provisional completion promise from reentrant onRunInitialized callers while exposing it to independent callers", async () => {
    const core = new CopilotKitCore({});
    const agent = new ControllableAbstractAgent();
    core.addAgent__unsafe_dev_only({ id: "test-agent", agent });

    const initEntered = deferred();
    const releaseInit = deferred();
    let seenInsideInit: Promise<void> | undefined = Promise.resolve();
    let reentrantCompletionWaitRejected: unknown;
    let initCalls = 0;

    agent.subscribe({
      onRunInitialized: async () => {
        initCalls += 1;
        if (initCalls === 1) {
          seenInsideInit = getActiveRunCompletion(agent);
          // A completion-aware caller inside onRunInitialized must not deadlock
          // on the provisional completion handle; it falls through to core's
          // reentry rejection instead.
          const completion = getActiveRunCompletion(agent);
          if (completion) {
            await completion;
          }
          try {
            await core.runAgent({ agent, runId: "reentrant-after-completion" });
          } catch (error) {
            reentrantCompletionWaitRejected = error;
          }
          initEntered.resolve();
          await releaseInit.promise;
        }
      },
    });

    const run1 = core.runAgent({ agent, runId: "outer-completion-test" });
    await withTimeout(
      initEntered.promise,
      500,
      "reentrant completion check inside onRunInitialized must not deadlock",
    );

    expect(seenInsideInit).toBeUndefined();
    expect(reentrantCompletionWaitRejected).toBeInstanceOf(Error);
    expect((reentrantCompletionWaitRejected as Error).message).toMatch(
      /onRunInitialized/,
    );

    // An independent caller outside onRunInitialized MUST still observe the
    // provisional completion promise and wait for run1.
    const externalCompletion = getActiveRunCompletion(agent);
    expect(externalCompletion).toBeInstanceOf(Promise);

    releaseInit.resolve();
    await withTimeout(agent.waitForStreamCount(1), 500, "run1 starts");
    agent.streams[0]!.finish("outer-done");
    await withTimeout(run1, 500, "run1 settles");
    await expect(externalCompletion).resolves.toBeUndefined();
    expect(getActiveRunCompletion(agent)).toBeUndefined();
  });
});
