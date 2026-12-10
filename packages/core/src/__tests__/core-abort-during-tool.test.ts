import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { CopilotKitCore } from "../core";
import {
  MockAgent,
  createToolCallMessage,
  createAssistantMessage,
  createTool,
} from "./test-utils";

describe("CopilotKitCore - abort during tool execution", () => {
  let copilotKitCore: CopilotKitCore;

  beforeEach(() => {
    copilotKitCore = new CopilotKitCore({});
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(["slowTool", "*"])(
    "does not start %s after stopping while a start subscriber is pending",
    async (name) => {
      const agent = new MockAgent({ agentId: "test" });
      copilotKitCore.addAgent__unsafe_dev_only({
        id: "test",
        agent: agent as any,
      });
      const handler = vi.fn(async () => "done");
      copilotKitCore.addTool(createTool({ name, handler, followUp: true }));
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      let started!: () => void;
      const start = new Promise<void>((resolve) => {
        started = resolve;
      });
      const onToolExecutionEnd = vi.fn();
      const onError = vi.fn();
      copilotKitCore.subscribe({
        onToolExecutionStart: async () => {
          started();
          await pending;
        },
        onToolExecutionEnd,
        onError,
      });
      agent.setNewMessages([createToolCallMessage("slowTool")]);

      const run = copilotKitCore.runAgent({ agent: agent as any });
      await start;
      copilotKitCore.stopAgent({ agent: agent as any });
      release();
      await run;

      expect(handler).not.toHaveBeenCalled();
      expect(agent.runAgentCalls).toHaveLength(1);
      expect(onError).not.toHaveBeenCalled();
      expect(onToolExecutionEnd).toHaveBeenCalledOnce();
      expect(onToolExecutionEnd).toHaveBeenCalledWith(
        expect.objectContaining({
          error: "Tool execution aborted",
          result: "",
        }),
      );
    },
  );

  it("does not cancel a new runTool call with an earlier stopped run's signal, while still cancelling in-flight runTool on stopAgent", async () => {
    const agent = new MockAgent({ agentId: "test" });
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "test",
      agent: agent as any,
    });
    const slowHandler = vi.fn(async () => "slow-done");
    const manualHandler = vi.fn(async () => "manual-done");
    copilotKitCore.addTool(
      createTool({ name: "slowTool", handler: slowHandler }),
    );
    copilotKitCore.addTool(
      createTool({ name: "manualTool", handler: manualHandler }),
    );

    let releaseSlowStart!: () => void;
    const slowStartPending = new Promise<void>((resolve) => {
      releaseSlowStart = resolve;
    });
    let slowStarted!: () => void;
    const slowStart = new Promise<void>((resolve) => {
      slowStarted = resolve;
    });

    let blockManualStart = false;
    let releaseManualStart!: () => void;
    const manualStartPending = new Promise<void>((resolve) => {
      releaseManualStart = resolve;
    });
    let manualStarted!: () => void;
    const manualStart = new Promise<void>((resolve) => {
      manualStarted = resolve;
    });

    const onError = vi.fn();
    copilotKitCore.subscribe({
      onToolExecutionStart: async ({ toolName }) => {
        if (toolName === "slowTool") {
          slowStarted();
          await slowStartPending;
        } else if (toolName === "manualTool" && blockManualStart) {
          manualStarted();
          await manualStartPending;
        }
      },
      onError,
    });

    agent.setNewMessages([createToolCallMessage("slowTool")]);
    const stoppedRun = copilotKitCore.runAgent({ agent: agent as any });
    await slowStart;
    copilotKitCore.stopAgent({ agent: agent as any });

    // Manual call started while the stopped run is still settling must succeed
    const manualResult = await copilotKitCore.runTool({
      name: "manualTool",
      agentId: "test",
    });
    expect(manualHandler).toHaveBeenCalledOnce();
    expect(manualResult.result).toBe("manual-done");
    expect(manualResult.error).toBeUndefined();

    releaseSlowStart();
    await stoppedRun;
    expect(slowHandler).not.toHaveBeenCalled();

    // A subsequent manual call stopped while in flight must still abort cleanly
    blockManualStart = true;
    const abortedManual = copilotKitCore.runTool({
      name: "manualTool",
      agentId: "test",
    });
    await manualStart;
    copilotKitCore.stopAgent({ agent: agent as any });
    releaseManualStart();
    const abortedResult = await abortedManual;
    expect(manualHandler).toHaveBeenCalledOnce();
    expect(abortedResult.error).toBe("Tool execution aborted");
    expect(onError).not.toHaveBeenCalled();
  });

  it("should NOT restart the run when stopAgent is called during tool execution", async () => {
    const agent = new MockAgent({ agentId: "test" });
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "test",
      agent: agent as any,
    });

    const tool = createTool({
      name: "slowTool",
      handler: vi.fn(async () => {
        // Simulate: user clicks stop while this handler is running
        copilotKitCore.stopAgent({ agent: agent as any });
        return "Tool completed";
      }),
      followUp: true, // Would normally trigger a follow-up runAgent()
    });
    copilotKitCore.addTool(tool);

    const message = createToolCallMessage("slowTool");
    agent.setNewMessages([message]);

    // On the second runAgent call (the follow-up), return a plain message
    let callCount = 0;
    agent.runAgentCallback = () => {
      callCount++;
      if (callCount === 2) {
        agent.setNewMessages([
          createAssistantMessage({ content: "Follow-up response" }),
        ]);
      }
    };

    await copilotKitCore.runAgent({ agent: agent as any });

    // The tool handler ran
    expect(tool.handler).toHaveBeenCalledOnce();

    // But the follow-up runAgent() should NOT have been called
    // because stopAgent() was called during tool execution
    expect(agent.runAgentCalls).toHaveLength(1);
  });

  it("should pass an AbortSignal to the tool handler context", async () => {
    const agent = new MockAgent({ agentId: "test" });
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "test",
      agent: agent as any,
    });

    let receivedSignal: AbortSignal | undefined;
    const tool = createTool({
      name: "signalTool",
      handler: vi.fn(async (_args: any, context: any) => {
        receivedSignal = context.signal;
        return "done";
      }),
      followUp: false,
    });
    copilotKitCore.addTool(tool);

    const message = createToolCallMessage("signalTool");
    agent.setNewMessages([message]);

    await copilotKitCore.runAgent({ agent: agent as any });

    expect(receivedSignal).toBeInstanceOf(AbortSignal);
    expect(receivedSignal!.aborted).toBe(false);
  });

  it("should abort the signal when stopAgent is called during tool execution", async () => {
    const agent = new MockAgent({ agentId: "test" });
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "test",
      agent: agent as any,
    });

    let signalAbortedDuringHandler = false;
    const tool = createTool({
      name: "abortableTool",
      handler: vi.fn(async (_args: any, context: any) => {
        // Signal should not be aborted yet
        expect(context.signal.aborted).toBe(false);

        // Simulate: user clicks stop while handler is running
        copilotKitCore.stopAgent({ agent: agent as any });

        // Signal should now be aborted
        signalAbortedDuringHandler = context.signal.aborted;
        return "done";
      }),
      followUp: false,
    });
    copilotKitCore.addTool(tool);

    const message = createToolCallMessage("abortableTool");
    agent.setNewMessages([message]);

    await copilotKitCore.runAgent({ agent: agent as any });

    expect(signalAbortedDuringHandler).toBe(true);
  });

  it("should pass an AbortSignal to a wildcard tool handler context", async () => {
    // Wildcard tools execute through their own path, which omitted the signal
    // the named-tool path passes. A wildcard handler that waits on something —
    // a human-in-the-loop tool registered as "*" — could never see an abort.
    const agent = new MockAgent({ agentId: "test" });
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "test",
      agent: agent as any,
    });

    let receivedSignal: AbortSignal | undefined;
    const wildcardTool = createTool({
      name: "*",
      handler: vi.fn(async (_args: any, context: any) => {
        receivedSignal = context.signal;
        return "done";
      }),
      followUp: false,
    });
    copilotKitCore.addTool(wildcardTool);

    // A tool name with no specific registration, so the wildcard handles it.
    agent.setNewMessages([createToolCallMessage("unregisteredTool")]);

    await copilotKitCore.runAgent({ agent: agent as any });

    expect(wildcardTool.handler).toHaveBeenCalledOnce();
    expect(receivedSignal).toBeInstanceOf(AbortSignal);
    expect(receivedSignal!.aborted).toBe(false);
  });

  it("should abort the signal when stopAgent is called during wildcard tool execution", async () => {
    const agent = new MockAgent({ agentId: "test" });
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "test",
      agent: agent as any,
    });

    let signalAbortedDuringHandler: boolean | undefined;
    const wildcardTool = createTool({
      name: "*",
      handler: vi.fn(async (_args: any, context: any) => {
        expect(context.signal.aborted).toBe(false);
        copilotKitCore.stopAgent({ agent: agent as any });
        signalAbortedDuringHandler = context.signal.aborted;
        return "done";
      }),
      followUp: false,
    });
    copilotKitCore.addTool(wildcardTool);

    agent.setNewMessages([createToolCallMessage("unregisteredTool")]);

    await copilotKitCore.runAgent({ agent: agent as any });

    expect(signalAbortedDuringHandler).toBe(true);
  });

  it("should NOT restart the run when agent.abortRun() is called directly during tool execution", async () => {
    const agent = new MockAgent({ agentId: "test" });
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "test",
      agent: agent as any,
    });

    const tool = createTool({
      name: "slowTool2",
      handler: vi.fn(async () => {
        // Simulate: user calls agent.abortRun() directly (not via stopAgent)
        agent.abortRun();
        return "Tool completed";
      }),
      followUp: true,
    });
    copilotKitCore.addTool(tool);

    const message = createToolCallMessage("slowTool2");
    agent.setNewMessages([message]);

    let callCount = 0;
    agent.runAgentCallback = () => {
      callCount++;
      if (callCount === 2) {
        agent.setNewMessages([
          createAssistantMessage({ content: "Follow-up response" }),
        ]);
      }
    };

    await copilotKitCore.runAgent({ agent: agent as any });

    expect(tool.handler).toHaveBeenCalledOnce();
    // agent.abortRun() should also prevent the follow-up restart
    expect(agent.runAgentCalls).toHaveLength(1);
  });
});
