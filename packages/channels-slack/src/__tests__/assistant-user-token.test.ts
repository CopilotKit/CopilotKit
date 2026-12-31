import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { LogLevel, webApi } from "@slack/bolt";
import { slack } from "../adapter.js";
import type { IngressSink } from "@copilotkit/channels-core";

/**
 * Multi-workspace (authorize) mode: a message the app sees only through a
 * person's user token never starts a bot turn — including threaded DMs, which
 * Bolt's `Assistant` middleware claims before the ordinary message listener
 * runs. Driven end to end through a real Bolt `App` (signed HTTP request →
 * `authorize` → Assistant middleware); only the Web API layer is stubbed.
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

/** A threaded DM reply — exactly what Bolt's `isAssistantMessage` claims. */
function threadedDm(
  eventId: string,
  authorizations: Array<Record<string, unknown>>,
  inner: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "event_callback",
    team_id: "T1",
    api_app_id: "A1",
    event_id: eventId,
    event_context: `ctx-${eventId}`,
    event_time: 1,
    authorizations,
    event: {
      type: "message",
      channel: "D_ALICE_BOB",
      channel_type: "im",
      user: "UALICE",
      text: "see you at lunch, bob",
      ts: "201.0",
      thread_ts: "200.0",
      ...inner,
    },
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
}

// Bolt builds its own WebClient per resolved token for listener args (that is
// what `setTitle` / `say` use). Intercept every Web API call at the prototype
// so nothing reaches slack.com and the calls Bolt makes are observable.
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

async function startMulti(opts: {
  appToken?: string;
  eventAuthorizations?: Array<Record<string, unknown>>;
}) {
  const adapter = slack({
    ingress: "handler",
    signingSecret: SECRET,
    authorize: async () => ({
      botToken: "xoxb-t1",
      botUserId: "UB1",
      botId: "BB1",
    }),
    logLevel: LogLevel.ERROR,
    ...(opts.appToken ? { appToken: opts.appToken } : {}),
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
            authorizations: opts.eventAuthorizations ?? [],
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
  const sink = {
    onTurn: vi.fn(async () => {}),
    onCommand: vi.fn(),
    onInteraction: vi.fn(),
    onReaction: vi.fn(),
    onThreadStarted: vi.fn(async () => {}),
  } as unknown as IngressSink & { onTurn: ReturnType<typeof vi.fn> };
  await adapter.start(sink);
  return { adapter, sink, fakeClient };
}

describe("assistant middleware under a person's user token (multi-workspace)", () => {
  it("a threaded human-to-human DM seen only via a user token starts no turn and sets no title", async () => {
    const { adapter, sink } = await startMulti({ appToken: "xapp-1" });
    const res = await adapter.handler!(
      signedRequest(threadedDm("EvHuman", [ALICE_AUTH])),
    );
    expect(res.status).toBe(200);
    await settle();
    expect(sink.onTurn).not.toHaveBeenCalled();
    expect(apiCalls).not.toContain("assistant.threads.setTitle");
  });

  it("is dropped without an app token to verify the authorization list", async () => {
    const { adapter, sink } = await startMulti({});
    await adapter.handler!(signedRequest(threadedDm("EvNoApp", [ALICE_AUTH])));
    await settle();
    expect(sink.onTurn).not.toHaveBeenCalled();
    expect(apiCalls).not.toContain("assistant.threads.setTitle");
  });

  it("a genuine pane message under the bot's own authorization is one turn", async () => {
    const { adapter, sink } = await startMulti({ appToken: "xapp-1" });
    await adapter.handler!(signedRequest(threadedDm("EvPane", [BOT_AUTH])));
    await settle();
    expect(sink.onTurn).toHaveBeenCalledTimes(1);
    expect(sink.onTurn.mock.calls[0]![0]).toMatchObject({
      conversationKey: "T1:D_ALICE_BOB::200.0",
      userText: "see you at lunch, bob",
    });
    expect(apiCalls).toContain("assistant.threads.setTitle");
  });

  it("a pane message inlined under the sender's user token is one turn when the bot is among the event's authorizations", async () => {
    const { adapter, sink, fakeClient } = await startMulti({
      appToken: "xapp-1",
      eventAuthorizations: [ALICE_AUTH, BOT_AUTH],
    });
    await adapter.handler!(signedRequest(threadedDm("EvBoth", [ALICE_AUTH])));
    await settle();
    expect(fakeClient.apps.event.authorizations.list).toHaveBeenCalledWith({
      event_context: "ctx-EvBoth",
    });
    expect(sink.onTurn).toHaveBeenCalledTimes(1);
  });

  it("the bot's own reply in a pane thread is not a turn", async () => {
    const { adapter, sink } = await startMulti({ appToken: "xapp-1" });
    await adapter.handler!(
      signedRequest(
        threadedDm("EvSelf", [BOT_AUTH], {
          user: "UB1",
          bot_id: "BB1",
          text: "here is my answer",
        }),
      ),
    );
    await settle();
    expect(sink.onTurn).not.toHaveBeenCalled();
  });
});

describe("assistant middleware in single botToken mode", () => {
  it("is unchanged: a threaded DM is one pane turn whatever its inline authorization", async () => {
    const adapter = slack({
      ingress: "handler",
      signingSecret: SECRET,
      botToken: "xoxb-single",
      logLevel: LogLevel.ERROR,
    });
    const sink = {
      onTurn: vi.fn(async () => {}),
      onCommand: vi.fn(),
      onInteraction: vi.fn(),
      onReaction: vi.fn(),
      onThreadStarted: vi.fn(async () => {}),
    } as unknown as IngressSink & { onTurn: ReturnType<typeof vi.fn> };
    await adapter.start(sink);
    await adapter.handler!(signedRequest(threadedDm("EvSingle", [ALICE_AUTH])));
    await settle();
    expect(sink.onTurn).toHaveBeenCalledTimes(1);
    expect(sink.onTurn.mock.calls[0]![0]).toMatchObject({
      conversationKey: "D_ALICE_BOB::200.0",
    });
    expect(apiCalls).toContain("assistant.threads.setTitle");
  });
});
