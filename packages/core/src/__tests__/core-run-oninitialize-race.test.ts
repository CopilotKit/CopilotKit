import { AbstractAgent, EventType } from "@ag-ui/client";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import { Observable } from "rxjs";
import { describe, expect, it } from "vitest";
import { CopilotKitCore } from "../core";
import { isRunCompletionAware } from "../intelligence-agent";
import { createTool } from "./test-utils";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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
    expect(getActiveRunCompletion(agent)).toBeInstanceOf(Promise);

    // Second run arrives while run 1 is still suspended in onInitialize.
    const run2 = core.runAgent({ agent, runId: "run-2" });

    // Let microtasks flush; run 2 must not jump ahead of run 1.
    await Promise.resolve();
    await Promise.resolve();
    expect(agent.streams).toHaveLength(0);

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
    await agent.waitForStreamCount(2);
    expect(agent.streams[1]?.input.runId).toBe("run-2");
    expect(agent.maxConcurrentStreams).toBe(1);

    agent.streams[1]!.finish("second-answer");
    await Promise.all([run1, run2]);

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

    expect(getActiveRunCompletion(agent)).toBeInstanceOf(Promise);

    const run2 = core.runAgent({ agent, runId: "run-2" });
    releaseInit.resolve();

    // Run 1 failed during onInitialize without starting a stream; run 2 must
    // still run cleanly and not wedge on run 1's provisional completion promise.
    await agent.waitForStreamCount(1);
    expect(agent.streams[0]?.input.runId).toBe("run-2");
    agent.streams[0]!.finish("recovered-answer");
    await Promise.all([run1, run2]);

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
});
