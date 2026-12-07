import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { CopilotKitCore } from "../core";
import type { FrontendTool } from "../types";
import {
  wrapToolResultWithFollowUp,
  unwrapPerCallFollowUp,
} from "../core/tool-result-content";
import {
  MockAgent,
  getAssistantMessage,
  createToolCallMessage,
  createToolResultMessage,
  createTool,
  createMultipleToolCallsMessage,
} from "./test-utils";

/**
 * Per-call follow-up overrides (CopilotKit/CopilotKit#3206).
 *
 * `respond(result, { followUp })` resolves the handler promise with a tagged
 * wrapper; core unwraps it, uses the bare result for the tool message, and
 * lets the per-call value decide the follow-up for that one call. These
 * tests drive the full `runAgent` path with the MockAgent harness.
 */
describe("RunHandler per-call followUp (#3206)", () => {
  let copilotKitCore: CopilotKitCore;

  beforeEach(() => {
    copilotKitCore = new CopilotKitCore({});
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Run once; on the follow-up run (if any) answer with no new messages. */
  async function runWithFollowUpStub(agent: MockAgent) {
    let callCount = 0;
    agent.runAgentCallback = () => {
      callCount++;
      if (callCount === 2) {
        agent.setNewMessages([]);
      }
    };
    return copilotKitCore.runAgent({ agent: agent as any });
  }

  function addAgent(agent: MockAgent) {
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "test",
      agent: agent as any,
    });
  }

  it("per-call followUp: false overrides a registered followUp: true", async () => {
    const tool = createTool({
      name: "overrideFalseTool",
      handler: vi.fn(async () => wrapToolResultWithFollowUp("rejected", false)),
      followUp: true,
    });
    copilotKitCore.addTool(tool);

    const message = createToolCallMessage("overrideFalseTool");
    const agent = new MockAgent({ newMessages: [message] });
    addAgent(agent);

    await runWithFollowUpStub(agent);

    expect(agent.runAgentCalls).toHaveLength(1);
    const toolMessages = agent.messages.filter((m) => m.role === "tool");
    expect(toolMessages).toHaveLength(1);
    // The wrapper never lands in the transcript: only the bare result does.
    expect(toolMessages[0]?.content).toBe("rejected");
  });

  it("per-call string follow-up injects one user message and re-runs once", async () => {
    const tool = createTool({
      name: "overrideStringTool",
      handler: vi.fn(async () =>
        wrapToolResultWithFollowUp("rejected", "please try again"),
      ),
      followUp: false,
    });
    copilotKitCore.addTool(tool);

    const message = createToolCallMessage("overrideStringTool");
    const agent = new MockAgent({ newMessages: [message] });
    addAgent(agent);

    await runWithFollowUpStub(agent);

    expect(agent.runAgentCalls).toHaveLength(2);
    expect(agent.messages.map((m) => m.role)).toEqual([
      "assistant",
      "tool",
      "user",
    ]);
    const userMessages = agent.messages.filter((m) => m.role === "user");
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0]?.content).toBe("please try again");
    expect(agent.messages.find((m) => m.role === "tool")?.content).toBe(
      "rejected",
    );
  });

  it("two string follow-ups in one batch append [assistant, tool, tool, user, user]", async () => {
    const toolA = createTool({
      name: "batchToolA",
      handler: vi.fn(async () =>
        wrapToolResultWithFollowUp("result-a", "first note"),
      ),
      followUp: false,
    });
    const toolB = createTool({
      name: "batchToolB",
      handler: vi.fn(async () =>
        wrapToolResultWithFollowUp("result-b", "second note"),
      ),
      followUp: false,
    });
    copilotKitCore.addTool(toolA);
    copilotKitCore.addTool(toolB);

    const message = createMultipleToolCallsMessage([
      { name: "batchToolA" },
      { name: "batchToolB" },
    ]);
    const agent = new MockAgent({ newMessages: [message] });
    addAgent(agent);

    await runWithFollowUpStub(agent);

    // Exactly one re-run for the whole batch, not one per string.
    expect(agent.runAgentCalls).toHaveLength(2);
    expect(agent.messages.map((m) => m.role)).toEqual([
      "assistant",
      "tool",
      "tool",
      "user",
      "user",
    ]);
    expect(
      agent.messages.filter((m) => m.role === "tool").map((m) => m.content),
    ).toEqual(["result-a", "result-b"]);
    expect(
      agent.messages.filter((m) => m.role === "user").map((m) => m.content),
    ).toEqual(["first note", "second note"]);
  });

  it("two concurrent responses for the same tool each own their follow-up", async () => {
    const tool = createTool({
      name: "sameTool",
      handler: vi.fn(async (args: { which: number }) =>
        args.which === 1
          ? wrapToolResultWithFollowUp("a", false)
          : wrapToolResultWithFollowUp("b", "go on"),
      ),
      followUp: true,
    });
    copilotKitCore.addTool(tool);

    const message = createMultipleToolCallsMessage([
      { name: "sameTool", args: { which: 1 } },
      { name: "sameTool", args: { which: 2 } },
    ]);
    const agent = new MockAgent({ newMessages: [message] });
    addAgent(agent);

    await runWithFollowUpStub(agent);

    expect(agent.runAgentCalls).toHaveLength(2);
    expect(
      agent.messages.filter((m) => m.role === "tool").map((m) => m.content),
    ).toEqual(["a", "b"]);
    expect(
      agent.messages.filter((m) => m.role === "user").map((m) => m.content),
    ).toEqual(["go on"]);
  });

  it("a registered string followUp injects a user message", async () => {
    const tool = createTool({
      name: "registeredStringTool",
      handler: vi.fn(async () => "ok"),
      followUp: "note this",
    });
    copilotKitCore.addTool(tool);

    const message = createToolCallMessage("registeredStringTool");
    const agent = new MockAgent({ newMessages: [message] });
    addAgent(agent);

    await runWithFollowUpStub(agent);

    expect(agent.runAgentCalls).toHaveLength(2);
    expect(
      agent.messages.filter((m) => m.role === "user").map((m) => m.content),
    ).toEqual(["note this"]);
  });

  it("registered followUp: true re-runs without injecting a message", async () => {
    const tool = createTool({
      name: "registeredTrueTool",
      handler: vi.fn(async () => "ok"),
      followUp: true,
    });
    copilotKitCore.addTool(tool);

    const message = createToolCallMessage("registeredTrueTool");
    const agent = new MockAgent({ newMessages: [message] });
    addAgent(agent);

    await runWithFollowUpStub(agent);

    expect(agent.runAgentCalls).toHaveLength(2);
    expect(agent.messages.filter((m) => m.role === "user")).toHaveLength(0);
  });

  it("a handler error suppresses a registered string follow-up", async () => {
    const tool = createTool({
      name: "errorTool",
      handler: vi.fn(async () => {
        throw new Error("boom");
      }),
      followUp: "never injected",
    });
    copilotKitCore.addTool(tool);

    const message = createToolCallMessage("errorTool");
    const agent = new MockAgent({ newMessages: [message] });
    addAgent(agent);

    await runWithFollowUpStub(agent);

    expect(agent.runAgentCalls).toHaveLength(1);
    expect(agent.messages.filter((m) => m.role === "user")).toHaveLength(0);
  });

  it("a plain object that looks like a wrapper is not unwrapped", async () => {
    const tool = createTool({
      name: "plainObjectTool",
      handler: vi.fn(async () => ({ result: "x", followUp: false })),
      followUp: true,
    });
    copilotKitCore.addTool(tool);

    const message = createToolCallMessage("plainObjectTool");
    const agent = new MockAgent({ newMessages: [message] });
    addAgent(agent);

    await runWithFollowUpStub(agent);

    const toolMessages = agent.messages.filter((m) => m.role === "tool");
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0]?.content).toBe(
      JSON.stringify({ result: "x", followUp: false }),
    );
  });

  it("a wildcard tool honors a per-call override", async () => {
    const wildcard: FrontendTool = {
      name: "*",
      description: "catch-all",
      handler: vi.fn(async () =>
        wrapToolResultWithFollowUp("wild result", false),
      ),
      followUp: true,
    };
    copilotKitCore.addTool(wildcard);

    const message = createToolCallMessage("anythingTool");
    const agent = new MockAgent({ newMessages: [message] });
    addAgent(agent);

    await runWithFollowUpStub(agent);

    expect(agent.runAgentCalls).toHaveLength(1);
    const toolMessages = agent.messages.filter((m) => m.role === "tool");
    expect(toolMessages).toHaveLength(1);
    expect(toolMessages[0]?.content).toBe("wild result");
  });

  describe("runTool", () => {
    it("accepts followUp: true as generate", async () => {
      const tool = createTool({
        name: "progTool",
        handler: vi.fn(async () => "done"),
        followUp: false,
      });
      copilotKitCore.addTool(tool);
      const agent = new MockAgent({});
      addAgent(agent);

      const result = await copilotKitCore.runTool({
        name: "progTool",
        agentId: "test",
        followUp: true,
      });

      expect(result.result).toBe("done");
      expect(agent.runAgentCalls).toHaveLength(1);
    });

    it("a per-call override from the handler wins over the runTool parameter", async () => {
      const tool = createTool({
        name: "progOverrideTool",
        handler: vi.fn(async () => wrapToolResultWithFollowUp("done", false)),
        followUp: true,
      });
      copilotKitCore.addTool(tool);
      const agent = new MockAgent({});
      addAgent(agent);

      const result = await copilotKitCore.runTool({
        name: "progOverrideTool",
        agentId: "test",
        followUp: "generate",
      });

      expect(result.result).toBe("done");
      expect(agent.runAgentCalls).toHaveLength(0);
    });
  });

  describe("replay of a stored tool result", () => {
    it("falls back to the registered followUp (string is injected)", async () => {
      const tool = createTool({
        name: "replayTool",
        handler: vi.fn(async () => "must not run"),
        followUp: "remember this",
      });
      copilotKitCore.addTool(tool);

      const message = createToolCallMessage("replayTool");
      const toolCallId = getAssistantMessage(message).toolCalls![0]!.id;
      const stored = createToolResultMessage(toolCallId, "stored result");
      const agent = new MockAgent({
        messages: [stored],
        newMessages: [message],
      });
      (agent as any).pendingInterrupts = [
        { id: "int-1", reason: "tool_call", toolCallId },
      ];
      addAgent(agent);

      await runWithFollowUpStub(agent);

      expect(tool.handler).not.toHaveBeenCalled();
      expect(
        agent.messages.filter((m) => m.role === "user").map((m) => m.content),
      ).toEqual(["remember this"]);
    });

    it("falls back to the registered followUp: false (no re-run)", async () => {
      const tool = createTool({
        name: "replayNoFollowUpTool",
        handler: vi.fn(async () => "must not run"),
        followUp: false,
      });
      copilotKitCore.addTool(tool);

      const message = createToolCallMessage("replayNoFollowUpTool");
      const toolCallId = getAssistantMessage(message).toolCalls![0]!.id;
      const stored = createToolResultMessage(toolCallId, "stored result");
      const agent = new MockAgent({
        messages: [stored],
        newMessages: [message],
      });
      (agent as any).pendingInterrupts = [
        { id: "int-1", reason: "tool_call", toolCallId },
      ];
      addAgent(agent);

      await runWithFollowUpStub(agent);

      expect(tool.handler).not.toHaveBeenCalled();
      expect(agent.runAgentCalls).toHaveLength(1);
      expect(agent.messages.filter((m) => m.role === "user")).toHaveLength(0);
    });
  });

  it("keeps the [assistant, tool, tool, user, user] order with mixed overrides", async () => {
    const toolA = createTool({
      name: "mixedToolA",
      handler: vi.fn(async () => "plain-a"),
      followUp: "from registration",
    });
    const toolB = createTool({
      name: "mixedToolB",
      handler: vi.fn(async () =>
        wrapToolResultWithFollowUp("plain-b", "from respond"),
      ),
      followUp: false,
    });
    copilotKitCore.addTool(toolA);
    copilotKitCore.addTool(toolB);

    const message = createMultipleToolCallsMessage([
      { name: "mixedToolA" },
      { name: "mixedToolB" },
    ]);
    const agent = new MockAgent({ newMessages: [message] });
    addAgent(agent);

    await runWithFollowUpStub(agent);

    expect(agent.runAgentCalls).toHaveLength(2);
    expect(agent.messages.map((m) => m.role)).toEqual([
      "assistant",
      "tool",
      "tool",
      "user",
      "user",
    ]);
    expect(
      agent.messages.filter((m) => m.role === "user").map((m) => m.content),
    ).toEqual(["from registration", "from respond"]);
  });
});

describe("tool-result-content per-call follow-up wrapper", () => {
  it("round-trips through wrap/unwrap and leaves plain results alone", () => {
    expect(unwrapPerCallFollowUp("plain")).toEqual({ result: "plain" });
    expect(unwrapPerCallFollowUp({ result: "x", followUp: false })).toEqual({
      result: { result: "x", followUp: false },
    });
    expect(
      unwrapPerCallFollowUp(wrapToolResultWithFollowUp("v", "note")),
    ).toEqual({ result: "v", followUp: "note" });
  });

  it("keeps the wrapper out of JSON.stringify output", () => {
    const wrapped = wrapToolResultWithFollowUp("v", false);
    expect(JSON.stringify(wrapped)).toBe(JSON.stringify({ result: "v" }));
  });
});
