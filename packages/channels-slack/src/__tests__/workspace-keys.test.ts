import { describe, it, expect } from "vitest";
import {
  conversationKeyOf,
  scopeConversationKey,
  parseConversationKey,
  postedMessageConversationKey,
} from "../interaction.js";

describe("workspace-scoped conversation keys", () => {
  it("same channel id in two workspaces yields two conversation keys", () => {
    const key = { channelId: "C1", scope: "1.1" };
    const a = conversationKeyOf(key, "T1");
    const b = conversationKeyOf(key, "T2");
    expect(a).toBe("T1:C1::1.1");
    expect(b).toBe("T2:C1::1.1");
    expect(a).not.toBe(b);
    expect(scopeConversationKey("C1::1.1", "T1")).toBe(a);
  });

  it("without a team the key is today's", () => {
    const key = { channelId: "C1", scope: "1.1" };
    expect(conversationKeyOf(key)).toBe("C1::1.1");
    expect(scopeConversationKey("C1::1.1", undefined)).toBe("C1::1.1");
  });

  it("parseConversationKey round-trips both forms", () => {
    expect(parseConversationKey("C1::1.1")).toEqual({
      channelId: "C1",
      scope: "1.1",
    });
    expect(parseConversationKey("T1:C1::1.1")).toEqual({
      channelId: "C1",
      scope: "1.1",
      teamId: "T1",
    });
    expect(parseConversationKey("D1::dm")).toEqual({
      channelId: "D1",
      scope: "dm",
    });
    expect(parseConversationKey("C9")).toEqual({
      channelId: "C9",
      scope: "dm",
    });
    for (const k of ["C1::1.1", "T1:C1::1.1"]) {
      const parsed = parseConversationKey(k);
      expect(conversationKeyOf(parsed, parsed.teamId)).toBe(k);
    }
  });

  it("a posted message's key carries the target's workspace", () => {
    expect(
      postedMessageConversationKey(
        { channel: "C1", threadTs: "1.1", teamId: "T1" } as never,
        "2.2",
        "action",
      ),
    ).toBe("T1:C1::1.1");
    expect(
      postedMessageConversationKey(
        { channel: "C1", threadTs: "1.1" } as never,
        "2.2",
        "action",
      ),
    ).toBe("C1::1.1");
  });
});
