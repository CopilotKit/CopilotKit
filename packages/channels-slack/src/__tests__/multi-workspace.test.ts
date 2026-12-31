import { createHmac } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import { LogLevel } from "@slack/bolt";
import { slack } from "../adapter.js";
import type { SlackAuthorize, SlackInstallation } from "../index.js";
import type { IngressSink } from "@copilotkit/channels-core";
import { createChannel } from "@copilotkit/channels-core";
import { AbstractAgent } from "@ag-ui/client";
import { EMPTY } from "rxjs";
import { Actions, Button, Modal, TextInput } from "@copilotkit/channels-ui";

/**
 * One app serving many workspaces: `authorize` resolves each event's
 * installation. Not installed → ack and drop; authorize failure → 500 so
 * Slack redelivers and the event_id stays unseen.
 */

const SECRET = "test-signing-secret";

const INSTALLATIONS: Record<string, SlackInstallation> = {
  T1: { botToken: "xoxb-t1", botUserId: "UB1", botId: "BB1" },
  T2: { botToken: "xoxb-t2", botUserId: "UB2", botId: "BB2" },
};

class NoopAgent extends AbstractAgent {
  run() {
    return EMPTY;
  }
}

function signedRequest(raw: string): Request {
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

function dm(teamId: string, eventId: string): string {
  return JSON.stringify({
    type: "event_callback",
    team_id: teamId,
    api_app_id: "A1",
    event_id: eventId,
    event_time: 1,
    authorizations: [
      {
        is_bot: true,
        user_id: INSTALLATIONS[teamId]?.botUserId ?? "UB1",
        team_id: teamId,
      },
    ],
    event: {
      type: "message",
      channel: "D1",
      channel_type: "im",
      user: "U1",
      text: "hello",
      ts: "1.000001",
    },
  });
}

async function startChannel(authorize: SlackAuthorize) {
  const adapter = slack({
    ingress: "handler",
    signingSecret: SECRET,
    authorize,
    assistant: false,
    logLevel: LogLevel.ERROR,
  });
  const client = {
    chat: {
      postMessage: vi.fn().mockResolvedValue({ ok: true, ts: "2.0001" }),
      update: vi.fn().mockResolvedValue({ ok: true }),
    },
    users: { info: vi.fn().mockResolvedValue({ user: { id: "U1" } }) },
    conversations: {
      replies: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
      history: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
    },
  };
  (
    adapter as unknown as { workspaces: { makeClient: unknown } }
  ).workspaces.makeClient = () => client;
  (adapter as unknown as { store: { client: unknown } }).store.client = client;

  const onMessage = vi.fn();
  const channel = createChannel({
    identifyUser: "platform",
    adapters: [adapter],
    agent: () => new NoopAgent(),
  });
  channel.onMessage(onMessage);
  await channel.ɵruntime.start();
  return { adapter, channel, onMessage };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
}

describe("authorize (many workspaces)", () => {
  it("authorize returning null acks and drops the event", async () => {
    const authorize = vi.fn<SlackAuthorize>(
      async ({ teamId }) => INSTALLATIONS[teamId ?? ""] ?? null,
    );
    const { adapter, channel, onMessage } = await startChannel(authorize);
    try {
      const res = await adapter.handler!(signedRequest(dm("T9", "Ev9")));
      expect(res.status).toBe(200);
      await settle();
      expect(authorize).toHaveBeenCalledWith(
        expect.objectContaining({ teamId: "T9", isEnterpriseInstall: false }),
      );
      expect(onMessage).not.toHaveBeenCalled();
    } finally {
      await channel.ɵruntime.stop();
    }
  });

  it("authorize throwing answers 500 and leaves event_id unseen", async () => {
    let healthy = false;
    const authorize = vi.fn<SlackAuthorize>(async ({ teamId }) => {
      if (!healthy) throw new Error("installation store unavailable");
      return INSTALLATIONS[teamId ?? ""] ?? null;
    });
    const { adapter, channel, onMessage } = await startChannel(authorize);
    try {
      const first = await adapter.handler!(signedRequest(dm("T2", "Ev2")));
      expect(first.status).toBe(500);
      await settle();
      expect(onMessage).not.toHaveBeenCalled();

      healthy = true;
      const redelivery = await adapter.handler!(signedRequest(dm("T2", "Ev2")));
      expect(redelivery.status).toBe(200);
      await settle();
      expect(onMessage).toHaveBeenCalledTimes(1);
    } finally {
      await channel.ɵruntime.stop();
    }
  });

  it("giving both botToken and authorize throws", () => {
    expect(() =>
      slack({
        ingress: "handler",
        signingSecret: SECRET,
        botToken: "xoxb-test",
        authorize: async () => INSTALLATIONS.T1!,
      }),
    ).toThrow("[slack-adapter] pass botToken or authorize, not both");
  });
});

const BOT_USER: Record<string, string> = { T1: "UB1", T2: "UB2" };

function event(
  teamId: string,
  eventId: string,
  inner: Record<string, unknown>,
): string {
  return JSON.stringify({
    type: "event_callback",
    team_id: teamId,
    api_app_id: "A1",
    event_id: eventId,
    event_time: 1,
    authorizations: [
      { is_bot: true, user_id: BOT_USER[teamId] ?? "UB1", team_id: teamId },
    ],
    event: inner,
  });
}

function im(
  teamId: string,
  eventId: string,
  user: string,
  extra: Record<string, unknown> = {},
): string {
  return event(teamId, eventId, {
    type: "message",
    channel: "D1",
    channel_type: "im",
    user,
    text: "hello",
    ts: "1.000001",
    ...extra,
  });
}

function channelMention(teamId: string, eventId: string): string {
  return event(teamId, eventId, {
    type: "app_mention",
    channel: "C1",
    user: "U1",
    text: `<@${BOT_USER[teamId]}> hi`,
    ts: "5.000001",
  });
}

function makeSink() {
  return {
    onTurn: vi.fn(async () => {}),
    onInteraction: vi.fn(),
    onWelcome: vi.fn(),
    onCommand: vi.fn(),
    onThreadStarted: vi.fn(async () => {}),
    onReaction: vi.fn(),
    onModalSubmit: vi.fn(async () => {}),
    onModalClose: vi.fn(),
  } satisfies IngressSink;
}

async function startWithSink(
  options: { assistant?: false | Record<string, never> } = {},
  beforeStart?: (adapter: ReturnType<typeof slack>) => void,
) {
  const adapter = slack({
    ingress: "handler",
    signingSecret: SECRET,
    authorize: async ({ teamId }) => INSTALLATIONS[teamId ?? ""] ?? null,
    assistant: options.assistant ?? false,
    logLevel: LogLevel.ERROR,
  });
  const client = {
    chat: { postMessage: vi.fn().mockResolvedValue({ ok: true, ts: "2.1" }) },
    users: {
      info: vi.fn().mockResolvedValue({ user: { id: "U1", name: "u" } }),
    },
    conversations: {
      replies: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
      history: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
    },
  };
  (
    adapter as unknown as { workspaces: { makeClient: unknown } }
  ).workspaces.makeClient = () => client;
  (adapter as unknown as { store: { client: unknown } }).store.client = client;
  const sink = makeSink();
  beforeStart?.(adapter);
  await adapter.start(sink);
  return { adapter, sink };
}

describe("turns per workspace", () => {
  it("each workspace's own bot posts are ignored (loop guard per workspace)", async () => {
    const { adapter, sink } = await startWithSink();
    // T1's bot talking in T1, T2's bot talking in T2: both are our own posts.
    await adapter.handler!(signedRequest(im("T1", "Ev1", "UB1")));
    await adapter.handler!(signedRequest(im("T2", "Ev2", "UB2")));
    await settle();
    expect(sink.onTurn).not.toHaveBeenCalled();

    // T1's bot id is an ordinary user in T2 and the other way round.
    await adapter.handler!(signedRequest(im("T2", "Ev3", "UB1")));
    await adapter.handler!(signedRequest(im("T1", "Ev4", "UB2")));
    await settle();
    expect(sink.onTurn).toHaveBeenCalledTimes(2);
  });

  it("identityContext tenant is the event's workspace", async () => {
    const identify = vi.fn(() => ({ id: "app-user", name: "App User" }));
    const adapter = slack({
      ingress: "handler",
      signingSecret: SECRET,
      authorize: async ({ teamId }) => INSTALLATIONS[teamId ?? ""] ?? null,
      assistant: false,
      logLevel: LogLevel.ERROR,
    });
    const client = {
      chat: { postMessage: vi.fn().mockResolvedValue({ ok: true, ts: "2.1" }) },
      conversations: {
        replies: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
        history: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
      },
    };
    (
      adapter as unknown as { workspaces: { makeClient: unknown } }
    ).workspaces.makeClient = () => client;
    (adapter as unknown as { store: { client: unknown } }).store.client =
      client;
    const channel = createChannel({
      identifyUser: identify,
      adapters: [adapter],
      agent: () => new NoopAgent(),
    });
    channel.onMessage(vi.fn());
    await channel.ɵruntime.start();
    try {
      await adapter.handler!(signedRequest(im("T2", "EvId", "U1")));
      await settle();
      expect(identify).toHaveBeenCalledTimes(1);
      const ctx = (
        identify.mock.calls[0] as unknown as [
          { tenant: { id: string }; installation: { id: string } },
        ]
      )[0];
      expect(ctx.tenant.id).toBe("T2");
      expect(ctx.installation.id).toBe("A1");
    } finally {
      await channel.ɵruntime.stop();
    }
  });

  it("same channel id in two workspaces yields two conversation keys", async () => {
    const { adapter, sink } = await startWithSink();
    await adapter.handler!(signedRequest(channelMention("T1", "EvK1")));
    await adapter.handler!(signedRequest(channelMention("T2", "EvK2")));
    await settle();
    const calls = sink.onTurn.mock.calls as unknown as Array<
      [{ conversationKey: string; replyTarget: Record<string, unknown> }]
    >;
    expect(calls.map(([t]) => t.conversationKey).sort()).toEqual([
      "T1:C1::5.000001",
      "T2:C1::5.000001",
    ]);
    const t2 = calls.find(([t]) => t.conversationKey.startsWith("T2:"))![0];
    expect(t2.replyTarget).toMatchObject({ channel: "C1", teamId: "T2" });
  });

  it("single botToken mode keeps the legacy conversation key", async () => {
    const adapter = slack({
      ingress: "handler",
      signingSecret: SECRET,
      botToken: "xoxb-single",
      assistant: false,
      logLevel: LogLevel.ERROR,
    });
    const handlers: Record<string, (args: unknown) => Promise<void>> = {};
    (adapter as unknown as { app: unknown }).app = {
      init: vi.fn().mockResolvedValue(undefined),
      start: vi.fn().mockResolvedValue(undefined),
      event: (name: string, h: (args: unknown) => Promise<void>) => {
        handlers[name] = h;
      },
      message: vi.fn(),
      action: vi.fn(),
      command: vi.fn(),
      view: vi.fn(),
      assistant: vi.fn(),
      use: vi.fn(),
    };
    const client = {
      auth: {
        test: vi.fn().mockResolvedValue({ user_id: "UB1", team_id: "T1" }),
      },
      conversations: { replies: vi.fn(), history: vi.fn() },
    };
    (adapter as unknown as { client: unknown }).client = client;
    const sink = makeSink();
    await adapter.start(sink);
    await handlers.app_mention!({
      event: {
        type: "app_mention",
        channel: "C1",
        user: "U1",
        text: "<@UB1> hi",
        ts: "5.000001",
      },
      body: { event_id: "EvS", team_id: "T1" },
      client: {},
      context: { teamId: "T1" },
    });
    const [turn] = sink.onTurn.mock.calls[0] as unknown as [
      { conversationKey: string; replyTarget: Record<string, unknown> },
    ];
    expect(turn.conversationKey).toBe("C1::5.000001");
    expect(turn.replyTarget).not.toHaveProperty("teamId");
    expect(turn.replyTarget).not.toHaveProperty("enterpriseId");
  });

  it("single botToken mode keeps the legacy identity context", async () => {
    const adapter = slack({
      ingress: "handler",
      signingSecret: SECRET,
      botToken: "xoxb-single",
      assistant: false,
      logLevel: LogLevel.ERROR,
    });
    const handlers: Record<string, (args: unknown) => Promise<void>> = {};
    (adapter as unknown as { app: unknown }).app = {
      init: vi.fn().mockResolvedValue(undefined),
      start: vi.fn().mockResolvedValue(undefined),
      event: (name: string, h: (args: unknown) => Promise<void>) => {
        handlers[name] = h;
      },
      message: vi.fn(),
      action: vi.fn(),
      command: vi.fn(),
      view: vi.fn(),
      assistant: vi.fn(),
      use: vi.fn(),
    };
    const client = {
      auth: {
        test: vi
          .fn()
          .mockResolvedValue({ user_id: "UB1", team_id: "T1", bot_id: "B1" }),
      },
      conversations: { replies: vi.fn(), history: vi.fn() },
    };
    (adapter as unknown as { client: unknown }).client = client;
    const sink = makeSink();
    await adapter.start(sink);
    await handlers.app_mention!({
      event: {
        type: "app_mention",
        channel: "C1",
        user: "U1",
        text: "<@UB1> hi",
        ts: "5.000001",
      },
      body: { event_id: "EvS", team_id: "T9", api_app_id: "A9" },
      client: {},
      context: { teamId: "T9" },
    });
    const [turn] = sink.onTurn.mock.calls[0] as unknown as [
      {
        identityContext: {
          tenant: { id: string };
          installation: { id: string };
        };
      },
    ];
    expect(turn.identityContext.tenant.id).toBe("T1");
    expect(turn.identityContext.installation.id).toBe("B1");
  });

  it("an assistant pane thread in T2 gets a T2-scoped conversation key", async () => {
    const { adapter, sink } = await startWithSink({ assistant: {} });
    await adapter.handler!(
      signedRequest(
        event("T2", "EvP", {
          type: "assistant_thread_started",
          assistant_thread: {
            user_id: "U1",
            channel_id: "D1",
            thread_ts: "100.0",
            context: {},
          },
        }),
      ),
    );
    await settle();
    expect(sink.onThreadStarted).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationKey: "T2:D1::100.0",
        replyTarget: expect.objectContaining({ teamId: "T2" }),
      }),
    );
  });

  it("a T2 turn seeds history through the store with teamId T2", async () => {
    const { adapter } = await startWithSink();
    const getOrCreate = vi
      .spyOn(
        (
          adapter as unknown as {
            store: { getOrCreate: (...a: unknown[]) => Promise<unknown> };
          }
        ).store,
        "getOrCreate",
      )
      .mockResolvedValue({ agent: new NoopAgent() });
    await adapter.conversationStore.getOrCreate(
      "T2:C1::5.000001",
      { channel: "C1", teamId: "T2" },
      () => new NoopAgent(),
    );
    expect(getOrCreate.mock.calls[0]![0]).toEqual({
      teamId: "T2",
      channelId: "C1",
      scope: "5.000001",
    });
  });
});

function signedForm(payload: unknown): Request {
  const raw = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
  const ts = Math.floor(Date.now() / 1000);
  const hash = createHmac("sha256", SECRET)
    .update(`v0:${ts}:${raw}`)
    .digest("hex");
  return new Request("https://example.test/slack/events", {
    method: "POST",
    body: raw,
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      "x-slack-signature": `v0=${hash}`,
      "x-slack-request-timestamp": String(ts),
    },
  });
}

describe("interactions, reactions and modals per workspace", () => {
  it("a click in a second workspace routes to its own conversation", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const clicks: string[] = [];
    const adapter = slack({
      ingress: "handler",
      signingSecret: SECRET,
      authorize: async ({ teamId }) => INSTALLATIONS[teamId ?? ""] ?? null,
      assistant: false,
      logLevel: LogLevel.ERROR,
    });
    const postMessage = vi.fn().mockResolvedValue({ ok: true, ts: "6.0001" });
    const client = {
      chat: { postMessage, update: vi.fn().mockResolvedValue({ ok: true }) },
      users: { info: vi.fn().mockResolvedValue({ user: { id: "U1" } }) },
      conversations: {
        replies: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
        history: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
      },
    };
    (
      adapter as unknown as { workspaces: { makeClient: unknown } }
    ).workspaces.makeClient = () => client;
    (adapter as unknown as { store: { client: unknown } }).store.client =
      client;
    const channel = createChannel({
      identifyUser: "platform",
      adapters: [adapter],
      agent: () => new NoopAgent(),
    });
    channel.onMention(async ({ thread }) => {
      await thread.post(
        Actions({
          children: [
            Button({
              value: { label: "go" },
              onClick: () => {
                clicks.push("go");
              },
              children: "go",
            }),
          ],
        }),
      );
    });
    await channel.ɵruntime.start();
    try {
      await adapter.handler!(signedRequest(channelMention("T2", "EvC2")));
      await settle();
      expect(postMessage).toHaveBeenCalledTimes(1);
      const blocks = JSON.stringify(postMessage.mock.calls[0]![0].blocks);
      const actionId = /"action_id":"(ck:[^"]+)"/.exec(blocks)![1]!;
      // The posted id carries the posting workspace (T2).
      expect(actionId).toMatch(/\|T2\|\|$/);
      const mintedId = actionId.split("|")[0]!;
      const click = (teamId: string, seq: number, id?: string) => ({
        type: "block_actions",
        api_app_id: "A1",
        team: { id: teamId },
        trigger_id: `trigger-${seq}`,
        user: { id: "U1", name: "u1", team_id: teamId },
        channel: { id: "C1" },
        container: {
          type: "message",
          channel_id: "C1",
          message_ts: "6.0001",
          thread_ts: "5.000001",
        },
        message: { ts: "6.0001", thread_ts: "5.000001" },
        actions: [
          {
            type: "button",
            action_id: id ?? actionId,
            value: JSON.stringify({ label: "go" }),
            action_ts: `${seq}.0001`,
          },
        ],
      });

      // The same channel id in T1 is another conversation: the card is not
      // there. (A T1 surface carries no T2 stamp; Slack only shows T2's
      // message in T1 when the channel is shared, and then T2 is right.)
      await adapter.handler!(signedForm(click("T1", 1, mintedId)));
      await settle();
      expect(clicks).toEqual([]);

      await adapter.handler!(signedForm(click("T2", 2)));
      await settle();
      expect(clicks).toEqual(["go"]);
    } finally {
      warn.mockRestore();
      await channel.ɵruntime.stop();
    }
  });

  it("a reaction by the workspace's own bot is ignored per workspace", async () => {
    // Note: Bolt's default `ignoreSelf` also drops self-reactions before the
    // adapter's listener runs; the next test exercises the adapter's own guard.
    const { adapter, sink } = await startWithSink();
    const reaction = (teamId: string, eventId: string, user: string) =>
      event(teamId, eventId, {
        type: "reaction_added",
        user,
        reaction: "eyes",
        item: { type: "message", channel: "C1", ts: "5.000001" },
        event_ts: `${eventId}.1`,
      });
    await adapter.handler!(signedRequest(reaction("T1", "EvR1", "UB1")));
    await adapter.handler!(signedRequest(reaction("T2", "EvR2", "UB2")));
    await settle();
    expect(sink.onReaction).not.toHaveBeenCalled();

    // T1's bot id is an ordinary user in T2.
    await adapter.handler!(signedRequest(reaction("T2", "EvR3", "UB1")));
    await settle();
    expect(sink.onReaction).toHaveBeenCalledTimes(1);
    const [evt] = sink.onReaction.mock.calls[0] as unknown as [
      {
        conversationKey: string;
        messageRef: Record<string, unknown>;
        replyTarget: Record<string, unknown>;
        identityContext: { tenant: { id: string } };
      },
    ];
    expect(evt.conversationKey).toBe("T2:C1::5.000001");
    expect(evt.messageRef).toMatchObject({ channel: "C1", teamId: "T2" });
    expect(evt.replyTarget).toMatchObject({ channel: "C1", teamId: "T2" });
    expect(evt.identityContext.tenant.id).toBe("T2");
  });

  it("the adapter's own loop guard drops a reaction by that workspace's bot (bypassing Bolt middleware)", async () => {
    const handlers: Record<string, (args: any) => Promise<void>> = {};
    const { sink } = await startWithSink({}, (adapter) => {
      // Reach into Bolt's registration to call the listener without its middleware.
      const app = (adapter as any).app;
      const orig = app.event.bind(app);
      vi.spyOn(app, "event").mockImplementation((...a: unknown[]) => {
        handlers[a[0] as string] = a[a.length - 1] as (
          args: unknown,
        ) => Promise<void>;
        return orig(...a);
      });
    });
    for (const type of ["reaction_added", "reaction_removed"]) {
      sink.onReaction.mockClear();
      const args = (teamId: string, botUserId: string) => ({
        event: {
          type,
          user: "UB2",
          reaction: "eyes",
          item: { type: "message", channel: "C1", ts: "5.000001" },
        },
        body: { team_id: teamId, api_app_id: "A1" },
        context: { teamId, botUserId },
      });
      await handlers[type]!(args("T2", "UB2"));
      expect(sink.onReaction).not.toHaveBeenCalled();
      // UB2 is only a bot in T2; in T1 (bot UB1) it is an ordinary user.
      await handlers[type]!(args("T1", "UB1"));
      expect(sink.onReaction).toHaveBeenCalledTimes(1);
    }
  });

  it("a modal submitted in T2 builds a thread in T2", async () => {
    const { adapter, sink } = await startWithSink();
    const viewsOpen = vi.fn().mockResolvedValue({ ok: true });
    (
      adapter as unknown as { workspaces: { makeClient: unknown } }
    ).workspaces.makeClient = () => ({ views: { open: viewsOpen } });
    const opened = await adapter.openModal(
      { channel: "C1", threadTs: "5.000001", teamId: "T2" },
      "trigger-1",
      [
        Modal({
          callbackId: "cb",
          title: "Title",
          children: [TextInput({ id: "note", label: "Note" })],
        }),
      ] as never,
    );
    expect(opened).toEqual({ ok: true });
    const view = viewsOpen.mock.calls[0]![0].view as {
      private_metadata: string;
    };
    expect(JSON.parse(view.private_metadata).__cpk).toMatchObject({
      teamId: "T2",
    });

    const res = await adapter.handler!(
      signedForm({
        type: "view_submission",
        api_app_id: "A1",
        team: { id: "T2" },
        user: { id: "U1", name: "u1", team_id: "T2" },
        view: {
          id: "V1",
          team_id: "T2",
          type: "modal",
          callback_id: "cb",
          private_metadata: view.private_metadata,
          state: { values: {} },
        },
      }),
    );
    expect(res.status).toBe(200);
    await settle();
    expect(sink.onModalSubmit).toHaveBeenCalledTimes(1);
    const [submit] = sink.onModalSubmit.mock.calls[0] as unknown as [
      {
        conversationKey: string;
        replyTarget: Record<string, unknown>;
        identityContext: { tenant: { id: string } };
      },
    ];
    expect(submit.conversationKey).toBe("T2:C1::5.000001");
    expect(submit.replyTarget).toMatchObject({
      channel: "C1",
      threadTs: "5.000001",
      teamId: "T2",
    });
    expect(submit.identityContext.tenant.id).toBe("T2");
  });
});

describe("org-wide Enterprise Grid installs through interactions and modals", () => {
  const ORG: SlackInstallation = {
    botToken: "xoxb-org",
    botUserId: "UBORG",
    botId: "BBORG",
  };
  const orgOnly: SlackAuthorize = async (source) =>
    source.enterpriseId === "E1" && source.isEnterpriseInstall ? ORG : null;

  async function startOrg() {
    const adapter = slack({
      ingress: "handler",
      signingSecret: SECRET,
      authorize: orgOnly,
      assistant: false,
      logLevel: LogLevel.ERROR,
    });
    const postMessage = vi.fn().mockResolvedValue({ ok: true, ts: "9.0001" });
    const viewsOpen = vi.fn().mockResolvedValue({ ok: true });
    const tokens: string[] = [];
    (
      adapter as unknown as { workspaces: { makeClient: unknown } }
    ).workspaces.makeClient = (token: string) => {
      tokens.push(token);
      return {
        chat: { postMessage },
        views: { open: viewsOpen },
        users: { info: vi.fn().mockResolvedValue({ user: { id: "U1" } }) },
      };
    };
    const sink = makeSink();
    await adapter.start(sink);
    return { adapter, sink, postMessage, viewsOpen, tokens };
  }

  it("a block_actions click carries the flag and its follow-up post uses the org token", async () => {
    const { adapter, sink, postMessage, tokens } = await startOrg();
    await adapter.handler!(
      signedForm({
        type: "block_actions",
        api_app_id: "A1",
        team: { id: "T1" },
        enterprise: { id: "E1" },
        is_enterprise_install: true,
        trigger_id: "trigger-1",
        user: { id: "U1", name: "u1", team_id: "T1" },
        channel: { id: "C1" },
        container: {
          type: "message",
          channel_id: "C1",
          message_ts: "6.0001",
          thread_ts: "5.000001",
        },
        message: { ts: "6.0001", thread_ts: "5.000001" },
        actions: [
          {
            type: "button",
            action_id: "ck:org",
            value: "v",
            action_ts: "1.0001",
          },
        ],
      }),
    );
    await settle();
    expect(sink.onInteraction).toHaveBeenCalledTimes(1);
    const [evt] = sink.onInteraction.mock.calls[0] as unknown as [
      {
        replyTarget: Record<string, unknown>;
        messageRef: Record<string, unknown>;
      },
    ];
    expect(evt.replyTarget).toMatchObject({
      teamId: "T1",
      enterpriseId: "E1",
      isEnterpriseInstall: true,
    });
    expect(evt.messageRef).toMatchObject({ isEnterpriseInstall: true });

    await adapter.post(
      evt.replyTarget as never,
      [Actions({ children: [Button({ value: 1, children: "x" })] })] as never,
    );
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(tokens).toEqual(["xoxb-org"]);
  });

  it("a reaction on an org-wide install carries the flag", async () => {
    const { adapter, sink } = await startOrg();
    await adapter.handler!(
      signedRequest(
        JSON.stringify({
          type: "event_callback",
          team_id: "T1",
          enterprise_id: "E1",
          is_enterprise_install: true,
          api_app_id: "A1",
          event_id: "EvOrgR",
          event_time: 1,
          authorizations: [
            {
              enterprise_id: "E1",
              team_id: null,
              is_bot: true,
              user_id: "UBORG",
              is_enterprise_install: true,
            },
          ],
          event: {
            type: "reaction_added",
            user: "U1",
            reaction: "eyes",
            item: { type: "message", channel: "C1", ts: "5.000001" },
            event_ts: "7.1",
          },
        }),
      ),
    );
    await settle();
    expect(sink.onReaction).toHaveBeenCalledTimes(1);
    const [evt] = sink.onReaction.mock.calls[0] as unknown as [
      { replyTarget: Record<string, unknown> },
    ];
    expect(evt.replyTarget).toMatchObject({
      enterpriseId: "E1",
      isEnterpriseInstall: true,
    });
  });

  it("a modal opened on an org-wide target round-trips the flag through __cpk", async () => {
    const { adapter, sink, viewsOpen } = await startOrg();
    const opened = await adapter.openModal(
      {
        channel: "C1",
        threadTs: "5.000001",
        teamId: "T1",
        enterpriseId: "E1",
        isEnterpriseInstall: true,
      } as never,
      "trigger-1",
      [
        Modal({
          callbackId: "cb",
          title: "Title",
          children: [TextInput({ id: "note", label: "Note" })],
        }),
      ] as never,
    );
    expect(opened).toEqual({ ok: true });
    const view = viewsOpen.mock.calls[0]![0].view as {
      private_metadata: string;
    };
    expect(JSON.parse(view.private_metadata).__cpk).toMatchObject({
      isEnterpriseInstall: true,
    });

    // The submit's replyTarget is decoded from the envelope alone.
    const res = await adapter.handler!(
      signedForm({
        type: "view_submission",
        api_app_id: "A1",
        team: { id: "T1" },
        enterprise: { id: "E1" },
        is_enterprise_install: true,
        user: { id: "U1", name: "u1", team_id: "T1" },
        view: {
          id: "V1",
          team_id: "T1",
          type: "modal",
          callback_id: "cb",
          private_metadata: view.private_metadata,
          state: { values: {} },
        },
      }),
    );
    expect(res.status).toBe(200);
    await settle();
    expect(sink.onModalSubmit).toHaveBeenCalledTimes(1);
    const [submit] = sink.onModalSubmit.mock.calls[0] as unknown as [
      { replyTarget: Record<string, unknown> },
    ];
    expect(submit.replyTarget).toMatchObject({
      teamId: "T1",
      enterpriseId: "E1",
      isEnterpriseInstall: true,
    });
  });
});

const chunks = async function* () {
  yield "hi";
};

describe("native streaming health per workspace", () => {
  it("native streaming disabled in T1 stays enabled in T2", async () => {
    const { adapter } = await startWithSink();
    const startStream = vi.fn(async (args: { channel: string }) => {
      if (args.channel === "C1") throw new Error("native unavailable");
      return { ok: true, ts: "9.1", channel: args.channel };
    });
    const postMessage = vi.fn().mockResolvedValue({ ok: true, ts: "8.1" });
    const client = {
      chat: {
        startStream,
        appendStream: vi.fn().mockResolvedValue({ ok: true }),
        stopStream: vi.fn().mockResolvedValue({ ok: true }),
        postMessage,
        update: vi.fn().mockResolvedValue({ ok: true }),
      },
    };
    (
      adapter as unknown as { workspaces: { makeClient: unknown } }
    ).workspaces.makeClient = () => client;
    const t1 = {
      channel: "C1",
      threadTs: "1.1",
      teamId: "T1",
      recipientUserId: "U1",
    };
    const t2 = {
      channel: "C2",
      threadTs: "2.1",
      teamId: "T2",
      recipientUserId: "U1",
    };

    await adapter.stream(t1 as never, chunks());
    expect(startStream).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalled();

    // T1 is now degraded: a later T1 stream goes straight to the legacy path.
    postMessage.mockClear();
    await adapter.stream(t1 as never, chunks());
    expect(startStream).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalled();

    // T2 is unaffected and streams natively with its own recipient team.
    await adapter.stream(t2 as never, chunks());
    expect(startStream).toHaveBeenCalledTimes(2);
    expect(startStream.mock.calls[1]![0]).toMatchObject({
      channel: "C2",
      recipient_team_id: "T2",
    });
  });
});
