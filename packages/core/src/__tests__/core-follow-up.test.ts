import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { CopilotKitCore } from "../core";
import type { FrontendTool } from "../types";
import {
  MockAgent,
  createAssistantMessage,
  createToolCallMessage,
  createMultipleToolCallsMessage,
  createTool,
} from "./test-utils";

describe("CopilotKitCore.runAgent - Follow-up Logic", () => {
  let copilotKitCore: CopilotKitCore;

  beforeEach(() => {
    copilotKitCore = new CopilotKitCore({});
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("should trigger recursive call when tool.followUp is true", async () => {
    const tool = createTool({
      name: "followUpTool",
      handler: vi.fn(async () => "Result"),
      followUp: true,
    });
    copilotKitCore.addTool(tool);

    const message = createToolCallMessage("followUpTool");
    const followUpMessage = createAssistantMessage({
      content: "Follow-up response",
    });

    const agent = new MockAgent({ newMessages: [message] });
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "test",
      agent: agent as any,
    });
    let callCount = 0;
    agent.runAgentCallback = () => {
      callCount++;
      if (callCount === 2) {
        agent.setNewMessages([followUpMessage]);
      }
    };

    const result = await copilotKitCore.runAgent({ agent: agent as any });

    expect(agent.runAgentCalls).toHaveLength(2);
    expect(result.newMessages).toContain(followUpMessage);
  });

  it("should preserve the originating run ID through a frontend follow-up", async () => {
    const tool = createTool({
      name: "runIdTool",
      handler: vi.fn(async () => "Result"),
      followUp: true,
    });
    copilotKitCore.addTool(tool);

    const agent = new MockAgent({
      newMessages: [createToolCallMessage("runIdTool")],
    });
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "test",
      agent: agent as any,
    });
    agent.runAgentCallback = (input) => {
      if (agent.runAgentCalls.length === 2) {
        agent.setNewMessages([createAssistantMessage({ content: "Done" })]);
        expect(input.forwardedProps).not.toHaveProperty(
          "__copilotkit_follow_up",
        );
      }
    };

    await copilotKitCore.runAgent({
      agent: agent as any,
      runId: "logical-hitl-run",
    });

    expect(agent.runAgentCalls).toHaveLength(2);
    // The originating run is pinned on the first invocation. The follow-up
    // deliberately does NOT pin it again: reusing the id on the wire made the
    // transport treat the follow-up as a resumption of a run it had already
    // finished, so it re-delivered that run's applied half (duplicating its
    // tool calls, each duplicate carrying empty arguments) and the follow-up's
    // own tool call never reached client state.
    //
    // Logical identity is preserved a layer up instead: the continuation is
    // registered against the originating id and the state manager re-stamps its
    // events onto it, so state/message association and external tracing still
    // see ONE run. StateManager's "re-stamps a continuation onto the run it
    // continues" test covers that end.
    expect(agent.runAgentCalls[0]!.runId).toBe("logical-hitl-run");
    expect(agent.runAgentCalls[1]!.runId).toBeUndefined();
  });

  it("should not trigger recursive call when tool.followUp is false", async () => {
    const tool = createTool({
      name: "noFollowUpTool",
      handler: vi.fn(async () => "Result"),
      followUp: false,
    });
    copilotKitCore.addTool(tool);

    const message = createToolCallMessage("noFollowUpTool");
    const agent = new MockAgent({ newMessages: [message] });
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "test",
      agent: agent as any,
    });

    await copilotKitCore.runAgent({ agent: agent as any });

    expect(agent.runAgentCalls).toHaveLength(1);
  });

  it("should trigger follow-up when the tool handler throws (#8921)", async () => {
    // The error tool message is the result the model must see to tell the
    // user the action failed; without a follow-up the run ends silently.
    copilotKitCore.addTool(
      createTool({
        name: "saveFile",
        handler: vi.fn(async () => {
          throw new Error("Not enough disk space");
        }),
        // createTool defaults followUp to false; undefined exercises the
        // production default this test is about.
        followUp: undefined,
      }),
    );

    const followUpMessage = createAssistantMessage({
      content: "Saving failed: not enough disk space.",
    });
    const agent = new MockAgent({
      newMessages: [createToolCallMessage("saveFile")],
    });
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "test",
      agent: agent as any,
    });
    let callCount = 0;
    agent.runAgentCallback = () => {
      callCount++;
      if (callCount === 2) {
        agent.setNewMessages([followUpMessage]);
      }
    };

    const result = await copilotKitCore.runAgent({ agent: agent as any });

    expect(agent.runAgentCalls).toHaveLength(2);
    expect(result.newMessages).toContain(followUpMessage);
    const toolMessage = agent.messages.find((m) => m.role === "tool") as any;
    expect(toolMessage.content).toBe("Error: Not enough disk space");
    expect(toolMessage.error).toBe("Not enough disk space");
  });

  it("should not trigger follow-up when a throwing tool sets followUp: false", async () => {
    copilotKitCore.addTool(
      createTool({
        name: "saveFileQuietly",
        handler: vi.fn(async () => {
          throw new Error("Not enough disk space");
        }),
        followUp: false,
      }),
    );

    const agent = new MockAgent({
      newMessages: [createToolCallMessage("saveFileQuietly")],
    });
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "test",
      agent: agent as any,
    });

    await copilotKitCore.runAgent({ agent: agent as any });

    expect(agent.runAgentCalls).toHaveLength(1);
  });

  it("should trigger follow-up when the wildcard tool handler throws (#8921)", async () => {
    copilotKitCore.addTool(
      createTool({
        name: "*",
        handler: vi.fn(async () => {
          throw new Error("Wildcard exploded");
        }),
        followUp: undefined,
      }),
    );

    const followUpMessage = createAssistantMessage({
      content: "That action failed.",
    });
    const agent = new MockAgent({
      newMessages: [createToolCallMessage("unregisteredTool")],
    });
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "test",
      agent: agent as any,
    });
    let callCount = 0;
    agent.runAgentCallback = () => {
      callCount++;
      if (callCount === 2) {
        agent.setNewMessages([followUpMessage]);
      }
    };

    const result = await copilotKitCore.runAgent({ agent: agent as any });

    expect(agent.runAgentCalls).toHaveLength(2);
    expect(result.newMessages).toContain(followUpMessage);
  });

  it("should trigger recursive call when tool.followUp is undefined (default)", async () => {
    const tool: FrontendTool = {
      name: "defaultFollowUpTool",
      handler: vi.fn(async () => "Result"),
      // followUp is undefined
    };
    copilotKitCore.addTool(tool);

    const message = createToolCallMessage("defaultFollowUpTool");
    const followUpMessage = createAssistantMessage({ content: "Follow-up" });

    const agent = new MockAgent({ newMessages: [message] });
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "test",
      agent: agent as any,
    });
    let callCount = 0;
    agent.runAgentCallback = () => {
      callCount++;
      if (callCount === 2) {
        agent.setNewMessages([followUpMessage]);
      }
    };

    await copilotKitCore.runAgent({ agent: agent as any });

    expect(agent.runAgentCalls).toHaveLength(2);
  });

  it("should trigger follow-up when at least one tool needs it", async () => {
    const tool1 = createTool({
      name: "tool1",
      handler: vi.fn(async () => "Result 1"),
      followUp: false,
    });
    const tool2 = createTool({
      name: "tool2",
      handler: vi.fn(async () => "Result 2"),
      followUp: true,
    });
    const tool3 = createTool({
      name: "tool3",
      handler: vi.fn(async () => "Result 3"),
      followUp: false,
    });
    copilotKitCore.addTool(tool1);
    copilotKitCore.addTool(tool2);
    copilotKitCore.addTool(tool3);

    const message = createMultipleToolCallsMessage([
      { name: "tool1" },
      { name: "tool2" },
      { name: "tool3" },
    ]);

    const agent = new MockAgent({ newMessages: [message] });
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "test",
      agent: agent as any,
    });
    let callCount = 0;
    agent.runAgentCallback = () => {
      callCount++;
      if (callCount === 2) {
        agent.setNewMessages([]);
      }
    };

    await copilotKitCore.runAgent({ agent: agent as any });

    expect(agent.runAgentCalls).toHaveLength(2);
  });

  it("should not trigger follow-up when all tools have followUp=false", async () => {
    const tool1 = createTool({
      name: "tool1",
      handler: vi.fn(async () => "Result 1"),
      followUp: false,
    });
    const tool2 = createTool({
      name: "tool2",
      handler: vi.fn(async () => "Result 2"),
      followUp: false,
    });
    copilotKitCore.addTool(tool1);
    copilotKitCore.addTool(tool2);

    const message = createMultipleToolCallsMessage([
      { name: "tool1" },
      { name: "tool2" },
    ]);

    const agent = new MockAgent({ newMessages: [message] });
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "test",
      agent: agent as any,
    });

    await copilotKitCore.runAgent({ agent: agent as any });

    expect(agent.runAgentCalls).toHaveLength(1);
  });

  it("should return final result after recursive follow-up", async () => {
    const tool = createTool({
      name: "recursiveTool",
      handler: vi.fn(async () => "Tool result"),
      followUp: true,
    });
    copilotKitCore.addTool(tool);

    const initialMessage = createToolCallMessage("recursiveTool");
    const finalMessage = createAssistantMessage({ content: "Final response" });

    const agent = new MockAgent({ newMessages: [initialMessage] });
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "test",
      agent: agent as any,
    });
    let callCount = 0;
    agent.runAgentCallback = () => {
      callCount++;
      if (callCount === 2) {
        agent.setNewMessages([finalMessage]);
      }
    };

    const result = await copilotKitCore.runAgent({ agent: agent as any });

    expect(result.newMessages).toEqual([finalMessage]);
  });

  it("should handle multiple recursive follow-ups (chain)", async () => {
    const tool1 = createTool({
      name: "chainTool1",
      handler: vi.fn(async () => "Result 1"),
      followUp: true,
    });
    const tool2 = createTool({
      name: "chainTool2",
      handler: vi.fn(async () => "Result 2"),
      followUp: true,
    });
    copilotKitCore.addTool(tool1);
    copilotKitCore.addTool(tool2);

    const msg1 = createToolCallMessage("chainTool1");
    const msg2 = createToolCallMessage("chainTool2");
    const finalMsg = createAssistantMessage({ content: "Done" });

    const agent = new MockAgent({ newMessages: [msg1] });
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "test",
      agent: agent as any,
    });
    let callCount = 0;
    agent.runAgentCallback = () => {
      callCount++;
      if (callCount === 2) {
        agent.setNewMessages([msg2]);
      } else if (callCount === 3) {
        agent.setNewMessages([finalMsg]);
      }
    };

    const result = await copilotKitCore.runAgent({ agent: agent as any });

    expect(agent.runAgentCalls).toHaveLength(3);
    expect(result.newMessages).toEqual([finalMsg]);
  });

  it("should not re-execute a tool whose result is already in agent.messages", async () => {
    // A backend that re-emits an answered tool call (a RunError retry, a
    // history replay) must not run the handler again or trigger a follow-up,
    // or each follow-up re-sends the call and the loop never ends (#2416).
    const handler = vi.fn(async () => "Result");
    copilotKitCore.addTool(
      createTool({ name: "dedupeTool", handler, followUp: true }),
    );

    const toolCallId = "tool-call-dedupe-1";
    const assistantMessage = createAssistantMessage({
      content: "",
      toolCalls: [
        {
          id: toolCallId,
          type: "function",
          function: { name: "dedupeTool", arguments: "{}" },
        },
      ],
    });
    const toolResultMessage = {
      id: "tool-result-dedupe-1",
      role: "tool" as const,
      toolCallId,
      content: "Result",
    };

    const agent = new MockAgent({
      messages: [assistantMessage, toolResultMessage],
      newMessages: [assistantMessage],
    });
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "test",
      agent: agent as any,
    });

    await copilotKitCore.runAgent({ agent: agent as any });

    expect(handler).not.toHaveBeenCalled();
    expect(agent.runAgentCalls).toHaveLength(1);
    expect(
      agent.messages.filter(
        (m) => m.role === "tool" && m.toolCallId === toolCallId,
      ),
    ).toHaveLength(1);
  });

  it("should still execute a re-emitted tool whose only result in agent.messages is a placeholder", async () => {
    // The history lookup above must not treat a "Forwarded to client"
    // placeholder as an answer, or a tool whose handler mounted after the
    // placeholder arrived would never run.
    const handler = vi.fn(async () => "Real result");
    copilotKitCore.addTool(
      createTool({ name: "placeholderTool", handler, followUp: false }),
    );

    const toolCallId = "tool-call-placeholder-1";
    const assistantMessage = createAssistantMessage({
      content: "",
      toolCalls: [
        {
          id: toolCallId,
          type: "function",
          function: { name: "placeholderTool", arguments: "{}" },
        },
      ],
    });
    const placeholder = {
      id: "tool-result-placeholder-1",
      role: "tool" as const,
      toolCallId,
      content: "Forwarded to client",
    };

    const agent = new MockAgent({
      messages: [assistantMessage, placeholder],
      newMessages: [assistantMessage],
    });
    copilotKitCore.addAgent__unsafe_dev_only({
      id: "test",
      agent: agent as any,
    });

    await copilotKitCore.runAgent({ agent: agent as any });

    expect(handler).toHaveBeenCalledOnce();
    const toolMessages = agent.messages.filter(
      (m) => m.role === "tool" && m.toolCallId === toolCallId,
    );
    expect(toolMessages).toHaveLength(1);
    expect((toolMessages[0] as any).content).not.toBe("Forwarded to client");
  });
});
