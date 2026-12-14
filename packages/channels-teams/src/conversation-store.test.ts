import { describe, it, expect } from "vitest";
import type { AbstractAgent } from "@ag-ui/client";
import { MemoryStore } from "@copilotkit/channels-core";
import type { IngressSink } from "@copilotkit/channels-core";
import { TeamsAdapter } from "./adapter.js";
import { TeamsConversationStore } from "./conversation-store.js";

/** Minimal stand-in: only the `messages` field the store writes is exercised. */
function makeAgent(threadId: string): AbstractAgent {
  return { threadId, messages: [] } as unknown as AbstractAgent;
}

describe("TeamsConversationStore", () => {
  it("declares that it seeds the inbound turn", () => {
    const store = new TeamsConversationStore();

    expect(store.seedsInboundTurn).toBe(true);
  });

  it("seeds a fresh agent with the accumulated transcript", async () => {
    const store = new TeamsConversationStore();
    store.recordUser("conv-1", "hello");
    store.recordAssistant("conv-1", "hi there");
    store.recordUser("conv-1", "how are you?");

    const session = await store.getOrCreate("conv-1", {}, makeAgent);
    const messages = (session.agent as unknown as { messages: unknown[] })
      .messages;

    expect(messages).toEqual([
      expect.objectContaining({ role: "user", content: "hello" }),
      expect.objectContaining({ role: "assistant", content: "hi there" }),
      expect.objectContaining({ role: "user", content: "how are you?" }),
    ]);
  });

  it("isolates transcripts by conversation key", async () => {
    const store = new TeamsConversationStore();
    store.recordUser("a", "from a");
    store.recordUser("b", "from b");

    const a = await store.getOrCreate("a", {}, makeAgent);
    const aMessages = (a.agent as unknown as { messages: unknown[] }).messages;
    expect(aMessages).toHaveLength(1);
    expect(aMessages[0]).toMatchObject({ content: "from a" });
  });

  it("exposes the transcript as bot-ui ThreadMessages", () => {
    const store = new TeamsConversationStore();
    store.recordUser("c", "ping");
    store.recordAssistant("c", "pong");
    expect(store.getTranscript("c")).toEqual([
      { text: "ping", isBot: false },
      { text: "pong", isBot: true },
    ]);
  });

  it("ignores empty messages", () => {
    const store = new TeamsConversationStore();
    store.recordUser("d", "");
    store.recordUser("d", []); // empty content parts are dropped too
    store.recordAssistant("d", "   "); // whitespace-only is still stored as-is by callers; empty string is dropped
    expect(store.getTranscript("d")).toEqual([{ text: "   ", isBot: true }]);
  });

  it("persists multimodal content so a later turn still sees uploaded data", async () => {
    const store = new TeamsConversationStore();
    // Turn 1: a CSV upload, recorded as multimodal content parts.
    store.recordUser("conv-1", [
      { type: "text", text: "make a pie chart" },
      { type: "text", text: 'Attached file "data.csv" (text/csv):\na,b\n1,2' },
    ]);
    store.recordAssistant("conv-1", "Pie chart created.");
    // Turn 2: a plain follow-up with no new data.
    store.recordUser("conv-1", "now make it a bar chart");

    const session = await store.getOrCreate("conv-1", {}, makeAgent);
    const messages = (session.agent as unknown as { messages: unknown[] })
      .messages;

    // The CSV content from turn 1 is still seeded into the agent on turn 2.
    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({
      role: "user",
      content: [
        { type: "text", text: "make a pie chart" },
        expect.objectContaining({ type: "text" }),
      ],
    });
    // The transcript view flattens parts to text (for thread.getMessages()).
    expect(store.getTranscript("conv-1")[0]!.text).toContain("a,b\n1,2");
  });
});

function seededMessages(session: { agent: unknown }): { content: unknown }[] {
  return (session.agent as { messages: { content: unknown }[] }).messages;
}

describe("TeamsConversationStore durable, capped history", () => {
  it("history keeps only the newest maxMessages (Map mode)", async () => {
    const store = new TeamsConversationStore({ maxMessages: 3 });
    for (let i = 1; i <= 5; i++) await store.recordUser("c", `m${i}`);

    const session = await store.getOrCreate("c", {}, makeAgent);

    expect(seededMessages(session).map((m) => m.content)).toEqual([
      "m3",
      "m4",
      "m5",
    ]);
  });

  it("history keeps only the newest maxMessages (with a MemoryStore)", async () => {
    const store = new TeamsConversationStore({
      state: new MemoryStore(),
      maxMessages: 3,
    });
    for (let i = 1; i <= 5; i++) await store.recordUser("c", `m${i}`);

    const session = await store.getOrCreate("c", {}, makeAgent);

    expect(seededMessages(session).map((m) => m.content)).toEqual([
      "m3",
      "m4",
      "m5",
    ]);
  });

  it("history survives a store restart with a shared state store", async () => {
    const state = new MemoryStore();
    const first = new TeamsConversationStore({ state });
    await first.recordUser("c", "hello");
    await first.recordAssistant("c", "hi");

    const second = new TeamsConversationStore({ state });
    const session = await second.getOrCreate("c", {}, makeAgent);

    expect(seededMessages(session).map((m) => m.content)).toEqual([
      "hello",
      "hi",
    ]);
    expect(await second.transcript("c")).toEqual([
      { text: "hello", isBot: false },
      { text: "hi", isBot: true },
    ]);
    expect(() => second.getTranscript("c")).toThrow(
      "[bot-teams] getTranscript is unavailable with a state store; use transcript()",
    );
  });

  it("without a store, behaviour matches today", async () => {
    const store = new TeamsConversationStore();
    void store.recordUser("c", "hello");
    void store.recordAssistant("c", "hi");

    expect(store.getTranscript("c")).toEqual([
      { text: "hello", isBot: false },
      { text: "hi", isBot: true },
    ]);
    expect(await store.transcript("c")).toEqual(store.getTranscript("c"));
  });
});

describe("TeamsAdapter history durability", () => {
  it("history survives an adapter restart with a shared store", async () => {
    const shared = new MemoryStore();
    const sink = { onTurn: async () => {} } as unknown as IngressSink;
    const make = async () => {
      const adapter = new TeamsAdapter({ ingress: "handler" });
      await adapter.start(sink, { stateStore: shared });
      return adapter;
    };

    const a = await make();
    await (a.conversationStore as TeamsConversationStore).recordUser(
      "conv-restart",
      "remember me",
    );

    const b = await make();
    const session = await b.conversationStore.getOrCreate(
      "conv-restart",
      {},
      makeAgent,
    );
    expect(
      (session.agent as unknown as { messages: unknown[] }).messages,
    ).toEqual([
      expect.objectContaining({ role: "user", content: "remember me" }),
    ]);
  });
});

describe("TeamsConversationStore history limits", () => {
  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid maxMessages %s",
    (v) => {
      expect(() => new TeamsConversationStore({ maxMessages: v })).toThrow(
        /history\.maxMessages/,
      );
    },
  );

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid ttlMs %s",
    (v) => {
      expect(() => new TeamsConversationStore({ ttlMs: v })).toThrow(
        /history\.ttlMs/,
      );
    },
  );

  it("TeamsAdapter rejects invalid history limits at construction", () => {
    expect(
      () =>
        new TeamsAdapter({ ingress: "handler", history: { maxMessages: 0 } }),
    ).toThrow(/history\.maxMessages/);
    expect(
      () => new TeamsAdapter({ ingress: "handler", history: { ttlMs: -5 } }),
    ).toThrow(/history\.ttlMs/);
  });

  it("passes maxMessages and ttlMs through to state.list.append", async () => {
    const state = new MemoryStore();
    const calls: unknown[] = [];
    const orig = state.list.append.bind(state.list);
    state.list.append = ((k: string, v: unknown, o: unknown) => {
      calls.push(o);
      return orig(k, v, o as never);
    }) as typeof state.list.append;
    const sink = { onTurn: async () => {} } as unknown as IngressSink;
    const adapter = new TeamsAdapter({
      ingress: "handler",
      history: { maxMessages: 7, ttlMs: 12_345 },
    });
    await adapter.start(sink, { stateStore: state });
    await (adapter.conversationStore as TeamsConversationStore).recordUser(
      "c",
      "hi",
    );
    expect(calls).toEqual([{ maxLen: 7, ttlMs: 12_345 }]);
  });
});

describe("TeamsConversationStore write ordering", () => {
  it("keeps assistant-then-user order when the assistant append is slow", async () => {
    const state = new MemoryStore();
    const orig = state.list.append.bind(state.list);
    state.list.append = (async (k: string, v: { role: string }, o: never) => {
      // Real delay: the assistant write takes 40 ms, user writes are instant.
      if (v.role === "assistant") await new Promise((r) => setTimeout(r, 40));
      return orig(k, v as never, o);
    }) as typeof state.list.append;
    const store = new TeamsConversationStore({ state });

    await store.recordUser("c", "q1");
    void store.recordAssistant("c", "a1"); // fire-and-forget, as the renderer does
    await store.recordUser("c", "q2");

    const t = await store.transcript("c");
    expect(t.map((m) => m.text)).toEqual(["q1", "a1", "q2"]);
  });

  it("a failed write does not block later writes", async () => {
    const state = new MemoryStore();
    const orig = state.list.append.bind(state.list);
    let first = true;
    state.list.append = (async (k: string, v: unknown, o: never) => {
      if (first) {
        first = false;
        throw new Error("boom");
      }
      return orig(k, v as never, o);
    }) as typeof state.list.append;
    const store = new TeamsConversationStore({ state });
    await expect(store.recordUser("c", "lost")).rejects.toThrow("boom");
    await store.recordUser("c", "kept");
    expect((await store.transcript("c")).map((m) => m.text)).toEqual(["kept"]);
  });
});
