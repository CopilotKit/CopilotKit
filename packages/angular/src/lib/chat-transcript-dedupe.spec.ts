import type { AssistantMessage, Message } from "@ag-ui/core";
import { describe, expect, it } from "vitest";
import { deduplicateMessages } from "./chat-transcript-dedupe";

const call = (id: string, args: string) => ({
  id,
  type: "function" as const,
  function: { name: "weather", arguments: args },
});

const earlier: AssistantMessage = {
  id: "a1",
  role: "assistant",
  content: "Weather",
  toolCalls: [call("t1", '{"city":"Paris"}'), call("t2", "{}")],
};

const user: Message = { id: "u1", role: "user", content: "Next question" };

describe("Angular transcript deduplication", () => {
  it("keeps a reply in its original position and carries forward its tool calls", () => {
    const newer = call("t1", '{"city":"London"}');
    const extra = call("t3", "{}");
    const later = { ...earlier, content: "", toolCalls: [newer, extra] };
    expect(deduplicateMessages([earlier, user, later])).toEqual([
      { ...earlier, toolCalls: [newer, earlier.toolCalls?.[1], extra] },
      user,
    ]);
  });

  it("distinguishes omitted calls from an explicit empty list", () => {
    expect(
      deduplicateMessages([earlier, { ...earlier, toolCalls: undefined }]),
    ).toEqual([earlier]);
    const cleared = { ...earlier, toolCalls: [] };
    expect(deduplicateMessages([earlier, cleared])).toEqual([cleared]);
  });

  it("keeps existing references on a transcript with no duplicates", () => {
    const transcript = [user, earlier];
    expect(deduplicateMessages(transcript)).toBe(transcript);
  });
});
