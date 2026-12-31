import { createHmac } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import { LogLevel } from "@slack/bolt";
import { slack } from "../adapter.js";
import type { IngressSink, PlatformEvent } from "@copilotkit/channels-core";
import { attachSlackListener } from "../slack-listener.js";
import type { SlackConversationStore } from "../conversation-store.js";
import type { IncomingTurn } from "../types.js";

type MessageHandler = (args: {
  message: Record<string, unknown>;
  body: Record<string, unknown>;
  context: Record<string, unknown>;
  client: object;
}) => unknown;

function setup(opts: { multiWorkspace?: boolean }) {
  let handler: MessageHandler | undefined;
  const app = {
    event: () => {},
    command: () => {},
    message(h: MessageHandler) {
      handler = h;
    },
  };
  const turns: IncomingTurn[] = [];
  attachSlackListener({
    app: app as unknown as Parameters<typeof attachSlackListener>[0]["app"],
    store: {
      has: vi.fn(async () => false),
    } as unknown as SlackConversationStore,
    botUserId: "UCONFIGURED",
    multiWorkspace: opts.multiWorkspace,
    onTurn: async (turn) => {
      turns.push(turn);
    },
    onCommand: async () => {},
  });
  const fire = (
    body: Record<string, unknown>,
    context: Record<string, unknown>,
  ) =>
    handler?.({
      message: {
        channel: "D1",
        channel_type: "im",
        ts: "1.1",
        user: "UALICE",
        text: "hello",
      },
      body: { team_id: "T1", api_app_id: "A1", ...body },
      context: { teamId: "T1", ...context },
      client: {},
    });
  return { turns, fire };
}

describe("slack-listener user-token events", () => {
  it("a DM between two people seen via a user token never becomes a turn (listener)", async () => {
    const f = setup({ multiWorkspace: true });
    await f.fire(
      { authorizations: [{ is_bot: false, user_id: "UALICE" }] },
      { botUserId: "UB1" },
    );
    expect(f.turns).toHaveLength(0);
  });

  it("a DM to the bot is still a turn", async () => {
    const f = setup({ multiWorkspace: true });
    await f.fire(
      { authorizations: [{ is_bot: true, user_id: "UB1" }] },
      { botUserId: "UB1" },
    );
    expect(f.turns).toHaveLength(1);
  });

  it("single botToken mode turn routing is unchanged", async () => {
    const f = setup({});
    await f.fire({}, { botUserId: "UB1" });
    expect(f.turns).toHaveLength(1);
  });
});

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
}

const envelope = (
  eventId: string,
  inner: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) => ({
  type: "event_callback",
  team_id: "T1",
  api_app_id: "A1",
  event_id: eventId,
  event_time: 1,
  event: inner,
  ...extra,
});

describe("slack raw platform events (adapter level)", () => {
  const SECRET = "test-signing-secret";

  function signed(payload: Record<string, unknown>): Request {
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

  async function start(opts: { appToken?: string } = {}) {
    const adapter = slack({
      ingress: "handler",
      signingSecret: SECRET,
      authorize: async () => ({
        botToken: "xoxb-t1",
        botUserId: "UB1",
        botId: "BB1",
      }),
      assistant: false,
      logLevel: LogLevel.ERROR,
      ...opts,
    });
    // Multi-workspace mode builds a real WebClient per workspace by default;
    // stub both factories so a stray Web API call can never reach slack.com
    // with a fake token (and be swallowed).
    const fakeClient = {
      auth: { test: vi.fn().mockResolvedValue({ ok: true }) },
      users: { info: vi.fn().mockResolvedValue({ ok: true, user: {} }) },
      conversations: {
        info: vi.fn().mockResolvedValue({ ok: true, channel: {} }),
        replies: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
        history: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
      },
      chat: { postMessage: vi.fn().mockResolvedValue({ ok: true, ts: "1.1" }) },
      apps: {
        event: {
          authorizations: {
            list: vi
              .fn()
              .mockResolvedValue({ authorizations: [], response_metadata: {} }),
          },
        },
      },
    };
    (
      adapter as unknown as { workspaces: { makeClient: unknown } }
    ).workspaces.makeClient = () => fakeClient;
    (adapter as unknown as { appTokenClient: unknown }).appTokenClient =
      fakeClient;
    const events: PlatformEvent[] = [];
    const turns: unknown[] = [];
    const sink = {
      onTurn: vi.fn(async (t: unknown) => {
        turns.push(t);
      }),
      onCommand: vi.fn(),
      onInteraction: vi.fn(),
      onReaction: vi.fn(),
      onPlatformEvent: vi.fn(async (e: PlatformEvent) => {
        events.push(e);
      }),
    } as unknown as IngressSink;
    await adapter.start(sink);
    return { adapter, events, turns };
  }

  it("a DM between two people seen via a user token is a platform event and never a turn", async () => {
    const { adapter, events, turns } = await start();
    const res = await adapter.handler!(
      signed(
        envelope(
          "EvDM",
          {
            type: "message",
            channel: "D1",
            channel_type: "im",
            user: "UALICE",
            text: "hi bob",
            ts: "1.000001",
          },
          {
            authorizations: [
              { is_bot: false, user_id: "UALICE", team_id: "T1" },
            ],
          },
        ),
      ),
    );
    expect(res.status).toBe(200);
    await settle();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      platform: "slack",
      workspace: { id: "T1" },
      eventId: "EvDM",
      type: "message",
    });
    expect(turns).toHaveLength(0);
  });

  it("a channel message without mention reaches onPlatformEvent", async () => {
    const { adapter, events } = await start();
    await adapter.handler!(
      signed(
        envelope(
          "EvCh",
          {
            type: "message",
            channel: "C1",
            channel_type: "channel",
            user: "UALICE",
            text: "no mention here",
            ts: "2.000001",
          },
          { authorizations: [{ is_bot: true, user_id: "UB1", team_id: "T1" }] },
        ),
      ),
    );
    await settle();
    expect(events.map((e) => e.eventId)).toEqual(["EvCh"]);
    expect(events[0]!.type).toBe("message");
  });

  it("app_uninstalled reaches onPlatformEvent with authorizations() resolving []", async () => {
    const { adapter, events } = await start({ appToken: "xapp-test" });
    await adapter.handler!(
      signed(envelope("EvUn", { type: "app_uninstalled" })),
    );
    await settle();
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe("app_uninstalled");
    expect(events[0]!.authorizations).toBeTypeOf("function");
    await expect(events[0]!.authorizations!()).resolves.toEqual([]);
  });

  it("authorizations() lists every page via the app-token client", async () => {
    const { adapter, events } = await start({ appToken: "xapp-test" });
    const list = vi
      .fn()
      .mockResolvedValueOnce({
        authorizations: [{ team_id: "T1", user_id: "U1", is_bot: true }],
        response_metadata: { next_cursor: "c2" },
      })
      .mockResolvedValueOnce({
        authorizations: [{ team_id: "T2", user_id: "U2", is_bot: false }],
        response_metadata: { next_cursor: "" },
      });
    (adapter as unknown as { appTokenClient: unknown }).appTokenClient = {
      apps: { event: { authorizations: { list } } },
    };
    await adapter.handler!(
      signed(
        envelope(
          "EvAz",
          { type: "app_uninstalled" },
          { event_context: "ctx-1" },
        ),
      ),
    );
    await settle();
    await expect(events[0]!.authorizations!()).resolves.toEqual([
      { teamId: "T1", userId: "U1", isBot: true },
      { teamId: "T2", userId: "U2", isBot: false },
    ]);
    expect(list).toHaveBeenNthCalledWith(1, { event_context: "ctx-1" });
    expect(list).toHaveBeenNthCalledWith(2, {
      event_context: "ctx-1",
      cursor: "c2",
    });
  });

  it("authorizations() is undefined without appToken", async () => {
    const { adapter, events } = await start();
    await adapter.handler!(
      signed(envelope("EvNo", { type: "app_uninstalled" })),
    );
    await settle();
    expect(events).toHaveLength(1);
    expect(events[0]!.authorizations).toBeUndefined();
  });
});

describe("multi-workspace turn rule when Slack inlines a user authorization", () => {
  type Handler = (args: Record<string, unknown>) => unknown;

  function setupBoth(opts: {
    listAuthorizations?: (
      ec: string,
    ) => Promise<Array<{ userId?: string; isBot: boolean }>>;
  }) {
    let onMessage: Handler | undefined;
    let onMention: Handler | undefined;
    const app = {
      event: (name: string, h: Handler) => {
        if (name === "app_mention") onMention = h;
      },
      command: () => {},
      message(h: Handler) {
        onMessage = h;
      },
    };
    const turns: IncomingTurn[] = [];
    attachSlackListener({
      app: app as unknown as Parameters<typeof attachSlackListener>[0]["app"],
      store: {
        has: vi.fn(async () => false),
      } as unknown as SlackConversationStore,
      botUserId: undefined,
      multiWorkspace: true,
      ...(opts.listAuthorizations
        ? { listAuthorizations: opts.listAuthorizations }
        : {}),
      onTurn: async (turn) => {
        turns.push(turn);
      },
      onCommand: async () => {},
    });
    const userAuthBody = {
      team_id: "T1",
      api_app_id: "A1",
      event_context: "ctx-1",
      authorizations: [{ is_bot: false, user_id: "UALICE", team_id: "T1" }],
    };
    const mention = (context: Record<string, unknown>) =>
      onMention?.({
        event: {
          type: "app_mention",
          channel: "C1",
          user: "UALICE",
          text: "<@UB1> hello",
          ts: "3.1",
        },
        body: userAuthBody,
        context: { teamId: "T1", ...context },
        client: {},
      });
    const dm = () =>
      onMessage?.({
        message: {
          channel: "D1",
          channel_type: "im",
          ts: "4.1",
          user: "UALICE",
          text: "hello",
        },
        body: userAuthBody,
        context: { teamId: "T1", botUserId: "UB1", botToken: "xoxb-t1" },
        client: {},
      });
    return { turns, mention, dm };
  }

  it("an app_mention whose inline authorization is a user still becomes a turn", async () => {
    const f = setupBoth({});
    await f.mention({ botUserId: "UB1", botToken: "xoxb-t1" });
    expect(f.turns).toHaveLength(1);
    expect(f.turns[0]!.userText).toBe("hello");
  });

  it("an app_mention with no resolved bot installation is not a turn", async () => {
    const f = setupBoth({});
    await f.mention({ userToken: "xoxp-alice" });
    expect(f.turns).toHaveLength(0);
  });

  it("a DM to the bot inlined under the sender's user authorization is a turn when the bot is among the event's authorizations", async () => {
    const list = vi.fn(async () => [
      { userId: "UALICE", isBot: false },
      { userId: "UB1", isBot: true },
    ]);
    const f = setupBoth({ listAuthorizations: list });
    await f.dm();
    expect(list).toHaveBeenCalledWith("ctx-1");
    expect(f.turns).toHaveLength(1);
  });

  it("a DM between two people never becomes a turn even with the authorization list", async () => {
    const f = setupBoth({
      listAuthorizations: async () => [
        { userId: "UALICE", isBot: false },
        { userId: "UBOB", isBot: false },
      ],
    });
    await f.dm();
    expect(f.turns).toHaveLength(0);
  });

  it("another app's bot authorization does not make the bot party to a DM", async () => {
    const f = setupBoth({
      listAuthorizations: async () => [{ userId: "UOTHERBOT", isBot: true }],
    });
    await f.dm();
    expect(f.turns).toHaveLength(0);
  });

  it("a user-authorized DM is dropped without an app token or when the lookup fails", async () => {
    const none = setupBoth({});
    await none.dm();
    expect(none.turns).toHaveLength(0);
    const failing = setupBoth({
      listAuthorizations: async () => {
        throw new Error("boom");
      },
    });
    await failing.dm();
    expect(failing.turns).toHaveLength(0);
  });
});

describe("app_mention under a user authorization (adapter level)", () => {
  const SECRET = "test-signing-secret";

  function signed(payload: Record<string, unknown>): Request {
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

  it("becomes exactly one turn through Bolt's resolved installation", async () => {
    const adapter = slack({
      ingress: "handler",
      signingSecret: SECRET,
      authorize: async () => ({
        botToken: "xoxb-t1",
        botUserId: "UB1",
        botId: "BB1",
      }),
      assistant: false,
      logLevel: LogLevel.ERROR,
    });
    const turns: unknown[] = [];
    await adapter.start({
      onTurn: vi.fn(async (t: unknown) => {
        turns.push(t);
      }),
      onCommand: vi.fn(),
      onInteraction: vi.fn(),
      onReaction: vi.fn(),
    } as unknown as IngressSink);
    const res = await adapter.handler!(
      signed(
        envelope(
          "EvMention",
          {
            type: "app_mention",
            channel: "C1",
            user: "UALICE",
            text: "<@UB1> status?",
            ts: "5.000001",
            event_ts: "5.000001",
          },
          {
            authorizations: [
              { is_bot: false, user_id: "UALICE", team_id: "T1" },
            ],
          },
        ),
      ),
    );
    expect(res.status).toBe(200);
    await settle();
    expect(turns).toHaveLength(1);
  });
});
