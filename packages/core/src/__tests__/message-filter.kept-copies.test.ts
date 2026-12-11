import { describe, expect, it } from "vitest";
import type { Message } from "@ag-ui/client";
import { ɵrepairToolCallPairs } from "../core/message-filter";

/**
 * The repair restores what a filter removed, and only that: messages the filter
 * kept go out as the filter's own copy, so edits such as a redacted tool result
 * survive the repair instead of being replaced by the stored original.
 */

function user(id: string, content: string): Message {
  return { id, role: "user", content } as unknown as Message;
}

function assistantCall(id: string, callIds: string[], content = ""): Message {
  return {
    id,
    role: "assistant",
    content,
    toolCalls: callIds.map((callId) => ({
      id: callId,
      type: "function",
      function: { name: "lookup", arguments: "{}" },
    })),
  } as unknown as Message;
}

function toolResult(id: string, callId: string, content: string): Message {
  return {
    id,
    role: "tool",
    toolCallId: callId,
    content,
  } as unknown as Message;
}

function contentOf(message: Message): string {
  return (message as { content?: string }).content ?? "";
}

function callIdsOf(message: Message): string[] {
  const calls = (message as { toolCalls?: Array<{ id: string }> }).toolCalls;
  return (calls ?? []).map((call) => call.id);
}

describe("ɵrepairToolCallPairs keeps the filter's copies", () => {
  it("sends the filter's redacted copy of a tool result it kept", () => {
    const call = assistantCall("a1", ["call_0"]);
    const result = toolResult("t1", "call_0", "token=sk-live-123");
    const full = [user("u1", "look at this"), call, result];

    // A filter that strips credentials from tool output.
    const redacted = { ...result, content: "[redacted]" } as Message;
    const repaired = ɵrepairToolCallPairs([redacted], full);

    expect(repaired.map((m) => m.id)).toEqual(["a1", "t1"]);
    expect(contentOf(repaired[1]!)).toBe("[redacted]");
    // The stored original is still in `full`; sending it back would undo the
    // redaction, which is the whole point of the filter.
    expect(repaired[1]).not.toBe(result);
  });

  it("sends the filter's redacted copy of an assistant call it kept", () => {
    const call = assistantCall("a1", ["call_0"], "token=sk-live-123");
    const result = toolResult("t1", "call_0", "ok");
    const full = [user("u1", "go"), call, result];

    const redacted = { ...call, content: "[redacted]" } as Message;
    const repaired = ɵrepairToolCallPairs([redacted], full);

    expect(repaired.map((m) => m.id)).toEqual(["a1", "t1"]);
    expect(contentOf(repaired[0]!)).toBe("[redacted]");
  });

  it("restores a removed sibling from the thread and keeps the filter's copy", () => {
    const call = assistantCall("a1", ["call_0", "call_1"]);
    const first = toolResult("t1", "call_0", "first");
    const second = toolResult("t2", "call_1", "second");
    const full = [user("u1", "go"), call, first, second];

    const redacted = { ...second, content: "[redacted]" } as Message;
    const repaired = ɵrepairToolCallPairs([redacted], full);

    expect(repaired.map((m) => m.id)).toEqual(["a1", "t1", "t2"]);
    expect(contentOf(repaired[1]!)).toBe("first");
    expect(contentOf(repaired[2]!)).toBe("[redacted]");
  });

  it("sends the stored call when the filter's copy declares a different call set", () => {
    // The call set decides which results the turn owes, and the repair pairs
    // against the stored thread, so a copy that drops a call sends the stored
    // message instead of leaving the kept result unpaired.
    const call = assistantCall("a1", ["call_0"]);
    const result = toolResult("t1", "call_0", "ok");
    const full = [user("u1", "go"), call, result];

    const stripped = {
      ...call,
      toolCalls: [],
      content: "[redacted]",
    } as Message;
    const repaired = ɵrepairToolCallPairs([stripped, result], full);

    expect(repaired.map((m) => m.id)).toEqual(["a1", "t1"]);
    expect(callIdsOf(repaired[0]!)).toEqual(["call_0"]);
  });

  it("passes a message the filter synthesized through untouched", () => {
    const call = assistantCall("a1", ["call_0"]);
    const result = toolResult("t1", "call_0", "ok");
    const full = [user("u1", "go"), call, result];

    const synthesized = user("filter-note", "summarised above");
    const repaired = ɵrepairToolCallPairs([synthesized, result], full);

    expect(repaired[0]).toBe(synthesized);
    expect(repaired.map((m) => m.id)).toEqual(["filter-note", "a1", "t1"]);
  });
});
