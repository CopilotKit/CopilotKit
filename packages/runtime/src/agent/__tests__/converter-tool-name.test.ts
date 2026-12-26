import { describe, it, expect } from "vitest";
import { convertMessagesToVercelAISDKMessages } from "../index";
import type { Message } from "@ag-ui/client";
import type { ToolModelMessage, ToolResultPart } from "ai";

const toolCall = (id: string, name: string) => ({
  id,
  type: "function" as const,
  function: { name, arguments: "{}" },
});

const toolNames = (messages: Message[]) =>
  (
    convertMessagesToVercelAISDKMessages(messages).filter(
      (m) => m.role === "tool",
    ) as ToolModelMessage[]
  ).map((m) => (m.content[0] as ToolResultPart).toolName);

describe("convertMessagesToVercelAISDKMessages — tool name lookup", () => {
  it("keeps each tool result's own tool name when a provider reuses ids across turns (#8847)", () => {
    const messages: Message[] = [
      { id: "u1", role: "user", content: "go" },
      {
        id: "a1",
        role: "assistant",
        toolCalls: [toolCall("call_0", "tool_a")],
      },
      { id: "t1", role: "tool", toolCallId: "call_0", content: "A result" },
      {
        id: "a2",
        role: "assistant",
        toolCalls: [toolCall("call_0", "tool_b")],
      },
      { id: "t2", role: "tool", toolCallId: "call_0", content: "B result" },
    ];

    expect(toolNames(messages)).toEqual(["tool_a", "tool_b"]);
  });

  it("still resolves the name when ids are unique", () => {
    const messages: Message[] = [
      {
        id: "a1",
        role: "assistant",
        toolCalls: [toolCall("call_1", "tool_a")],
      },
      { id: "t1", role: "tool", toolCallId: "call_1", content: "A result" },
    ];

    expect(toolNames(messages)).toEqual(["tool_a"]);
  });

  it("falls back to unknown when no matching call precedes the result", () => {
    const messages: Message[] = [
      { id: "t1", role: "tool", toolCallId: "call_9", content: "orphan" },
      {
        id: "a1",
        role: "assistant",
        toolCalls: [toolCall("call_9", "tool_a")],
      },
    ];

    expect(toolNames(messages)).toEqual(["unknown"]);
  });
});
