import { describe, it, expect, beforeEach, vi } from "vitest";
import { CopilotKitCore } from "../core";
import {
  TOOL_RESPONSE_OVERRIDE_SYMBOL,
  createToolResponseWithFollowUp,
  unwrapToolResponse,
} from "../core/tool-response-override";
import {
  MockAgent,
  createTool,
  createToolCallMessage,
  createMultipleToolCallsMessage,
} from "./test-utils";

describe("tool response follow-up override", () => {
  describe("wrapper helpers", () => {
    it("uses a globally registered symbol key", () => {
      expect(TOOL_RESPONSE_OVERRIDE_SYMBOL).toBe(
        Symbol.for("copilotkit.toolResponseOverride"),
      );
    });

    it("passes plain values through unchanged", () => {
      expect(unwrapToolResponse("text")).toEqual({ result: "text" });
      expect(unwrapToolResponse({ a: 1 })).toEqual({ result: { a: 1 } });
      expect(unwrapToolResponse(undefined)).toEqual({ result: undefined });
      expect(unwrapToolResponse(null)).toEqual({ result: null });
      expect(unwrapToolResponse(0)).toEqual({ result: 0 });
      expect(unwrapToolResponse([1, "a"])).toEqual({ result: [1, "a"] });
      expect(unwrapToolResponse({})).toEqual({ result: {} });
    });

    it("unwraps a response wrapped with a follow-up override", () => {
      const wrapped = createToolResponseWithFollowUp({ approved: true }, false);
      expect(unwrapToolResponse(wrapped)).toEqual({
        result: { approved: true },
        followUp: false,
      });
    });

    it("keeps a custom follow-up string", () => {
      const wrapped = createToolResponseWithFollowUp("ok", "Summarize it");
      expect(unwrapToolResponse(wrapped).followUp).toBe("Summarize it");
    });

    it("ignores a plain object that only looks like the envelope", () => {
      const lookalike = { result: "x", followUp: false };
      expect(unwrapToolResponse(lookalike)).toEqual({ result: lookalike });
    });
  });

  describe("runAgent follow-up behavior", () => {
    let copilotKitCore: CopilotKitCore;

    beforeEach(() => {
      copilotKitCore = new CopilotKitCore({});
    });

    it("default: no override runs a follow-up when the tool allows it", async () => {
      const handler = vi.fn(async () => "plain result");
      const tool = createTool({ name: "defaultTool", handler, followUp: true });
      copilotKitCore.addTool(tool);

      const agent = new MockAgent({
        newMessages: [createToolCallMessage("defaultTool", {})],
      });
      copilotKitCore.addAgent__unsafe_dev_only({
        id: "test",
        agent: agent as any,
      });

      await copilotKitCore.runAgent({ agent: agent as any });

      expect(handler).toHaveBeenCalledTimes(1);
      expect(agent.runAgentCalls).toHaveLength(2);
    });

    it("override false on a follow-up tool records the result and skips the follow-up", async () => {
      const handler = vi.fn(async () =>
        createToolResponseWithFollowUp("recorded", false),
      );
      const tool = createTool({ name: "trueToFalse", handler, followUp: true });
      copilotKitCore.addTool(tool);

      const agent = new MockAgent({
        newMessages: [createToolCallMessage("trueToFalse", {})],
      });
      copilotKitCore.addAgent__unsafe_dev_only({
        id: "test",
        agent: agent as any,
      });

      await copilotKitCore.runAgent({ agent: agent as any });

      const toolMessage = agent.messages.find((m) => m.role === "tool");
      expect(toolMessage?.content).toBe("recorded");
      expect(agent.runAgentCalls).toHaveLength(1);
      expect(tool.followUp).toBe(true);
    });

    it("override true on a no-follow-up tool records the result and runs a follow-up", async () => {
      const handler = vi.fn(async () =>
        createToolResponseWithFollowUp("recorded", true),
      );
      const tool = createTool({
        name: "falseToTrue",
        handler,
        followUp: false,
      });
      copilotKitCore.addTool(tool);

      const agent = new MockAgent({
        newMessages: [createToolCallMessage("falseToTrue", {})],
      });
      copilotKitCore.addAgent__unsafe_dev_only({
        id: "test",
        agent: agent as any,
      });

      await copilotKitCore.runAgent({ agent: agent as any });

      const toolMessage = agent.messages.find((m) => m.role === "tool");
      expect(toolMessage?.content).toBe("recorded");
      expect(agent.runAgentCalls).toHaveLength(2);
      expect(tool.followUp).toBe(false);
    });

    it("custom string override adds a user message before the follow-up run", async () => {
      const tool = createTool({
        name: "stringTool",
        handler: vi.fn(async () =>
          createToolResponseWithFollowUp("done", "Now summarize"),
        ),
        followUp: false,
      });
      copilotKitCore.addTool(tool);

      const agent = new MockAgent({
        newMessages: [createToolCallMessage("stringTool", {})],
      });
      copilotKitCore.addAgent__unsafe_dev_only({
        id: "test",
        agent: agent as any,
      });

      await copilotKitCore.runAgent({ agent: agent as any });

      expect(agent.runAgentCalls).toHaveLength(2);
      const userMessages = agent.messages.filter((m) => m.role === "user");
      expect(userMessages.map((m) => m.content)).toContain("Now summarize");
    });

    it("concurrent calls to one tool keep their overrides independent", async () => {
      // Two calls to the same tool in one batch. Call "a" opts out of the
      // follow-up; call "b" uses the tool default (followUp: true).
      const handler = vi.fn(async (args: { id: string }) =>
        args.id === "a"
          ? createToolResponseWithFollowUp("A-result", false)
          : `${args.id}-result`,
      );
      const tool = createTool({
        name: "concurrentTool",
        handler,
        followUp: true,
      });
      copilotKitCore.addTool(tool);

      const agent = new MockAgent({
        newMessages: [
          createMultipleToolCallsMessage([
            { name: "concurrentTool", args: { id: "a" } },
            { name: "concurrentTool", args: { id: "b" } },
          ]),
        ],
      });
      copilotKitCore.addAgent__unsafe_dev_only({
        id: "test",
        agent: agent as any,
      });

      await copilotKitCore.runAgent({ agent: agent as any });

      const contents = agent.messages
        .filter((m) => m.role === "tool")
        .map((m) => m.content);
      expect(contents).toEqual(
        expect.arrayContaining(["A-result", "b-result"]),
      );
      // "b" still requests a follow-up, so exactly one follow-up run happens.
      expect(agent.runAgentCalls).toHaveLength(2);
      // The shared registration was never mutated.
      expect(tool.followUp).toBe(true);
    });

    it("concurrent calls that both opt out run no follow-up", async () => {
      const handler = vi.fn(async (args: { id: string }) =>
        createToolResponseWithFollowUp(`${args.id}-result`, false),
      );
      const tool = createTool({
        name: "bothOptOut",
        handler,
        followUp: true,
      });
      copilotKitCore.addTool(tool);

      const agent = new MockAgent({
        newMessages: [
          createMultipleToolCallsMessage([
            { name: "bothOptOut", args: { id: "a" } },
            { name: "bothOptOut", args: { id: "b" } },
          ]),
        ],
      });
      copilotKitCore.addAgent__unsafe_dev_only({
        id: "test",
        agent: agent as any,
      });

      await copilotKitCore.runAgent({ agent: agent as any });

      expect(agent.runAgentCalls).toHaveLength(1);
      expect(tool.followUp).toBe(true);
    });
  });
});
