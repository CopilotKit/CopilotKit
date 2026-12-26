import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { LogLevel, webApi } from "@slack/bolt";
import { slack } from "../adapter.js";
import type { IngressSink, PlatformEvent } from "@copilotkit/channels-core";

/**
 * With the assistant pane enabled (the default), Bolt's `Assistant` runs as
 * global middleware and claims every threaded DM and every
 * `assistant_thread_*` event without calling `next()`. Raw platform events
 * must still reach `onPlatformEvent` exactly once, while pane turns are
 * unchanged. Driven end to end through a real Bolt `App` (signed HTTP request
 * → `authorize` → global middleware → listeners); only the Web API layer is
 * stubbed.
 */

const SECRET = "test-signing-secret";

function signedRequest(payload: Record<string, unknown>): Request {
  const raw = JSON.stringify(payload);
  const ts = Math.floor(Date.now() / 1000);
  const hash = createHmac("sha256", SECRET)
    .update(`v0:${ts}:${raw}`)
    .digest("hex");
  return new Request("https://example.test/slack/events", {
    method: "POST",
    body: raw,
    headers: {
      "content-type": "application/json",
      "x-slack-signature": `v0=${hash}`,
      "x-slack-request-timestamp": String(ts),
    },
  });
}

const BOT_AUTH = { is_bot: true, user_id: "UB1", team_id: "T1" };
const ALICE_AUTH = { is_bot: false, user_id: "UALICE", team_id: "T1" };

function envelope(
  eventId: string,
  authorizations: Array<Record<string, unknown>>,
  event: Record<string, unknown>,
): Record<string, unknown> {
  return {
    type: "event_callback",
    team_id: "T1",
    api_app_id: "A1",
    event_id: eventId,
    event_context: `ctx-${eventId}`,
    event_time: 1,
    authorizations,
    event,
  };
}

/** A threaded DM reply — exactly what Bolt's `isAssistantMessage` claims. */
function threadedDm(
  eventId: string,
  authorizations: Array<Record<string, unknown>>,
): Record<string, unknown> {
  return envelope(eventId, authorizations, {
    type: "message",
    channel: "D_ALICE_BOB",
    channel_type: "im",
    user: "UALICE",
    text: "see you at lunch, bob",
    ts: "201.0",
    thread_ts: "200.0",
  });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
}

let apiCalls: string[];
beforeEach(() => {
  apiCalls = [];
  vi.spyOn(webApi.WebClient.prototype, "apiCall").mockImplementation(
    async function (method: string) {
      apiCalls.push(method);
      if (method === "auth.test")
        return {
          ok: true,
          user_id: "UB1",
          bot_id: "BB1",
          team_id: "T1",
        } as never;
      return { ok: true } as never;
    },
  );
});
afterEach(() => {
  vi.restoreAllMocks();
});

type Sink = IngressSink & {
  onTurn: ReturnType<typeof vi.fn>;
  onThreadStarted: ReturnType<typeof vi.fn>;
  onPlatformEvent: ReturnType<typeof vi.fn>;
};

function makeSink(): Sink {
  return {
    onTurn: vi.fn(async () => {}),
    onCommand: vi.fn(),
    onInteraction: vi.fn(),
    onReaction: vi.fn(),
    onThreadStarted: vi.fn(async () => {}),
    onPlatformEvent: vi.fn(async () => {}),
  } as unknown as Sink;
}

async function startMulti(eventAuthorizations: Array<Record<string, unknown>>) {
  const adapter = slack({
    ingress: "handler",
    signingSecret: SECRET,
    appToken: "xapp-1",
    authorize: async () => ({
      botToken: "xoxb-t1",
      botUserId: "UB1",
      botId: "BB1",
    }),
    logLevel: LogLevel.ERROR,
  });
  const fakeClient = {
    chat: { postMessage: vi.fn().mockResolvedValue({ ok: true, ts: "1.1" }) },
    users: { info: vi.fn().mockResolvedValue({ ok: true, user: {} }) },
    conversations: {
      info: vi.fn().mockResolvedValue({ ok: true, channel: {} }),
      replies: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
      history: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
    },
    apps: {
      event: {
        authorizations: {
          list: vi.fn().mockResolvedValue({
            authorizations: eventAuthorizations,
            response_metadata: {},
          }),
        },
      },
    },
  };
  (
    adapter as unknown as { workspaces: { makeClient: unknown } }
  ).workspaces.makeClient = () => fakeClient;
  (adapter as unknown as { appTokenClient: unknown }).appTokenClient =
    fakeClient;
  const sink = makeSink();
  await adapter.start(sink);
  return { adapter, sink };
}

function platformEvents(sink: Sink): PlatformEvent[] {
  return sink.onPlatformEvent.mock.calls.map((c) => c[0] as PlatformEvent);
}

describe("platform events with the assistant pane enabled (default)", () => {
  it("a threaded DM seen only via a person's user token reaches onPlatformEvent once and is never a turn", async () => {
    const { adapter, sink } = await startMulti([ALICE_AUTH]);
    const res = await adapter.handler!(
      signedRequest(threadedDm("EvUserTok", [ALICE_AUTH])),
    );
    expect(res.status).toBe(200);
    await settle();
    const evts = platformEvents(sink);
    expect(evts).toHaveLength(1);
    expect(evts[0]).toMatchObject({
      platform: "slack",
      type: "message",
      eventId: "EvUserTok",
      workspace: { id: "T1" },
    });
    expect(sink.onTurn).not.toHaveBeenCalled();
    expect(apiCalls).not.toContain("assistant.threads.setTitle");
  });

  it("a pane message under the bot's authorization is one turn and one platform event", async () => {
    const { adapter, sink } = await startMulti([BOT_AUTH]);
    await adapter.handler!(signedRequest(threadedDm("EvPane", [BOT_AUTH])));
    await settle();
    expect(sink.onTurn).toHaveBeenCalledTimes(1);
    expect(sink.onTurn.mock.calls[0]![0]).toMatchObject({
      conversationKey: "T1:D_ALICE_BOB::200.0",
    });
    expect(apiCalls).toContain("assistant.threads.setTitle");
    const evts = platformEvents(sink);
    expect(evts).toHaveLength(1);
    expect(evts[0]).toMatchObject({ type: "message", eventId: "EvPane" });
  });

  it("assistant_thread_started reaches onPlatformEvent once beside onThreadStarted", async () => {
    const { adapter, sink } = await startMulti([BOT_AUTH]);
    await adapter.handler!(
      signedRequest(
        envelope("EvStarted", [BOT_AUTH], {
          type: "assistant_thread_started",
          assistant_thread: {
            user_id: "UALICE",
            context: {},
            channel_id: "D_PANE",
            thread_ts: "300.0",
          },
          event_ts: "300.1",
        }),
      ),
    );
    await settle();
    expect(sink.onThreadStarted).toHaveBeenCalledTimes(1);
    const evts = platformEvents(sink);
    expect(evts).toHaveLength(1);
    expect(evts[0]).toMatchObject({
      type: "assistant_thread_started",
      eventId: "EvStarted",
    });
  });

  it("assistant_thread_context_changed reaches onPlatformEvent once", async () => {
    const { adapter, sink } = await startMulti([BOT_AUTH]);
    await adapter.handler!(
      signedRequest(
        envelope("EvCtx", [BOT_AUTH], {
          type: "assistant_thread_context_changed",
          assistant_thread: {
            user_id: "UALICE",
            context: { channel_id: "C1" },
            channel_id: "D_PANE",
            thread_ts: "300.0",
          },
          event_ts: "300.2",
        }),
      ),
    );
    await settle();
    const evts = platformEvents(sink);
    expect(evts).toHaveLength(1);
    expect(evts[0]).toMatchObject({
      type: "assistant_thread_context_changed",
    });
  });

  it("an event the Assistant does not claim is delivered exactly once", async () => {
    const { adapter, sink } = await startMulti([BOT_AUTH]);
    await adapter.handler!(
      signedRequest(
        envelope("EvChan", [BOT_AUTH], {
          type: "channel_created",
          channel: { id: "C9", name: "new", created: 1, creator: "UALICE" },
        }),
      ),
    );
    // A top-level DM goes through the ordinary message listener (one turn).
    await adapter.handler!(
      signedRequest(
        envelope("EvTopDm", [BOT_AUTH], {
          type: "message",
          channel: "D_TOP",
          channel_type: "im",
          user: "UALICE",
          text: "hello",
          ts: "400.0",
        }),
      ),
    );
    await settle();
    const ids = platformEvents(sink).map((e) => e.eventId);
    expect(ids).toEqual(["EvChan", "EvTopDm"]);
    expect(sink.onTurn).toHaveBeenCalledTimes(1);
  });

  it("a throwing platform-event handler does not stop the pane turn", async () => {
    const { adapter, sink } = await startMulti([BOT_AUTH]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    sink.onPlatformEvent.mockRejectedValueOnce(new Error("boom"));
    await adapter.handler!(signedRequest(threadedDm("EvThrow", [BOT_AUTH])));
    await settle();
    expect(sink.onTurn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalled();
  });
});

describe("platform events with the assistant pane in single botToken mode", () => {
  it("a threaded DM is one pane turn and one platform event", async () => {
    const adapter = slack({
      ingress: "handler",
      signingSecret: SECRET,
      botToken: "xoxb-single",
      logLevel: LogLevel.ERROR,
    });
    const sink = makeSink();
    await adapter.start(sink);
    await adapter.handler!(signedRequest(threadedDm("EvSingle", [BOT_AUTH])));
    await settle();
    expect(sink.onTurn).toHaveBeenCalledTimes(1);
    expect(platformEvents(sink).map((e) => e.eventId)).toEqual(["EvSingle"]);
  });
});
