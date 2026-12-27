import { render, waitFor } from "@testing-library/svelte";
import { describe, expect, it } from "vitest";
import type { AssistantMessage, Message, ToolCall } from "@ag-ui/core";
import CopilotChatMessageView from "../../components/chat/CopilotChatMessageView.svelte";
import { deduplicateMessages } from "../../components/chat/deduplicate-messages";
import MessageViewDedupeHarness from "./copilot-chat-message-view-dedupe-harness.svelte";
import ChatDedupeAgentHarness from "./copilot-chat-dedupe-agent-harness.svelte";

function userMsg(id: string, content: string): Message {
  return { id, role: "user", content };
}

function assistantMsg(
  id: string,
  content?: string,
  toolCalls?: ToolCall[],
): AssistantMessage {
  return { id, role: "assistant", content, toolCalls };
}

function toolCall(id: string, name: string, args = "{}"): ToolCall {
  return { id, type: "function", function: { name, arguments: args } };
}

describe("CopilotChatMessageView duplicate ids", () => {
  it("renders one row per id when the agent emits a duplicate message id", () => {
    const messages: Message[] = [
      userMsg("user-1", "hello"),
      userMsg("user-2", "first"),
      userMsg("user-2", "second"),
    ];

    const view = render(CopilotChatMessageView, { props: { messages } });

    expect(view.container.querySelectorAll("[data-message-id]").length).toBe(2);
    view.unmount();
  });

  it("keeps the latest occurrence of a duplicated user message", () => {
    const messages: Message[] = [
      userMsg("user-1", "hello"),
      userMsg("user-2", "first"),
      userMsg("user-2", "second"),
    ];

    const view = render(CopilotChatMessageView, { props: { messages } });

    expect(view.getByText("second")).toBeTruthy();
    expect(view.queryByText("first")).toBeNull();
    view.unmount();
  });
});

describe("CopilotChatMessageView duplicate assistant messages", () => {
  it("renders a single merged assistant row and keeps earlier non-empty content", async () => {
    const messages: Message[] = [
      userMsg("user-1", "Record a headache"),
      assistantMsg("assistant-1", "Let me record that..."),
      assistantMsg("assistant-1", ""),
    ];

    const view = render(MessageViewDedupeHarness, { props: { messages } });

    await waitFor(() =>
      expect(view.getByText("Let me record that...")).toBeTruthy(),
    );
    expect(
      view.container.querySelectorAll('[data-message-id="assistant-1"]').length,
    ).toBe(1);
    view.unmount();
  });

  it("unions distinct tool calls from both occurrences and collapses duplicate call ids", async () => {
    const messages: Message[] = [
      assistantMsg("assistant-1", "Let me record that...", [
        toolCall("tc-1", "captureData", '{"id":1}'),
        toolCall("tc-2", "updateMemory", '{"id":2}'),
      ]),
      assistantMsg("assistant-1", "", [
        toolCall("tc-1", "captureData", ""),
        toolCall("tc-3", "notifyUser", '{"id":3}'),
      ]),
    ];

    const view = render(MessageViewDedupeHarness, { props: { messages } });

    await waitFor(() => expect(view.getByText("captureData")).toBeTruthy());
    expect(
      view.container.querySelectorAll('[data-message-id="assistant-1"]').length,
    ).toBe(1);
    // tc-1 is collapsed into one row even though both occurrences carried it.
    expect(view.getAllByText("captureData")).toHaveLength(1);
    expect(view.getAllByText("updateMemory")).toHaveLength(1);
    expect(view.getAllByText("notifyUser")).toHaveLength(1);
    view.unmount();
  });
});

describe("CopilotChatToolCallsView duplicate call ids", () => {
  it("renders a single assistant message carrying duplicate tool call ids", async () => {
    const messages: Message[] = [
      assistantMsg("assistant-1", "", [
        toolCall("tc-1", "lookupWeather", '{"city":"London"}'),
        toolCall("tc-1", "lookupWeather", ""),
      ]),
    ];

    const view = render(MessageViewDedupeHarness, { props: { messages } });

    await waitFor(() => expect(view.getByText("lookupWeather")).toBeTruthy());
    expect(view.getAllByText("lookupWeather")).toHaveLength(1);
    view.unmount();
  });
});

describe("CopilotChat with duplicated agent messages", () => {
  it("renders an agent seeded with two assistant messages sharing an id", async () => {
    const view = render(ChatDedupeAgentHarness);

    await waitFor(() =>
      expect(view.getByText("Second occurrence")).toBeTruthy(),
    );
    expect(
      view.container.querySelectorAll('[data-message-id="assistant-1"]').length,
    ).toBe(1);
    view.unmount();
  });
});

describe("deduplicateMessages", () => {
  it("preserves the order of unique messages", () => {
    const messages: Message[] = [
      userMsg("user-1", "First question"),
      assistantMsg("assistant-1", "First answer"),
      userMsg("user-2", "Second question"),
      assistantMsg("assistant-2", "Second answer"),
    ];

    expect(deduplicateMessages(messages).map((m) => m.id)).toEqual([
      "user-1",
      "assistant-1",
      "user-2",
      "assistant-2",
    ]);
  });

  it("keeps the last entry for non-assistant roles", () => {
    const result = deduplicateMessages([
      userMsg("u-1", "Hello"),
      userMsg("u-1", "Hello (updated)"),
    ]);

    expect(result).toHaveLength(1);
    expect(result[0]?.content).toBe("Hello (updated)");
  });

  it("recovers non-empty content when a later duplicate clears it", () => {
    const result = deduplicateMessages([
      assistantMsg("assistant-1", "Let me record that..."),
      assistantMsg("assistant-1", "", [toolCall("tc-1", "captureData")]),
    ]);

    expect(result).toHaveLength(1);
    expect((result[0] as AssistantMessage).content).toBe(
      "Let me record that...",
    );
  });

  it("uses content from a later occurrence when the earlier one is empty", () => {
    const result = deduplicateMessages([
      assistantMsg("assistant-1", ""),
      assistantMsg("assistant-1", "Here is the result."),
    ]);

    expect(result).toHaveLength(1);
    expect((result[0] as AssistantMessage).content).toBe("Here is the result.");
  });

  it("recovers tool calls when a later occurrence omits them", () => {
    const result = deduplicateMessages([
      assistantMsg("assistant-1", "", [toolCall("tc-1", "captureData")]),
      assistantMsg("assistant-1", "Here is the result."),
    ]);

    expect(result).toHaveLength(1);
    expect((result[0] as AssistantMessage).toolCalls?.map((tc) => tc.id)).toEqual(
      ["tc-1"],
    );
  });

  it("keeps an explicit empty toolCalls array from a later occurrence", () => {
    const result = deduplicateMessages([
      assistantMsg("assistant-1", "", [toolCall("tc-1", "captureData")]),
      assistantMsg("assistant-1", "Done.", []),
    ]);

    expect(result).toHaveLength(1);
    expect((result[0] as AssistantMessage).toolCalls).toEqual([]);
  });

  it("unites tool calls from both occurrences, preferring populated arguments", () => {
    const result = deduplicateMessages([
      assistantMsg("assistant-1", "", [
        toolCall("tc-1", "captureData", '{"id":1}'),
      ]),
      assistantMsg("assistant-1", "", [
        toolCall("tc-1", "captureData", ""),
        toolCall("tc-2", "updateMemory", '{"id":2}'),
      ]),
    ]);

    expect(result).toHaveLength(1);
    const merged = result[0] as AssistantMessage;
    expect(merged.toolCalls?.map((tc) => tc.id)).toEqual(["tc-1", "tc-2"]);
    expect(merged.toolCalls?.[0]?.function.arguments).toBe('{"id":1}');
  });

  it("collapses duplicate call ids on a message that was never itself duplicated", () => {
    const result = deduplicateMessages([
      assistantMsg("assistant-1", "", [
        toolCall("tc-1", "captureData", ""),
        toolCall("tc-1", "captureData", '{"id":1}'),
      ]),
    ]);

    expect(result).toHaveLength(1);
    const merged = result[0] as AssistantMessage;
    expect(merged.toolCalls).toHaveLength(1);
    expect(merged.toolCalls?.[0]?.function.arguments).toBe('{"id":1}');
  });

  it("preserves fields that only an earlier assistant occurrence carried", () => {
    const earlier = {
      id: "assistant-1",
      role: "assistant",
      content: "Let me record that...",
      name: "assistant-name",
    } as AssistantMessage;

    const result = deduplicateMessages([
      earlier,
      assistantMsg("assistant-1", ""),
    ]);

    expect(result).toHaveLength(1);
    expect((result[0] as AssistantMessage).name).toBe("assistant-name");
  });
});
