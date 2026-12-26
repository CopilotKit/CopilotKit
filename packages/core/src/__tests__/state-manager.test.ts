import { describe, it, expect, beforeEach, vi } from "vitest";
import { CopilotKitCore } from "../core";
import type {
  AgentSubscriber,
  BaseEvent,
  Message,
  State,
  RunAgentInput,
} from "@ag-ui/client";
import { AbstractAgent, EventType } from "@ag-ui/client";
import jsonpatch from "fast-json-patch";
import { randomUUID } from "@copilotkit/shared";
import type { Observable } from "rxjs";
import { defer } from "rxjs";

/**
 * Mock agent that can emit events to test state management
 */
class EventEmittingMockAgent extends AbstractAgent {
  private testSubscribers: any[] = [];

  constructor(agentId: string, threadId: string, initialState: State = {}) {
    super({
      agentId,
      threadId,
      initialState,
    });
  }

  public run(input: RunAgentInput): Observable<BaseEvent> {
    return defer(async () => {
      this.state = { step: "started" };
      for (const sub of this.testSubscribers) {
        await sub.onRunStartedEvent?.({
          event: {
            type: EventType.RUN_STARTED,
            threadId: input.threadId,
            runId: input.runId,
          },
          messages: this.messages,
          state: this.state,
          agent: this,
          input,
        });
        await sub.onRunFinishedEvent?.({
          event: {
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
            outcome: "success",
          },
          outcome: "success",
          messages: this.messages,
          state: this.state,
          agent: this,
          input,
        });
      }
      return {
        type: EventType.CUSTOM,
        name: "test",
        value: {},
      } as BaseEvent;
    });
  }

  // Expose subscribe for testing
  public testSubscribe(subscriber: any) {
    return this.subscribe(subscriber);
  }

  // Helper to emit run started event
  public async emitRunStarted(
    runId: string,
    state: State = {},
    resume?: RunAgentInput["resume"],
    forwardedProps?: RunAgentInput["forwardedProps"],
    inputRunId: string = runId,
  ) {
    this.state = state;
    for (const sub of this.testSubscribers) {
      if (sub.onRunStartedEvent) {
        await sub.onRunStartedEvent({
          event: {
            type: EventType.RUN_STARTED,
            threadId: this.threadId,
            runId,
          },
          messages: this.messages,
          state: this.state,
          agent: this,
          input: this.createRunInput(inputRunId, resume, forwardedProps),
        });
      }
    }
  }

  // Helper for a committed state change without a preceding RUN_STARTED,
  // matching AG-UI's onRunInitialized -> onStateChanged order.
  public async emitStateChanged(
    runId: string,
    state: State,
    inputRunId: string = runId,
  ) {
    this.state = state;
    for (const sub of this.testSubscribers) {
      if (sub.onStateChanged) {
        await sub.onStateChanged({
          state: this.state,
          messages: this.messages,
          agent: this,
          input: this.createRunInput(inputRunId),
        });
      }
    }
  }

  // Helper to emit run finished event
  public async emitRunFinished(
    runId: string,
    state: State = {},
    resume?: RunAgentInput["resume"],
    inputRunId: string = runId,
  ) {
    this.state = state;
    for (const sub of this.testSubscribers) {
      if (sub.onRunFinishedEvent) {
        await sub.onRunFinishedEvent({
          event: {
            type: EventType.RUN_FINISHED,
            threadId: this.threadId,
            runId,
          },
          messages: this.messages,
          state: this.state,
          agent: this,
          input: this.createRunInput(inputRunId, resume),
        });
      }
    }
  }

  // Helper to emit run error event
  public async emitRunErrorEvent(
    runId: string,
    state: State = {},
    message: string = "error",
    code: string = "unknown",
  ) {
    this.state = state;
    for (const sub of this.testSubscribers) {
      if (sub.onRunErrorEvent) {
        await sub.onRunErrorEvent({
          event: {
            type: EventType.RUN_ERROR,
            threadId: this.threadId,
            runId,
            message,
            code,
          },
          messages: this.messages,
          state: this.state,
          agent: this,
          input: this.createRunInput(runId),
        });
      }
    }
  }

  // Helper to emit state snapshot event. Subscribers receive the pre-snapshot
  // state, then the agent replaces `this.state` with the snapshot (matching
  // upstream ag-ui default.ts).
  public async emitStateSnapshot(runId: string, snapshot: State) {
    for (const sub of this.testSubscribers) {
      if (sub.onStateSnapshotEvent) {
        await sub.onStateSnapshotEvent({
          event: {
            type: EventType.STATE_SNAPSHOT,
            snapshot,
          },
          messages: this.messages,
          state: this.state,
          agent: this,
          input: this.createRunInput(runId),
        });
      }
    }
    this.state = snapshot;
    for (const sub of this.testSubscribers) {
      if (sub.onStateChanged) {
        await sub.onStateChanged({
          state: this.state,
          messages: this.messages,
          agent: this,
          input: this.createRunInput(runId),
        });
      }
    }
  }

  // Helper to emit state delta event. `currentState` is the PRE-patch state,
  // matching the upstream contract: subscribers receive the state before
  // jsonpatch.applyPatch mutates the pipeline state.
  public async emitStateDelta(
    runId: string,
    delta: any[],
    currentState: State,
  ) {
    this.state = currentState;
    for (const sub of this.testSubscribers) {
      if (sub.onStateDeltaEvent) {
        await sub.onStateDeltaEvent({
          event: {
            type: EventType.STATE_DELTA,
            delta,
          },
          messages: this.messages,
          state: this.state,
          agent: this,
          input: this.createRunInput(runId),
        });
      }
    }
    this.state = jsonpatch.applyPatch(
      this.state,
      JSON.parse(JSON.stringify(delta)),
      true,
      false,
    ).newDocument;
    for (const sub of this.testSubscribers) {
      if (sub.onStateChanged) {
        await sub.onStateChanged({
          state: this.state,
          messages: this.messages,
          agent: this,
          input: this.createRunInput(runId),
        });
      }
    }
  }

  // Emit a state event without committing it. A later subscriber can return
  // `stopPropagation`, in which case upstream never applies the mutation and
  // never fires `onStateChanged`.
  public async emitUncommittedStateSnapshot(runId: string, snapshot: State) {
    for (const sub of this.testSubscribers) {
      if (sub.onStateSnapshotEvent) {
        await sub.onStateSnapshotEvent({
          event: { type: EventType.STATE_SNAPSHOT, snapshot },
          messages: this.messages,
          state: this.state,
          agent: this,
          input: this.createRunInput(runId),
        });
      }
    }
  }

  public async emitUncommittedStateDelta(runId: string, delta: any[]) {
    for (const sub of this.testSubscribers) {
      if (sub.onStateDeltaEvent) {
        await sub.onStateDeltaEvent({
          event: { type: EventType.STATE_DELTA, delta },
          messages: this.messages,
          state: this.state,
          agent: this,
          input: this.createRunInput(runId),
        });
      }
    }
  }

  // Helper to emit messages snapshot event
  public async emitMessagesSnapshot(runId: string, messages: Message[]) {
    for (const sub of this.testSubscribers) {
      if (sub.onMessagesSnapshotEvent) {
        await sub.onMessagesSnapshotEvent({
          event: {
            type: EventType.MESSAGES_SNAPSHOT,
            messages,
          },
          messages: this.messages,
          state: this.state,
          agent: this,
          input: this.createRunInput(runId),
        });
      }
    }
  }

  // Helper to emit new message event
  public async emitNewMessage(runId: string, message: Message) {
    this.messages.push(message);
    for (const sub of this.testSubscribers) {
      if (sub.onNewMessage) {
        await sub.onNewMessage({
          message,
          messages: this.messages,
          state: this.state,
          agent: this,
          input: this.createRunInput(runId),
        });
      }
    }
  }

  public async emitNewMessageWithoutInput(message: Message) {
    this.messages.push(message);
    const subscribers = this.testSubscribers as AgentSubscriber[];
    for (const sub of subscribers) {
      await sub.onNewMessage?.({
        message,
        messages: this.messages,
        state: this.state,
        agent: this,
      });
    }
  }

  // Override subscribe to track subscribers
  public override subscribe(subscriber: any) {
    this.testSubscribers.push(subscriber);
    return {
      unsubscribe: () => {
        const index = this.testSubscribers.indexOf(subscriber);
        if (index > -1) {
          this.testSubscribers.splice(index, 1);
        }
      },
    };
  }

  private createRunInput(
    runId: string,
    resume?: RunAgentInput["resume"],
    forwardedProps?: RunAgentInput["forwardedProps"],
  ): RunAgentInput {
    return {
      threadId: this.threadId,
      runId,
      state: this.state,
      messages: this.messages,
      tools: [],
      context: [],
      ...(resume !== undefined ? { resume } : {}),
      ...(forwardedProps !== undefined ? { forwardedProps } : {}),
    };
  }
}

describe("StateManager - Basic State Tracking", () => {
  let copilotKitCore: CopilotKitCore;
  let agent: EventEmittingMockAgent;

  beforeEach(() => {
    copilotKitCore = new CopilotKitCore({});
    agent = new EventEmittingMockAgent("agent1", "thread1", { count: 0 });
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "agent1",
      agent: agent as any,
    });
  });

  it("should track state when run starts", async () => {
    const runId = "run1";
    const state = { count: 1, user: "alice" };

    await agent.emitRunStarted(runId, state);

    const storedState = copilotKitCore.getStateByRun(
      "agent1",
      "thread1",
      runId,
    );
    expect(storedState).toEqual(state);
  });

  it("should track state when run finishes", async () => {
    const runId = "run1";
    const finalState = { count: 5, user: "bob", completed: true };

    await agent.emitRunStarted(runId, { count: 1 });
    await agent.emitRunFinished(runId, finalState);

    const storedState = copilotKitCore.getStateByRun(
      "agent1",
      "thread1",
      runId,
    );
    expect(storedState).toEqual(finalState);
  });

  it("should track state snapshots during run", async () => {
    const runId = "run1";
    const initialState = { count: 0 };
    const snapshot = { count: 3, intermediate: true };

    await agent.emitRunStarted(runId, initialState);
    await agent.emitStateSnapshot(runId, snapshot);

    const storedState = copilotKitCore.getStateByRun(
      "agent1",
      "thread1",
      runId,
    );
    // State should be merged with snapshot
    expect(storedState).toEqual({ count: 3, intermediate: true });
  });

  it("should track state deltas during run", async () => {
    const runId = "run1";
    const initialState = { count: 0, user: "alice" };
    const deltaState = { count: 2, user: "alice" };

    await agent.emitRunStarted(runId, initialState);
    // The subscriber receives the PRE-patch state (upstream contract).
    await agent.emitStateDelta(
      runId,
      [{ op: "replace", path: "/count", value: 2 }],
      initialState,
    );

    const storedState = copilotKitCore.getStateByRun(
      "agent1",
      "thread1",
      runId,
    );
    expect(storedState).toEqual(deltaState);
  });

  it("stores the post-patch state and drops keys removed by a shrinking snapshot (#8193)", async () => {
    const runId = "run2";

    await agent.emitRunStarted(runId, { count: 0 });
    await agent.emitStateSnapshot(runId, { count: 0, cart: { items: [1] } });
    // The agent deletes `cart` via a full-state snapshot replacement.
    await agent.emitStateSnapshot(runId, { count: 1 });
    // Upstream replaces the whole state — a merged snapshot would leave the
    // deleted `cart` behind as a ghost here.
    expect(copilotKitCore.getStateByRun("agent1", "thread1", runId)).toEqual({
      count: 1,
    });
    const deltaValue = { nested: [1] };
    await agent.emitStateDelta(
      runId,
      [
        { op: "replace", path: "/count", value: 2 },
        { op: "add", path: "/meta", value: deltaValue },
      ],
      { count: 1 }, // pre-patch state, as the upstream subscriber receives it
    );
    // Mutating the original patch payload must not leak into saved state.
    deltaValue.nested.push(999);

    const storedState = copilotKitCore.getStateByRun(
      "agent1",
      "thread1",
      runId,
    );
    // One-delta lag would leave { count: 1, cart: { items: [1] } } here.
    expect(storedState).toEqual({ count: 2, meta: { nested: [1] } });
    expect(storedState).not.toHaveProperty("cart");
  });

  it("does not overwrite a finished run with initialization state (#8193)", async () => {
    await agent.emitRunStarted("run-a", { count: 1 });
    await agent.emitRunFinished("run-a", { count: 1 });

    // AG-UI commits initialization state for run B and fires onStateChanged
    // before run B's RUN_STARTED has replaced subRunId.
    await agent.emitStateChanged("run-b", { count: 99 });

    expect(copilotKitCore.getStateByRun("agent1", "thread1", "run-a")).toEqual({
      count: 1,
    });
    expect(copilotKitCore.getStateByRun("agent1", "thread1", "run-b")).toEqual({
      count: 99,
    });
  });

  it("stores and returns a valid falsy state value (#8193)", async () => {
    const runId = "run-falsy-state";
    await agent.emitStateChanged(runId, false as unknown as State);

    expect(copilotKitCore.getStateByRun("agent1", "thread1", runId)).toBe(
      false,
    );

    const finishedRunId = "run-falsy-finish";
    await agent.emitRunStarted(finishedRunId, { count: 0 });
    await agent.emitRunFinished(finishedRunId, false as unknown as State);

    expect(
      copilotKitCore.getStateByRun("agent1", "thread1", finishedRunId),
    ).toBe(false);
  });

  it("does not persist an uncommitted state snapshot (#8193)", async () => {
    const runId = "run-uncommitted-snapshot";
    await agent.emitRunStarted(runId, { count: 0 });

    await agent.emitUncommittedStateSnapshot(runId, { count: 99 });

    expect(copilotKitCore.getStateByRun("agent1", "thread1", runId)).toEqual({
      count: 0,
    });
  });

  it("does not persist an uncommitted state delta (#8193)", async () => {
    const runId = "run-uncommitted-delta";
    await agent.emitRunStarted(runId, { count: 0 });

    await agent.emitUncommittedStateDelta(runId, [
      { op: "replace", path: "/count", value: 99 },
    ]);

    expect(copilotKitCore.getStateByRun("agent1", "thread1", runId)).toEqual({
      count: 0,
    });
  });

  it("should return undefined for non-existent run", () => {
    const storedState = copilotKitCore.getStateByRun(
      "agent1",
      "thread1",
      "non-existent-run",
    );
    expect(storedState).toBeUndefined();
  });

  it("should return undefined for non-existent agent", () => {
    const storedState = copilotKitCore.getStateByRun(
      "non-existent-agent",
      "thread1",
      "run1",
    );
    expect(storedState).toBeUndefined();
  });

  it("should return undefined for non-existent thread", () => {
    const storedState = copilotKitCore.getStateByRun(
      "agent1",
      "non-existent-thread",
      "run1",
    );
    expect(storedState).toBeUndefined();
  });
});

describe("StateManager - Multiple Runs", () => {
  let copilotKitCore: CopilotKitCore;
  let agent: EventEmittingMockAgent;

  beforeEach(() => {
    copilotKitCore = new CopilotKitCore({});
    agent = new EventEmittingMockAgent("agent1", "thread1");
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "agent1",
      agent: agent as any,
    });
  });

  it("should track multiple sequential runs independently", async () => {
    const run1State = { count: 1, step: "first" };
    const run2State = { count: 2, step: "second" };
    const run3State = { count: 3, step: "third" };

    await agent.emitRunStarted("run1", run1State);
    await agent.emitRunFinished("run1", run1State);

    await agent.emitRunStarted("run2", run2State);
    await agent.emitRunFinished("run2", run2State);

    await agent.emitRunStarted("run3", run3State);
    await agent.emitRunFinished("run3", run3State);

    expect(copilotKitCore.getStateByRun("agent1", "thread1", "run1")).toEqual(
      run1State,
    );
    expect(copilotKitCore.getStateByRun("agent1", "thread1", "run2")).toEqual(
      run2State,
    );
    expect(copilotKitCore.getStateByRun("agent1", "thread1", "run3")).toEqual(
      run3State,
    );
  });

  it("uses a fresh event run ID when the lifecycle input still has the previous run ID", async () => {
    const previousRunId = "server-run-1";
    const nextRunId = "server-run-2";

    await agent.emitRunStarted(previousRunId, { step: "first" });
    await agent.emitRunFinished(previousRunId, { step: "first" });
    await agent.emitRunStarted(
      nextRunId,
      { step: "second" },
      undefined,
      undefined,
      previousRunId,
    );
    await agent.emitRunFinished(
      nextRunId,
      { step: "second" },
      undefined,
      previousRunId,
    );

    expect(
      copilotKitCore.getStateByRun("agent1", "thread1", previousRunId),
    ).toEqual({ step: "first" });
    expect(
      copilotKitCore.getStateByRun("agent1", "thread1", nextRunId),
    ).toEqual({ step: "second" });
    expect(copilotKitCore.getRunIdsForThread("agent1", "thread1")).toEqual([
      previousRunId,
      nextRunId,
    ]);
  });

  it("falls back to the input run ID when RUN_STARTED carries an empty run ID", async () => {
    const inputRunId = "connect-run";

    await agent.emitRunStarted(
      "",
      { step: "started" },
      undefined,
      undefined,
      inputRunId,
    );

    expect(
      copilotKitCore.getStateByRun("agent1", "thread1", inputRunId),
    ).toEqual({ step: "started" });
    expect(
      copilotKitCore.getStateByRun("agent1", "thread1", ""),
    ).toBeUndefined();
  });

  it("should preserve the supplied ID for an explicit resume continuation", async () => {
    const runId = "hitl-run";
    const resume = [
      { interruptId: "interrupt-1", status: "resolved" as const, payload: {} },
    ];

    await agent.emitRunStarted(runId, { step: "paused" });
    await agent.emitRunFinished(runId, { step: "paused" });
    await agent.emitRunStarted(runId, { step: "resumed" }, resume);
    await agent.emitRunFinished(runId, { step: "completed" }, resume);

    expect(copilotKitCore.getStateByRun("agent1", "thread1", runId)).toEqual({
      step: "completed",
    });
    expect(copilotKitCore.getRunIdsForThread("agent1", "thread1")).toEqual([
      runId,
    ]);
  });

  it("should preserve the supplied ID for a legacy resume continuation", async () => {
    const runId = "legacy-hitl-run";
    const forwardedProps = {
      command: { resume: { approved: true } },
    };

    await agent.emitRunStarted(runId, { step: "paused" });
    await agent.emitRunFinished(runId, { step: "paused" });
    await agent.emitRunStarted(
      runId,
      { step: "resumed" },
      undefined,
      forwardedProps,
    );
    await agent.emitRunFinished(runId, { step: "completed" });

    expect(copilotKitCore.getStateByRun("agent1", "thread1", runId)).toEqual({
      step: "completed",
    });
    expect(copilotKitCore.getRunIdsForThread("agent1", "thread1")).toEqual([
      runId,
    ]);
  });

  it("should preserve the supplied ID for a legacy resume with no payload", async () => {
    const runId = "legacy-empty-resume-run";
    const forwardedProps = { command: { resume: undefined } };

    await agent.emitRunStarted(runId, { step: "paused" });
    await agent.emitRunFinished(runId, { step: "paused" });
    await agent.emitRunStarted(
      runId,
      { step: "resumed" },
      undefined,
      forwardedProps,
    );
    await agent.emitRunFinished(runId, { step: "completed" });

    expect(copilotKitCore.getStateByRun("agent1", "thread1", runId)).toEqual({
      step: "completed",
    });
    expect(copilotKitCore.getRunIdsForThread("agent1", "thread1")).toEqual([
      runId,
    ]);
  });

  it("binds an internal handoff to the AbstractAgent lifecycle input", async () => {
    const runId = "abstract-agent-follow-up-run";
    await copilotKitCore.runAgent({ agent: agent as any, runId });
    const handoff = (
      copilotKitCore as unknown as {
        stateManager: {
          markNextRunAsContinuation: (
            agent: EventEmittingMockAgent,
            expectedRunId?: string,
          ) => { cancel(): void; bind(input: object): void };
        };
      }
    ).stateManager.markNextRunAsContinuation(agent, runId);

    await (
      copilotKitCore as unknown as {
        runHandler: {
          runAgent(
            params: { agent: EventEmittingMockAgent; runId: string },
            handoff: { cancel(): void; bind(input: object): void },
          ): Promise<unknown>;
        };
      }
    ).runHandler.runAgent({ agent, runId }, handoff);

    expect(copilotKitCore.getRunIdsForThread("agent1", "thread1")).toEqual([
      runId,
    ]);
    handoff.cancel();
  });

  it("re-stamps a continuation onto the run it continues when the wire id differs", async () => {
    // The follow-up no longer pins the originating id on the wire — doing that
    // made the transport treat it as a resumption of an already-finished run.
    // Logical identity is preserved here instead: the continuation is
    // registered against the originating id, so the thread must still know
    // exactly one run afterwards even though the transport assigned its own.
    const originating = "logical-run-restamped";
    await copilotKitCore.runAgent({ agent: agent as any, runId: originating });

    const handoff = (
      copilotKitCore as unknown as {
        stateManager: {
          markNextRunAsContinuation: (
            agent: EventEmittingMockAgent,
            expectedRunId?: string,
          ) => { cancel(): void; bind(input: object): void };
        };
      }
    ).stateManager.markNextRunAsContinuation(agent, originating);

    // No runId passed → the agent mints its own for this invocation.
    await (
      copilotKitCore as unknown as {
        runHandler: {
          runAgent(
            params: { agent: EventEmittingMockAgent },
            handoff: { cancel(): void; bind(input: object): void },
          ): Promise<unknown>;
        };
      }
    ).runHandler.runAgent({ agent }, handoff);

    expect(copilotKitCore.getRunIdsForThread("agent1", "thread1")).toEqual([
      originating,
    ]);
    handoff.cancel();
  });

  it("does not consume an unbound handoff during detach", async () => {
    const runId = "detach-interleaving-run";
    await copilotKitCore.runAgent({ agent: agent as any, runId });

    const handoff = (
      copilotKitCore as unknown as {
        stateManager: {
          markNextRunAsContinuation: (
            agent: EventEmittingMockAgent,
            expectedRunId?: string,
          ) => { cancel(): void; bind(input: object): void };
        };
      }
    ).stateManager.markNextRunAsContinuation(agent, runId);
    let releaseDetach!: () => void;
    agent.detachActiveRun = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseDetach = resolve;
        }),
    );

    const followUp = copilotKitCore.runAgent({ agent: agent as any, runId });
    await Promise.resolve();
    await agent.emitRunStarted(runId, { step: "interleaved" });
    await agent.emitRunFinished(runId, { step: "interleaved" });
    releaseDetach();
    await followUp;

    expect(copilotKitCore.getRunIdsForThread("agent1", "thread1")).toHaveLength(
      2,
    );
    handoff.cancel();
  });

  it("does not consume an internal handoff for a same-ID interleaving", async () => {
    const runId = "expected-follow-up-run";
    const handoff = (
      copilotKitCore as unknown as {
        stateManager: {
          markNextRunAsContinuation: (
            agent: EventEmittingMockAgent,
            expectedRunId?: string,
          ) => { cancel(): void; bind(input: object): void };
        };
      }
    ).stateManager.markNextRunAsContinuation(agent, runId);
    handoff.bind({});

    await agent.emitRunStarted(runId, { step: "first" });
    await agent.emitRunFinished(runId, { step: "first" });

    await agent.emitRunStarted(runId, { step: "second" });
    await agent.emitRunFinished(runId, { step: "second" });
    handoff.cancel();

    expect(copilotKitCore.getRunIdsForThread("agent1", "thread1")).toHaveLength(
      2,
    );
  });

  it("cancels an internal handoff when detaching the follow-up fails", async () => {
    const runId = "detach-failure-run";
    await agent.emitRunStarted(runId, { step: "first" });
    await agent.emitRunFinished(runId, { step: "first" });

    const handoff = (
      copilotKitCore as unknown as {
        stateManager: {
          markNextRunAsContinuation: (
            agent: EventEmittingMockAgent,
            expectedRunId?: string,
          ) => { cancel(): void; bind(input: object): void };
        };
      }
    ).stateManager.markNextRunAsContinuation(agent, runId);
    handoff.bind({});
    agent.detachActiveRun = vi
      .fn()
      .mockRejectedValue(new Error("detach failed"));

    await expect(
      copilotKitCore.runAgent({ agent: agent as any, runId }),
    ).rejects.toThrow("detach failed");

    agent.detachActiveRun = vi.fn().mockResolvedValue(undefined);
    await agent.emitRunStarted(runId, { step: "second" });
    await agent.emitRunFinished(runId, { step: "second" });
    handoff.cancel();

    expect(copilotKitCore.getRunIdsForThread("agent1", "thread1")).toHaveLength(
      2,
    );
  });

  it("does not treat a user forwardedProps marker as an internal continuation", async () => {
    const runId = "collision-run";

    await agent.emitRunStarted(runId, { step: "first" });
    await agent.emitRunFinished(runId, { step: "first" });
    await agent.emitRunStarted(runId, { step: "second" }, undefined, {
      __copilotkit_follow_up: true,
    });
    await agent.emitRunFinished(runId, { step: "second" });

    expect(copilotKitCore.getRunIdsForThread("agent1", "thread1")).toHaveLength(
      2,
    );
  });

  it("should isolate an ordinary same-ID run after a finished run", async () => {
    const runId = "reused-run";

    await agent.emitRunStarted(runId, { step: "first" });
    await agent.emitRunFinished(runId, { step: "first" });
    await agent.emitRunStarted(runId, { step: "second" });
    await agent.emitRunFinished(runId, { step: "second" });

    const runIds = copilotKitCore.getRunIdsForThread("agent1", "thread1");
    const isolatedRunId = runIds.find((candidate) => candidate !== runId);

    expect(runIds).toHaveLength(2);
    expect(runIds).toContain(runId);
    expect(isolatedRunId).toBeDefined();
    expect(
      copilotKitCore.getStateByRun("agent1", "thread1", isolatedRunId!),
    ).toEqual({ step: "second" });
    expect(copilotKitCore.getStateByRun("agent1", "thread1", runId)).toEqual({
      step: "first",
    });
  });

  it("should list all run IDs for a thread", async () => {
    await agent.emitRunStarted("run1", { count: 1 });
    await agent.emitRunFinished("run1", { count: 1 });

    await agent.emitRunStarted("run2", { count: 2 });
    await agent.emitRunFinished("run2", { count: 2 });

    await agent.emitRunStarted("run3", { count: 3 });
    await agent.emitRunFinished("run3", { count: 3 });

    const runIds = copilotKitCore.getRunIdsForThread("agent1", "thread1");
    expect(runIds).toHaveLength(3);
    expect(runIds).toContain("run1");
    expect(runIds).toContain("run2");
    expect(runIds).toContain("run3");
  });

  it("should return empty array for thread with no runs", () => {
    const runIds = copilotKitCore.getRunIdsForThread(
      "agent1",
      "thread-no-runs",
    );
    expect(runIds).toEqual([]);
  });

  it("should handle state updates in the middle of a run", async () => {
    const runId = "run1";

    await agent.emitRunStarted(runId, { count: 0, status: "started" });

    // Simulate state changes during the run
    await agent.emitStateSnapshot(runId, { count: 1, status: "processing" });
    expect(
      copilotKitCore.getStateByRun("agent1", "thread1", runId),
    ).toMatchObject({
      count: 1,
      status: "processing",
    });

    await agent.emitStateDelta(runId, [], { count: 2, status: "processing" });
    expect(
      copilotKitCore.getStateByRun("agent1", "thread1", runId),
    ).toMatchObject({
      count: 2,
      status: "processing",
    });

    await agent.emitRunFinished(runId, { count: 3, status: "completed" });
    expect(
      copilotKitCore.getStateByRun("agent1", "thread1", runId),
    ).toMatchObject({
      count: 3,
      status: "completed",
    });
  });
});

describe("StateManager - Message Tracking", () => {
  let copilotKitCore: CopilotKitCore;
  let agent: EventEmittingMockAgent;

  beforeEach(() => {
    copilotKitCore = new CopilotKitCore({});
    agent = new EventEmittingMockAgent("agent1", "thread1");
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "agent1",
      agent: agent as any,
    });
  });

  it("should associate new messages with runs", async () => {
    const runId = "run1";
    const message: Message = {
      id: "msg1",
      role: "user",
      content: "Hello",
    };

    await agent.emitRunStarted(runId, {});
    await agent.emitNewMessage(runId, message);
    await agent.emitRunFinished(runId, {});

    const associatedRunId = copilotKitCore.getRunIdForMessage(
      "agent1",
      "thread1",
      "msg1",
    );
    expect(associatedRunId).toBe(runId);
  });

  it("allows a new-message event to correct an earlier run association", async () => {
    const message: Message = {
      id: "message-for-next-run",
      role: "user",
      content: "Follow-up",
    };

    await agent.emitRunStarted("run1", {});
    await agent.emitNewMessageWithoutInput(message);
    await agent.emitRunFinished("run1", {});

    await agent.emitRunStarted("run2", {});
    await agent.emitNewMessage("run2", message);

    expect(
      copilotKitCore.getRunIdForMessage("agent1", "thread1", message.id),
    ).toBe("run2");
  });

  it("should associate messages from snapshot with runs", async () => {
    const runId = "run1";
    const messages: Message[] = [
      { id: "msg1", role: "user", content: "Hello" },
      { id: "msg2", role: "assistant", content: "Hi there" },
      { id: "msg3", role: "user", content: "How are you?" },
    ];

    await agent.emitRunStarted(runId, {});
    await agent.emitMessagesSnapshot(runId, messages);
    await agent.emitRunFinished(runId, {});

    expect(copilotKitCore.getRunIdForMessage("agent1", "thread1", "msg1")).toBe(
      runId,
    );
    expect(copilotKitCore.getRunIdForMessage("agent1", "thread1", "msg2")).toBe(
      runId,
    );
    expect(copilotKitCore.getRunIdForMessage("agent1", "thread1", "msg3")).toBe(
      runId,
    );
  });

  it("keeps a repeated snapshot message associated with the run where it first appeared", async () => {
    const firstMessage: Message = {
      id: "message-from-run-1",
      role: "user",
      content: "First question",
    };
    const secondMessage: Message = {
      id: "message-from-run-2",
      role: "assistant",
      content: "Second answer",
    };

    await agent.emitRunStarted("run1", {});
    await agent.emitMessagesSnapshot("run1", [firstMessage]);
    await agent.emitRunFinished("run1", {});

    await agent.emitRunStarted("run2", {});
    await agent.emitMessagesSnapshot("run2", [firstMessage, secondMessage]);
    await agent.emitRunFinished("run2", {});

    expect(
      copilotKitCore.getRunIdForMessage("agent1", "thread1", firstMessage.id),
    ).toBe("run1");
    expect(
      copilotKitCore.getRunIdForMessage("agent1", "thread1", secondMessage.id),
    ).toBe("run2");
  });

  it("should track messages across multiple runs", async () => {
    const msg1: Message = { id: "msg1", role: "user", content: "Run 1" };
    const msg2: Message = { id: "msg2", role: "user", content: "Run 2" };
    const msg3: Message = { id: "msg3", role: "user", content: "Run 3" };

    await agent.emitRunStarted("run1", {});
    await agent.emitNewMessage("run1", msg1);
    await agent.emitRunFinished("run1", {});

    await agent.emitRunStarted("run2", {});
    await agent.emitNewMessage("run2", msg2);
    await agent.emitRunFinished("run2", {});

    await agent.emitRunStarted("run3", {});
    await agent.emitNewMessage("run3", msg3);
    await agent.emitRunFinished("run3", {});

    expect(copilotKitCore.getRunIdForMessage("agent1", "thread1", "msg1")).toBe(
      "run1",
    );
    expect(copilotKitCore.getRunIdForMessage("agent1", "thread1", "msg2")).toBe(
      "run2",
    );
    expect(copilotKitCore.getRunIdForMessage("agent1", "thread1", "msg3")).toBe(
      "run3",
    );
  });

  it("should return undefined for non-existent message", () => {
    const runId = copilotKitCore.getRunIdForMessage(
      "agent1",
      "thread1",
      "non-existent-msg",
    );
    expect(runId).toBeUndefined();
  });

  it("should handle messages with tool calls", async () => {
    const runId = "run1";
    const message: Message = {
      id: "msg1",
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: "tool1",
          type: "function",
          function: {
            name: "searchWeb",
            arguments: JSON.stringify({ query: "test" }),
          },
        },
      ],
    };

    await agent.emitRunStarted(runId, {});
    await agent.emitNewMessage(runId, message);
    await agent.emitRunFinished(runId, {});

    const associatedRunId = copilotKitCore.getRunIdForMessage(
      "agent1",
      "thread1",
      "msg1",
    );
    expect(associatedRunId).toBe(runId);
  });
});

describe("StateManager - Multiple Agents and Threads", () => {
  let copilotKitCore: CopilotKitCore;
  let agent1: EventEmittingMockAgent;
  let agent2: EventEmittingMockAgent;

  beforeEach(() => {
    copilotKitCore = new CopilotKitCore({});
    agent1 = new EventEmittingMockAgent("agent1", "thread1");
    agent2 = new EventEmittingMockAgent("agent2", "thread2");
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "agent1",
      agent: agent1 as any,
    });
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "agent2",
      agent: agent2 as any,
    });
  });

  it("should track state for multiple agents independently", async () => {
    const agent1State = { agentName: "agent1", count: 1 };
    const agent2State = { agentName: "agent2", count: 2 };

    await agent1.emitRunStarted("run1", agent1State);
    await agent1.emitRunFinished("run1", agent1State);

    await agent2.emitRunStarted("run1", agent2State);
    await agent2.emitRunFinished("run1", agent2State);

    expect(copilotKitCore.getStateByRun("agent1", "thread1", "run1")).toEqual(
      agent1State,
    );
    expect(copilotKitCore.getStateByRun("agent2", "thread2", "run1")).toEqual(
      agent2State,
    );
  });

  it("should track messages for multiple agents independently", async () => {
    const msg1: Message = { id: "msg1", role: "user", content: "Agent 1" };
    const msg2: Message = { id: "msg2", role: "user", content: "Agent 2" };

    await agent1.emitRunStarted("run1", {});
    await agent1.emitNewMessage("run1", msg1);
    await agent1.emitRunFinished("run1", {});

    await agent2.emitRunStarted("run1", {});
    await agent2.emitNewMessage("run1", msg2);
    await agent2.emitRunFinished("run1", {});

    expect(copilotKitCore.getRunIdForMessage("agent1", "thread1", "msg1")).toBe(
      "run1",
    );
    expect(copilotKitCore.getRunIdForMessage("agent2", "thread2", "msg2")).toBe(
      "run1",
    );
    // Cross-agent lookups should return undefined
    expect(
      copilotKitCore.getRunIdForMessage("agent1", "thread1", "msg2"),
    ).toBeUndefined();
    expect(
      copilotKitCore.getRunIdForMessage("agent2", "thread2", "msg1"),
    ).toBeUndefined();
  });

  it("should handle same agent with multiple threads", async () => {
    // Create first instance with thread-a
    const agent3ThreadA = new EventEmittingMockAgent("agent3", "thread-a");
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "agent3",
      agent: agent3ThreadA as any,
    });

    // Create second instance without agentId initially, then assign it after registration
    const agent3ThreadB = new EventEmittingMockAgent("", "thread-b");
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "agent3-threadb",
      agent: agent3ThreadB as any,
    });

    const threadAState = { thread: "a", count: 1 };
    const threadBState = { thread: "b", count: 2 };

    await agent3ThreadA.emitRunStarted("run1", threadAState);
    await agent3ThreadA.emitRunFinished("run1", threadAState);

    await agent3ThreadB.emitRunStarted("run1", threadBState);
    await agent3ThreadB.emitRunFinished("run1", threadBState);

    expect(copilotKitCore.getStateByRun("agent3", "thread-a", "run1")).toEqual(
      threadAState,
    );
    expect(
      copilotKitCore.getStateByRun("agent3-threadb", "thread-b", "run1"),
    ).toEqual(threadBState);
  });
});

describe("StateManager - State Isolation", () => {
  let copilotKitCore: CopilotKitCore;
  let agent: EventEmittingMockAgent;

  beforeEach(() => {
    copilotKitCore = new CopilotKitCore({});
    agent = new EventEmittingMockAgent("agent1", "thread1");
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "agent1",
      agent: agent as any,
    });
  });

  it("should deep copy state to prevent external mutations", async () => {
    const runId = "run1";
    const state = { nested: { count: 1 }, items: [1, 2, 3] };

    await agent.emitRunStarted(runId, state);

    const retrievedState = copilotKitCore.getStateByRun(
      "agent1",
      "thread1",
      runId,
    ) as any;

    // Mutate the retrieved state
    retrievedState.nested.count = 999;
    retrievedState.items.push(4);

    // Original stored state should be unchanged
    const retrievedAgain = copilotKitCore.getStateByRun(
      "agent1",
      "thread1",
      runId,
    ) as any;
    expect(retrievedAgain.nested.count).toBe(1);
    expect(retrievedAgain.items).toEqual([1, 2, 3]);
  });

  it("should handle complex nested state objects", async () => {
    const runId = "run1";
    const complexState = {
      user: {
        id: "123",
        profile: {
          name: "Alice",
          settings: {
            theme: "dark",
            notifications: true,
          },
        },
      },
      conversations: [
        { id: "conv1", messages: 5 },
        { id: "conv2", messages: 3 },
      ],
      metadata: {
        timestamp: 1234567890,
        version: "1.0",
      },
    };

    await agent.emitRunStarted(runId, complexState);

    const storedState = copilotKitCore.getStateByRun(
      "agent1",
      "thread1",
      runId,
    );
    expect(storedState).toEqual(complexState);
  });

  it("should handle state with null and undefined values", async () => {
    const runId = "run1";
    const state = {
      nullValue: null,
      undefinedValue: undefined,
      zeroValue: 0,
      emptyString: "",
      falseValue: false,
    };

    await agent.emitRunStarted(runId, state);

    const storedState = copilotKitCore.getStateByRun(
      "agent1",
      "thread1",
      runId,
    ) as any;
    expect(storedState.nullValue).toBeNull();
    // Note: undefined may not survive JSON serialization
    expect(storedState.zeroValue).toBe(0);
    expect(storedState.emptyString).toBe("");
    expect(storedState.falseValue).toBe(false);
  });
});

describe("StateManager - Edge Cases", () => {
  let copilotKitCore: CopilotKitCore;

  beforeEach(() => {
    copilotKitCore = new CopilotKitCore({});
  });

  it("should handle agent without agentId gracefully", async () => {
    const agent = new EventEmittingMockAgent("", "thread1");
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "test",
      agent: agent as any,
    });

    // Agent will get assigned "test" as its agentId during registration
    // So it should actually track the state under "test"
    await agent.emitRunStarted("run1", { count: 1 });

    // The state should be tracked under the assigned agentId "test"
    const state = copilotKitCore.getStateByRun("test", "thread1", "run1");
    expect(state).toEqual({ count: 1 });
  });

  it("should handle empty state object", async () => {
    const agent = new EventEmittingMockAgent("agent1", "thread1");
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "agent1",
      agent: agent as any,
    });

    await agent.emitRunStarted("run1", {});
    await agent.emitRunFinished("run1", {});

    const storedState = copilotKitCore.getStateByRun(
      "agent1",
      "thread1",
      "run1",
    );
    // Empty state {} is not persisted — callers receive undefined, which allows
    // renderers to distinguish "no snapshot received" from a real empty state.
    expect(storedState).toBeUndefined();
  });

  it("should handle rapid successive runs", async () => {
    const agent = new EventEmittingMockAgent("agent1", "thread1");
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "agent1",
      agent: agent as any,
    });

    // Fire multiple runs rapidly
    const promises = [];
    for (let i = 0; i < 10; i++) {
      const runId = `run${i}`;
      const state = { count: i };
      promises.push(
        agent
          .emitRunStarted(runId, state)
          .then(() => agent.emitRunFinished(runId, state)),
      );
    }

    await Promise.all(promises);

    // All runs should be tracked correctly
    for (let i = 0; i < 10; i++) {
      const storedState = copilotKitCore.getStateByRun(
        "agent1",
        "thread1",
        `run${i}`,
      );
      expect(storedState).toEqual({ count: i });
    }
  });

  it("associates a message without input only while a run is active", async () => {
    const agent = new EventEmittingMockAgent("agent1", "thread1");
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "agent1",
      agent,
    });

    const activeRunMessage: Message = {
      id: "active-run-message",
      role: "user",
      content: "During the run",
    };
    const afterRunMessage: Message = {
      id: "after-run-message",
      role: "user",
      content: "After the run",
    };

    await agent.emitRunStarted("run1", {});
    await agent.emitNewMessageWithoutInput(activeRunMessage);
    await agent.emitRunFinished("run1", {});
    await agent.emitNewMessageWithoutInput(afterRunMessage);

    expect(
      copilotKitCore.getRunIdForMessage(
        "agent1",
        "thread1",
        activeRunMessage.id,
      ),
    ).toBe("run1");
    expect(
      copilotKitCore.getRunIdForMessage(
        "agent1",
        "thread1",
        afterRunMessage.id,
      ),
    ).toBeUndefined();
  });

  it("ignores lifecycle callbacks captured before a replacement agent took the id", async () => {
    const replaced = new EventEmittingMockAgent("agent1", "thread1");
    const subscribeSpy = vi.spyOn(replaced, "subscribe");
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "agent1",
      agent: replaced,
    });
    const staleSubscriber = subscribeSpy.mock.calls[0]?.[0] as
      | AgentSubscriber
      | undefined;
    if (!staleSubscriber?.onRunStartedEvent) {
      throw new Error("Expected StateManager to subscribe to the agent");
    }

    // A DIFFERENT instance taking over the id replaces StateManager's
    // subscription. The pipeline of the agent that was replaced may already
    // have captured the old callback and can still invoke it afterwards, so the
    // old one has to be inert.
    const current = new EventEmittingMockAgent("agent1", "thread1");
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "agent1",
      agent: current,
    });

    const staleInput: RunAgentInput = {
      threadId: "thread1",
      runId: "stale-run",
      state: { source: "stale" },
      messages: [],
      tools: [],
      context: [],
    };
    await staleSubscriber.onRunStartedEvent({
      event: {
        type: EventType.RUN_STARTED,
        threadId: "thread1",
        runId: "stale-run",
      },
      messages: [],
      state: staleInput.state,
      agent: replaced,
      input: staleInput,
    });

    expect(
      copilotKitCore.getStateByRun("agent1", "thread1", "stale-run"),
    ).toBeUndefined();

    await current.emitRunStarted("current-run", { source: "current" });
    expect(
      copilotKitCore.getStateByRun("agent1", "thread1", "current-run"),
    ).toEqual({ source: "current" });
  });

  it("keeps a live subscription when the same agent instance is re-registered", async () => {
    const agent = new EventEmittingMockAgent("agent1", "thread1");
    const subscribeSpy = vi.spyOn(agent, "subscribe");
    copilotKitCore.addAgent__unsafe_dev_only({ id: "agent1", agent });
    const subscriber = subscribeSpy.mock.calls[0]?.[0] as
      | AgentSubscriber
      | undefined;
    if (!subscriber?.onRunStartedEvent) {
      throw new Error("Expected StateManager to subscribe to the agent");
    }

    // Re-announcing the SAME instance replaces nothing, so there is nothing to
    // revoke. Tearing the subscription down here would silently detach a run
    // that is still streaming: the ag-ui pipeline captured its subscriber list
    // at run start and never sees the replacement. Callers re-announce an
    // unchanged agent routinely — a header change, a transport change, an
    // `/info` re-settle, the mid-session recovery re-sync.
    copilotKitCore.addAgent__unsafe_dev_only({ id: "agent1", agent });
    expect(subscribeSpy).toHaveBeenCalledTimes(1);

    const input: RunAgentInput = {
      threadId: "thread1",
      runId: "open-run",
      state: { source: "still-streaming" },
      messages: [],
      tools: [],
      context: [],
    };
    await subscriber.onRunStartedEvent({
      event: {
        type: EventType.RUN_STARTED,
        threadId: "thread1",
        runId: "open-run",
      },
      messages: [],
      state: input.state,
      agent,
      input,
    });

    expect(
      copilotKitCore.getStateByRun("agent1", "thread1", "open-run"),
    ).toEqual({ source: "still-streaming" });
  });
});

describe("StateManager - RunErrorEvent Handling", () => {
  let copilotKitCore: CopilotKitCore;
  let agent: EventEmittingMockAgent;

  beforeEach(() => {
    copilotKitCore = new CopilotKitCore({});
    agent = new EventEmittingMockAgent("agent1", "thread1", { count: 0 });
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "agent1",
      agent: agent as any,
    });
  });

  it("should track state when run errors", async () => {
    const runId = "run1";
    const errorState = { count: 1, error: true };

    await agent.emitRunStarted(runId, { count: 1 });
    await agent.emitRunErrorEvent(
      runId,
      errorState,
      "something failed",
      "bad_request",
    );

    const storedState = copilotKitCore.getStateByRun(
      "agent1",
      "thread1",
      runId,
    );
    expect(storedState).toEqual(errorState);
  });

  it("should allow a new run after a run error (runFinished resets)", async () => {
    // First run errors out
    const run1Id = "run1";
    const run1State = { count: 1, status: "error" };

    await agent.emitRunStarted(run1Id, { count: 1 });
    await agent.emitRunErrorEvent(run1Id, run1State, "oops", "internal");

    const storedRun1 = copilotKitCore.getStateByRun(
      "agent1",
      "thread1",
      run1Id,
    );
    expect(storedRun1).toEqual(run1State);

    // Second run succeeds — verifies runFinished flag was set by error
    // and resets on the next RUN_STARTED
    const run2Id = "run2";
    const run2State = { count: 2, status: "completed" };

    await agent.emitRunStarted(run2Id, { count: 2 });
    await agent.emitRunFinished(run2Id, run2State);

    const storedRun2 = copilotKitCore.getStateByRun(
      "agent1",
      "thread1",
      run2Id,
    );
    expect(storedRun2).toEqual(run2State);

    // Both runs are tracked independently
    const runIds = copilotKitCore.getRunIdsForThread("agent1", "thread1");
    expect(runIds).toHaveLength(2);
    expect(runIds).toContain(run1Id);
    expect(runIds).toContain(run2Id);
  });
});

describe("StateManager - Real-world Scenarios", () => {
  let copilotKitCore: CopilotKitCore;
  let agent: EventEmittingMockAgent;

  beforeEach(() => {
    copilotKitCore = new CopilotKitCore({});
    agent = new EventEmittingMockAgent("chatbot", "user-session-123");
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "chatbot",
      agent: agent as any,
    });
  });

  it("should track a complete conversation flow", async () => {
    // First run - user asks a question
    const run1Id = randomUUID();
    await agent.emitRunStarted(run1Id, { conversationContext: "greeting" });

    const msg1: Message = { id: randomUUID(), role: "user", content: "Hello" };
    await agent.emitNewMessage(run1Id, msg1);

    const msg2: Message = {
      id: randomUUID(),
      role: "assistant",
      content: "Hi! How can I help?",
    };
    await agent.emitNewMessage(run1Id, msg2);

    await agent.emitRunFinished(run1Id, {
      conversationContext: "greeting",
      messageCount: 2,
    });

    // Second run - user asks for help
    const run2Id = randomUUID();
    await agent.emitRunStarted(run2Id, {
      conversationContext: "help_request",
      messageCount: 2,
    });

    const msg3: Message = {
      id: randomUUID(),
      role: "user",
      content: "I need help with my order",
    };
    await agent.emitNewMessage(run2Id, msg3);

    await agent.emitStateSnapshot(run2Id, {
      conversationContext: "help_request",
      topic: "orders",
    });

    const msg4: Message = {
      id: randomUUID(),
      role: "assistant",
      content: "I can help with that!",
    };
    await agent.emitNewMessage(run2Id, msg4);

    await agent.emitRunFinished(run2Id, {
      conversationContext: "help_request",
      topic: "orders",
      messageCount: 4,
    });

    // Verify all messages are associated correctly
    expect(
      copilotKitCore.getRunIdForMessage("chatbot", "user-session-123", msg1.id),
    ).toBe(run1Id);
    expect(
      copilotKitCore.getRunIdForMessage("chatbot", "user-session-123", msg2.id),
    ).toBe(run1Id);
    expect(
      copilotKitCore.getRunIdForMessage("chatbot", "user-session-123", msg3.id),
    ).toBe(run2Id);
    expect(
      copilotKitCore.getRunIdForMessage("chatbot", "user-session-123", msg4.id),
    ).toBe(run2Id);

    // Verify states are tracked correctly
    const run1State = copilotKitCore.getStateByRun(
      "chatbot",
      "user-session-123",
      run1Id,
    );
    expect(run1State).toMatchObject({
      conversationContext: "greeting",
      messageCount: 2,
    });

    const run2State = copilotKitCore.getStateByRun(
      "chatbot",
      "user-session-123",
      run2Id,
    );
    expect(run2State).toMatchObject({
      conversationContext: "help_request",
      topic: "orders",
      messageCount: 4,
    });

    // Verify we can list all runs
    const runIds = copilotKitCore.getRunIdsForThread(
      "chatbot",
      "user-session-123",
    );
    expect(runIds).toHaveLength(2);
    expect(runIds).toContain(run1Id);
    expect(runIds).toContain(run2Id);
  });

  it("should handle tool execution flow with state changes", async () => {
    const runId = randomUUID();

    await agent.emitRunStarted(runId, { step: "initial", toolsExecuted: [] });

    const userMsg: Message = {
      id: randomUUID(),
      role: "user",
      content: "Search for cats",
    };
    await agent.emitNewMessage(runId, userMsg);

    // Agent calls a tool
    const toolCallMsg: Message = {
      id: randomUUID(),
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: "tool-call-1",
          type: "function",
          function: {
            name: "searchWeb",
            arguments: JSON.stringify({ query: "cats" }),
          },
        },
      ],
    };
    await agent.emitNewMessage(runId, toolCallMsg);

    // Update state after tool call
    await agent.emitStateDelta(runId, [], {
      step: "tool_called",
      toolsExecuted: ["searchWeb"],
      lastToolCall: "tool-call-1",
    });

    // Tool result comes back
    const toolResultMsg: Message = {
      id: randomUUID(),
      role: "tool",
      content: "Found 10 results about cats",
      toolCallId: "tool-call-1",
    };
    await agent.emitNewMessage(runId, toolResultMsg);

    // Final response
    const responseMsg: Message = {
      id: randomUUID(),
      role: "assistant",
      content: "I found information about cats for you!",
    };
    await agent.emitNewMessage(runId, responseMsg);

    await agent.emitRunFinished(runId, {
      step: "completed",
      toolsExecuted: ["searchWeb"],
      totalMessages: 4,
    });

    // Verify all messages are associated
    expect(
      copilotKitCore.getRunIdForMessage(
        "chatbot",
        "user-session-123",
        userMsg.id,
      ),
    ).toBe(runId);
    expect(
      copilotKitCore.getRunIdForMessage(
        "chatbot",
        "user-session-123",
        toolCallMsg.id,
      ),
    ).toBe(runId);
    expect(
      copilotKitCore.getRunIdForMessage(
        "chatbot",
        "user-session-123",
        toolResultMsg.id,
      ),
    ).toBe(runId);
    expect(
      copilotKitCore.getRunIdForMessage(
        "chatbot",
        "user-session-123",
        responseMsg.id,
      ),
    ).toBe(runId);

    // Verify final state
    const finalState = copilotKitCore.getStateByRun(
      "chatbot",
      "user-session-123",
      runId,
    );
    expect(finalState).toMatchObject({
      step: "completed",
      toolsExecuted: ["searchWeb"],
      totalMessages: 4,
    });
  });
});
