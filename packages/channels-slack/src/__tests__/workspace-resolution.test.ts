import { createHmac } from "node:crypto";
import { describe, it, expect, vi, afterEach } from "vitest";
import { LogLevel } from "@slack/bolt";
import { AbstractAgent } from "@ag-ui/client";
import { EMPTY } from "rxjs";
import { MemoryStore, createChannel } from "@copilotkit/channels-core";
import type {
  Channel,
  IngressSink,
  StateStore,
} from "@copilotkit/channels-core";
import { Actions, Button } from "@copilotkit/channels-ui";
import { slack } from "../adapter.js";
import { attachSlackListener } from "../slack-listener.js";
import type { SlackConversationStore } from "../conversation-store.js";
import type { IncomingTurn, SlackFeedback } from "../types.js";
import {
  InstallationDirectory,
  Workspaces,
  parseActionId,
  postingInstallation,
  resolveWorkspace,
  stampActionId,
} from "../workspaces.js";
import { decodeInteraction } from "../interaction.js";
import { FEEDBACK_ACTION_ID } from "../render/block-kit.js";

/**
 * Every ingress path resolves an event's workspace by one rule: Bolt's
 * resolved installation (`context`) first, payload fields as fallbacks. In a
 * Slack Connect / cross-team Grid channel the payload names the acting user's
 * team ("TB") while the app is installed in "TA"; a turn and a click from the
 * same channel must land on the same conversation key.
 */

class NoopAgent extends AbstractAgent {
  run() {
    return EMPTY;
  }
}

type Handler = (args: Record<string, unknown>) => Promise<unknown>;

/** Bolt's context for the TA installation (as Bolt builds it). */
const CONTEXT_TA = {
  teamId: "TA",
  botUserId: "UBA",
  botId: "BBA",
  isEnterpriseInstall: false,
};

const SECRET = "test-signing-secret";

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
}

function fakeApp() {
  const events: Record<string, Handler> = {};
  const views: Handler[] = [];
  let action: Handler | undefined;
  const app = {
    init: vi.fn().mockResolvedValue(undefined),
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    event: (name: string, h: Handler) => {
      events[name] = h;
    },
    message: vi.fn(),
    action: (_m: unknown, h: Handler) => {
      action = h;
    },
    command: vi.fn(),
    view: (_m: unknown, h: Handler) => {
      views.push(h);
    },
    assistant: vi.fn(),
    use: vi.fn(),
  };
  return {
    app,
    events,
    views,
    action: (args: Record<string, unknown>) => action!(args),
  };
}

function multiAdapter() {
  const adapter = slack({
    ingress: "handler",
    signingSecret: "s",
    authorize: async ({ teamId }) =>
      teamId === "TA" ? { botToken: "xoxb-ta", botUserId: "UBA" } : null,
    assistant: false,
    logLevel: LogLevel.ERROR,
  });
  const fake = fakeApp();
  (adapter as unknown as { app: unknown }).app = fake.app;
  const posts: Array<{ channel: string; blocks: unknown }> = [];
  const client = {
    auth: { test: vi.fn().mockResolvedValue({ user_id: "UBA" }) },
    chat: {
      postMessage: vi.fn(async (args: { channel: string; blocks: unknown }) => {
        posts.push(args);
        return { ok: true, ts: `${100 + posts.length}.0001` };
      }),
      update: vi.fn().mockResolvedValue({ ok: true }),
    },
    users: { info: vi.fn().mockResolvedValue({ user: { id: "U1" } }) },
    conversations: {
      replies: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
      history: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
    },
  };
  (adapter as unknown as { client: unknown }).client = client;
  (adapter as unknown as { store: { client: unknown } }).store.client = client;
  (
    adapter as unknown as { workspaces: { makeClient: unknown } }
  ).workspaces.makeClient = () => client;
  return { adapter, fake, posts };
}

function makeSink() {
  return {
    onTurn: vi.fn(async () => {}),
    onInteraction: vi.fn(async () => {}),
    onWelcome: vi.fn(),
    onCommand: vi.fn(),
    onThreadStarted: vi.fn(async () => {}),
    onReaction: vi.fn(async () => {}),
    onModalSubmit: vi.fn(async () => {}),
    onModalClose: vi.fn(async () => {}),
  } satisfies IngressSink;
}

const channels: Channel[] = [];

/** Signs `raw` the way Slack does, for the adapter's real Bolt handler. */
function signed(raw: string, contentType: string): Request {
  const ts = Math.floor(Date.now() / 1000);
  const hash = createHmac("sha256", SECRET)
    .update(`v0:${ts}:${raw}`)
    .digest("hex");
  return new Request("https://example.test/slack/events", {
    method: "POST",
    body: raw,
    headers: {
      "content-type": contentType,
      "x-slack-signature": `v0=${hash}`,
      "x-slack-request-timestamp": String(ts),
    },
  });
}

const signedEvent = (payload: unknown): Request =>
  signed(JSON.stringify(payload), "application/json");

const signedInteraction = (payload: unknown): Request =>
  signed(
    `payload=${encodeURIComponent(JSON.stringify(payload))}`,
    "application/x-www-form-urlencoded",
  );

/**
 * A Slack Connect `app_mention`: the app is installed in TA, the mentioning
 * user (and the payload's `team_id`) belong to TB.
 */
function connectMention(eventId: string) {
  return {
    type: "event_callback",
    team_id: "TB",
    api_app_id: "A1",
    event_id: eventId,
    event_time: 1,
    authorizations: [{ is_bot: true, user_id: "UBA", team_id: "TA" }],
    event: {
      type: "app_mention",
      channel: "C1",
      user: "U2",
      user_team: "TB",
      text: "<@UBA> go",
      ts: "5.000001",
    },
  };
}

/**
 * A `block_actions` click by TB's user on a message the TA bot posted, shaped
 * as Slack sends it in a Slack Connect channel: `team` and `user.team_id` name
 * the clicker's workspace; the clicked message's own `team` names the
 * workspace that posted it.
 */
function connectClick(
  messageTs: string,
  action: { action_id: string; value?: string },
) {
  return {
    type: "block_actions",
    api_app_id: "A1",
    team: { id: "TB", domain: "tb" },
    user: { id: "U2", username: "u2", name: "u2", team_id: "TB" },
    trigger_id: "trig-1",
    channel: { id: "C1", name: "shared" },
    container: {
      type: "message",
      channel_id: "C1",
      message_ts: messageTs,
      thread_ts: "5.000001",
      is_ephemeral: false,
    },
    message: {
      type: "message",
      subtype: "bot_message",
      ts: messageTs,
      thread_ts: "5.000001",
      bot_id: "BBA",
      user: "UBA",
      team: "TA",
      bot_profile: { id: "BBA", app_id: "A1", team_id: "TA" },
    },
    actions: [{ type: "button", ...action, action_ts: "9.0001" }],
  };
}

/**
 * A multi-workspace adapter on REAL Bolt (handler ingress), installed in TA
 * only, or in TA and TB (a distinct installation with its own bot) when
 * `tbInstalled`.
 */
function connectAdapter(opts: { tbInstalled?: boolean } = {}) {
  const authorized: Array<string | undefined> = [];
  const adapter = slack({
    ingress: "handler",
    signingSecret: SECRET,
    authorize: async ({ teamId }) => {
      authorized.push(teamId);
      if (teamId === "TA") {
        return { botToken: "xoxb-ta", botUserId: "UBA", botId: "BBA" };
      }
      if (teamId === "TB" && opts.tbInstalled) {
        return { botToken: "xoxb-tb", botUserId: "UBB", botId: "BBB" };
      }
      return null;
    },
    assistant: false,
    logLevel: LogLevel.ERROR,
  });
  const posts: Array<{ channel: string; blocks: unknown }> = [];
  const ephemerals: Array<{ channel: string; user: string; blocks: unknown }> =
    [];
  const client = {
    chat: {
      postMessage: vi.fn(async (args: { channel: string; blocks: unknown }) => {
        posts.push(args);
        return { ok: true, ts: `${100 + posts.length}.0001` };
      }),
      postEphemeral: vi.fn(
        async (args: { channel: string; user: string; blocks: unknown }) => {
          ephemerals.push(args);
          return { ok: true, message_ts: `${200 + ephemerals.length}.0001` };
        },
      ),
      update: vi.fn().mockResolvedValue({ ok: true }),
    },
    users: { info: vi.fn().mockResolvedValue({ user: { id: "U2" } }) },
    conversations: {
      replies: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
      history: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
    },
  };
  (
    adapter as unknown as { workspaces: { makeClient: unknown } }
  ).workspaces.makeClient = () => client;
  (adapter as unknown as { store: { client: unknown } }).store.client = client;
  return { adapter, posts, ephemerals, authorized };
}

describe("workspace resolution: Slack Connect channel through real Bolt (installed in TA, clicker in TB)", () => {
  afterEach(async () => {
    while (channels.length > 0) await channels.pop()!.ɵruntime.stop();
  });

  it("a TB user's click on the TA bot's picker resolves the waiting awaitChoice", async () => {
    const { adapter, posts, authorized } = connectAdapter();
    const state: { chosen?: unknown } = {};
    const channel = createChannel({
      identifyUser: "platform",
      adapters: [adapter],
      agent: () => new NoopAgent(),
    });
    channel.onMention(async ({ thread }) => {
      state.chosen = await thread.awaitChoice(
        Actions({ children: [Button({ value: "yes", children: "Yes" })] }),
      );
    });
    await channel.ɵruntime.start();
    channels.push(channel);

    const mention = await adapter.handler!(signedEvent(connectMention("EvC1")));
    expect(mention.status).toBe(200);
    await settle();
    const picker = posts.at(-1)!;
    const button = (
      picker.blocks as Array<{
        elements?: Array<{ action_id: string; value?: string }>;
      }>
    ).find((b) => b.elements)!.elements![0]!;

    const click = await adapter.handler!(
      signedInteraction(
        connectClick("101.0001", {
          action_id: button.action_id,
          ...(button.value !== undefined ? { value: button.value } : {}),
        }),
      ),
    );
    expect(click.status).toBe(200);
    await settle();
    expect(state.chosen).toBe("yes");
    // Every authorization (Bolt's per delivery, ours for egress) was for the
    // installation; the clicker's workspace (TB) was never asked.
    expect(authorized.length).toBeGreaterThan(0);
    expect([...new Set(authorized)]).toEqual(["TA"]);
  });

  it("the click lands on the mention's conversation key, workspace TA", async () => {
    const { adapter } = connectAdapter();
    const sink = makeSink();
    await adapter.start(sink);
    try {
      await adapter.handler!(signedEvent(connectMention("EvC2")));
      await settle();
      await adapter.handler!(
        signedInteraction(
          connectClick("6.0001", { action_id: "x", value: "v" }),
        ),
      );
      await settle();
      const [turn] = sink.onTurn.mock.calls[0] as unknown as [
        { conversationKey: string },
      ];
      const [evt] = sink.onInteraction.mock.calls[0] as unknown as [
        {
          conversationKey: string;
          replyTarget: Record<string, unknown>;
          actor?: { id: string };
          identityContext: { tenant: { id: string } };
        },
      ];
      expect(turn.conversationKey).toBe("TA:C1::5.000001");
      expect(evt.conversationKey).toBe(turn.conversationKey);
      expect(evt.replyTarget).toMatchObject({ teamId: "TA" });
      expect(evt.identityContext.tenant.id).toBe("TA");
      // The clicker stays the actor.
      expect(evt.actor?.id).toBe("U2");
    } finally {
      await adapter.stop();
    }
  });

  it("a reaction by a TB user is keyed by the installation team", async () => {
    const { adapter } = connectAdapter();
    const sink = makeSink();
    await adapter.start(sink);
    try {
      await adapter.handler!(
        signedEvent({
          type: "event_callback",
          team_id: "TB",
          api_app_id: "A1",
          event_id: "EvR1",
          event_time: 1,
          authorizations: [{ is_bot: true, user_id: "UBA", team_id: "TA" }],
          event: {
            type: "reaction_added",
            user: "U2",
            reaction: "eyes",
            item: { type: "message", channel: "C1", ts: "5.000001" },
            event_ts: "7.0001",
          },
        }),
      );
      await settle();
      const [evt] = sink.onReaction.mock.calls[0] as unknown as [
        { conversationKey: string },
      ];
      expect(evt.conversationKey).toBe("TA:C1::5.000001");
    } finally {
      await adapter.stop();
    }
  });

  it("a modal submitted by a TB user resolves to the installation team; the envelope still wins", async () => {
    const { adapter } = connectAdapter();
    const sink = makeSink();
    await adapter.start(sink);
    try {
      const submit = (privateMetadata: string) =>
        adapter.handler!(
          signedInteraction({
            type: "view_submission",
            api_app_id: "A1",
            team: { id: "TB" },
            user: { id: "U2", name: "u2", team_id: "TB" },
            view: {
              id: "V1",
              type: "modal",
              callback_id: "cb",
              team_id: "TB",
              app_installed_team_id: "TA",
              private_metadata: privateMetadata,
              state: { values: {} },
            },
          }),
        );
      await submit("");
      await submit(JSON.stringify({ __cpk: { channel: "C1", teamId: "TA" } }));
      await settle();
      const calls = sink.onModalSubmit.mock.calls as unknown as Array<
        [{ identityContext: { tenant: { id: string } } }]
      >;
      expect(calls.map((c) => c[0].identityContext.tenant.id)).toEqual([
        "TA",
        "TA",
      ]);
    } finally {
      await adapter.stop();
    }
  });
});

describe("workspace resolution: listener prefers Bolt's context", () => {
  function setup() {
    let message: Handler | undefined;
    const app = {
      event: () => {},
      command: () => {},
      message(h: Handler) {
        message = h;
      },
    };
    const turns: IncomingTurn[] = [];
    attachSlackListener({
      app: app as unknown as Parameters<typeof attachSlackListener>[0]["app"],
      store: {
        has: vi.fn(async () => false),
      } as unknown as SlackConversationStore,
      botUserId: "UCONFIGURED",
      multiWorkspace: true,
      onTurn: async (turn) => {
        turns.push(turn);
      },
      onCommand: async () => {},
    });
    return {
      turns,
      message: (args: Record<string, unknown>) => message!(args),
    };
  }

  it("the org-wide flag comes from Bolt's context over the payload", async () => {
    const f = setup();
    await f.message({
      message: {
        channel: "D1",
        channel_type: "im",
        ts: "1.1",
        user: "U2",
        text: "hi",
      },
      body: {
        team_id: "TB",
        api_app_id: "A1",
        is_enterprise_install: true,
        authorizations: [{ is_bot: true, user_id: "UBA" }],
      },
      context: CONTEXT_TA,
      client: {},
    });
    expect(f.turns[0]!.workspace).toMatchObject({ teamId: "TA" });
    expect(f.turns[0]!.workspace?.isEnterpriseInstall).toBeUndefined();
  });
});

describe("resolveWorkspace", () => {
  it("prefers Bolt's context for team, enterprise and the org-wide flag", () => {
    expect(
      resolveWorkspace(
        {
          team: { id: "TB", enterprise_id: "EB" },
          user: { team_id: "TB" },
          is_enterprise_install: true,
          api_app_id: "A1",
        },
        { ...CONTEXT_TA, enterpriseId: "EA" },
      ),
    ).toEqual({
      teamId: "TA",
      enterpriseId: "EA",
      appId: "A1",
      botUserId: "UBA",
      botId: "BBA",
    });
  });

  it("falls back to the payload when Bolt's context has no workspace", () => {
    expect(
      resolveWorkspace(
        {
          authorizations: [{ team_id: "TI", enterprise_id: null }],
          team_id: "TE",
          enterprise_id: "E1",
          is_enterprise_install: "true",
        },
        undefined,
      ),
    ).toEqual({ teamId: "TI", enterpriseId: "E1", isEnterpriseInstall: true });
    expect(
      resolveWorkspace(
        { team: null, user: { team_id: "TU" }, enterprise: { id: "E2" } },
        {},
      ),
    ).toEqual({ teamId: "TU", enterpriseId: "E2" });
    expect(resolveWorkspace(undefined, undefined)).toEqual({});
  });

  it("without Bolt's context a click resolves to the clicked surface's team, not the clicker's", () => {
    const click = {
      type: "block_actions",
      team: { id: "TB" },
      user: { id: "U2", team_id: "TB" },
    };
    expect(
      resolveWorkspace({ ...click, message: { team: "TA" } }, undefined),
    ).toEqual({ teamId: "TA" });
    expect(
      resolveWorkspace(
        { ...click, view: { app_installed_team_id: "TA", team_id: "TB" } },
        undefined,
      ),
    ).toEqual({ teamId: "TA" });
    // An unstamped click with no surface (an ephemeral message carries no
    // `message`) has nothing better than the clicker's team.
    expect(resolveWorkspace(click, undefined)).toEqual({ teamId: "TB" });
    // A minted action id carrying the posting workspace names the surface
    // when Slack reports none (an ephemeral message)…
    const stamped = (actionId: string) => ({
      ...click,
      actions: [{ action_id: actionId }],
    });
    expect(
      resolveWorkspace(stamped("ck:abc|TA|EA|1"), undefined),
    ).toMatchObject({ teamId: "TA" });
    // …but never overrides the team Slack itself reports for the surface.
    expect(
      resolveWorkspace(
        { ...stamped("ck:abc|TC||"), message: { team: "TA" } },
        undefined,
      ),
    ).toMatchObject({ teamId: "TA" });
    // Only a minted (`ck:`) id is read for a stamp.
    expect(resolveWorkspace(stamped("x|TA||"), undefined)).toEqual({
      teamId: "TB",
    });
  });
});

/**
 * A Slack Connect ephemeral click: Slack sends no `message` for an ephemeral
 * surface, and `team` / `user.team_id` name the clicker's workspace (TB).
 */
function connectEphemeralClick(
  messageTs: string,
  action: { action_id: string; value?: string },
) {
  return {
    type: "block_actions",
    api_app_id: "A1",
    team: { id: "TB", domain: "tb" },
    user: { id: "U2", username: "u2", name: "u2", team_id: "TB" },
    trigger_id: "trig-e",
    channel: { id: "C1", name: "shared" },
    container: {
      type: "message",
      channel_id: "C1",
      message_ts: messageTs,
      thread_ts: "5.000001",
      is_ephemeral: true,
    },
    response_url: "https://hooks.slack.test/actions/x",
    actions: [{ type: "button", ...action, action_ts: "9.0002" }],
  };
}

function firstButton(blocks: unknown): { action_id: string; value?: string } {
  return (
    blocks as Array<{
      elements?: Array<{ action_id: string; value?: string }>;
    }>
  ).find((b) => b.elements)!.elements![0]!;
}

describe("workspace resolution: Slack Connect ephemeral picker through real Bolt (posted in TA, clicked from TB)", () => {
  afterEach(async () => {
    while (channels.length > 0) await channels.pop()!.ɵruntime.stop();
  });

  for (const tbInstalled of [false, true]) {
    const label = tbInstalled ? "TB also installed" : "TB not installed";

    it(`a TB user's click on the TA bot's ephemeral picker resolves the waiting choice (${label})`, async () => {
      const { adapter, ephemerals, authorized } = connectAdapter({
        tbInstalled,
      });
      const state: { chosen?: unknown; clickedIn?: string } = {};
      let choose!: (v: unknown) => void;
      const choice = new Promise((r) => {
        choose = r;
      });
      const channel = createChannel({
        identifyUser: "platform",
        adapters: [adapter],
        agent: () => new NoopAgent(),
      });
      channel.onMention(async ({ thread }) => {
        await thread.postEphemeral(
          "U2",
          Actions({
            children: [
              Button({
                value: "yes",
                onClick: () => choose("yes"),
                children: "Yes",
              }),
            ],
          }),
          { fallbackToDM: false },
        );
        state.chosen = await choice;
      });
      await channel.ɵruntime.start();
      channels.push(channel);

      const mention = await adapter.handler!(
        signedEvent(connectMention(`EvE-${label}`)),
      );
      expect(mention.status).toBe(200);
      await settle();
      expect(ephemerals).toHaveLength(1);
      const button = firstButton(ephemerals[0]!.blocks);
      authorized.length = 0;

      const click = await adapter.handler!(
        signedInteraction(
          connectEphemeralClick("201.0001", {
            action_id: button.action_id,
            ...(button.value !== undefined ? { value: button.value } : {}),
          }),
        ),
      );
      expect(click.status).toBe(200);
      await settle();
      expect(state.chosen).toBe("yes");
      // The click was authorized for the posting installation, never TB's.
      expect(authorized.length).toBeGreaterThan(0);
      expect([...new Set(authorized)]).toEqual(["TA"]);
    });

    it(`the ephemeral click lands on the mention's conversation key, workspace TA (${label})`, async () => {
      const { adapter, ephemerals } = connectAdapter({ tbInstalled });
      const sink = makeSink();
      await adapter.start(sink);
      try {
        await adapter.handler!(signedEvent(connectMention(`EvK-${label}`)));
        await settle();
        const [turn] = sink.onTurn.mock.calls[0] as unknown as [
          { conversationKey: string; replyTarget: Record<string, unknown> },
        ];
        // Post the picker the way thread.postEphemeral does: through the
        // adapter, to the mention's reply target.
        await adapter.postEphemeral(
          turn.replyTarget as never,
          "U2",
          [
            Actions({
              children: [
                Button({ value: "v", onClick: { id: "ck:pick" } as never }),
              ],
            }),
          ] as never,
          { fallbackToDM: false },
        );
        const button = firstButton(ephemerals[0]!.blocks);
        await adapter.handler!(
          signedInteraction(
            connectEphemeralClick("201.0001", {
              action_id: button.action_id,
              value: button.value,
            }),
          ),
        );
        await settle();
        const [evt] = sink.onInteraction.mock.calls[0] as unknown as [
          {
            id: string;
            conversationKey: string;
            replyTarget: Record<string, unknown>;
            actor?: { id: string };
            identityContext: { tenant: { id: string } };
          },
        ];
        expect(turn.conversationKey).toBe("TA:C1::5.000001");
        expect(evt.conversationKey).toBe(turn.conversationKey);
        // The handler id arrives as minted, without the stamp.
        expect(evt.id).toBe("ck:pick");
        expect(evt.replyTarget).toMatchObject({ teamId: "TA" });
        expect(evt.identityContext.tenant.id).toBe("TA");
        // The clicker stays the actor.
        expect(evt.actor?.id).toBe("U2");
      } finally {
        await adapter.stop();
      }
    });
  }
});

describe("feedback clicks carry their workspace", () => {
  afterEach(async () => {
    while (channels.length > 0) await channels.pop()!.ɵruntime.stop();
  });

  async function startWithFeedback() {
    const { adapter, fake } = multiAdapter();
    const onFeedback = vi.fn(async (_f: SlackFeedback) => {});
    (adapter as unknown as { opts: { feedback: unknown } }).opts.feedback = {
      onFeedback,
    };
    const channel = createChannel({
      identifyUser: "platform",
      adapters: [adapter],
      agent: () => new NoopAgent(),
    });
    channel.onMention(async () => {});
    await channel.ɵruntime.start();
    channels.push(channel);
    return { fake, onFeedback };
  }

  const clickBody = {
    type: "block_actions",
    api_app_id: "A1",
    team: { id: "TB" },
    user: { id: "U2", name: "u2", team_id: "TB" },
    channel: { id: "C1" },
    message: { ts: "9.0001", thread_ts: "5.000001" },
    actions: [
      {
        type: "feedback_buttons",
        action_id: FEEDBACK_ACTION_ID,
        value: "negative",
      },
    ],
  };

  it("delivers the Bolt-resolved workspace to onFeedback", async () => {
    const { fake, onFeedback } = await startWithFeedback();
    await fake.action({
      ack: async () => {},
      body: clickBody,
      context: {
        teamId: "T2",
        enterpriseId: "E1",
        isEnterpriseInstall: true,
        botUserId: "UBA",
      },
    });
    await settle();
    expect(onFeedback).toHaveBeenCalledTimes(1);
    expect(onFeedback.mock.calls[0]![0]).toMatchObject({
      sentiment: "negative",
      channel: "C1",
      messageTs: "9.0001",
      teamId: "T2",
      enterpriseId: "E1",
      isEnterpriseInstall: true,
    });
  });
});

describe("posting-workspace stamp on minted action ids", () => {
  const picker = [
    Actions({
      children: [Button({ value: "v", onClick: { id: "ck:pick" } as never })],
    }),
  ] as never;

  it("single-token mode posts the minted id unchanged", async () => {
    const adapter = slack({
      ingress: "handler",
      signingSecret: SECRET,
      botToken: "xoxb-single",
      assistant: false,
      logLevel: LogLevel.ERROR,
    });
    const ephemeral = vi
      .fn()
      .mockResolvedValue({ ok: true, message_ts: "1.1" });
    const postMessage = vi.fn().mockResolvedValue({ ok: true, ts: "1.2" });
    (adapter as unknown as { client: unknown }).client = {
      chat: { postEphemeral: ephemeral, postMessage },
    };
    await adapter.postEphemeral(
      { channel: "C1", threadTs: "5.000001" } as never,
      "U2",
      picker,
      { fallbackToDM: false },
    );
    await adapter.post({ channel: "C1" } as never, picker);
    expect(firstButton(ephemeral.mock.calls[0]![0].blocks).action_id).toBe(
      "ck:pick",
    );
    expect(firstButton(postMessage.mock.calls[0]![0].blocks).action_id).toBe(
      "ck:pick",
    );
  });

  it("multi mode stamps the posting workspace, enterprise and org-wide flag included", async () => {
    const { adapter, ephemerals } = connectAdapter();
    await adapter.postEphemeral(
      {
        channel: "C1",
        threadTs: "5.000001",
        teamId: "TA",
        enterpriseId: "EA",
        isEnterpriseInstall: true,
      } as never,
      "U2",
      picker,
      { fallbackToDM: false },
    );
    const id = firstButton(ephemerals[0]!.blocks).action_id;
    expect(id).toBe("ck:pick|TA|EA|1");
    expect(parseActionId(id)).toEqual({
      id: "ck:pick",
      workspace: {
        teamId: "TA",
        enterpriseId: "EA",
        isEnterpriseInstall: true,
      },
    });
  });

  it("leaves author ids, stamped ids and overflowing ids alone", () => {
    expect(stampActionId("approve", { teamId: "TA" })).toBe("approve");
    expect(stampActionId("ck:a|TA||", { teamId: "TB" })).toBe("ck:a|TA||");
    expect(stampActionId("ck:a", { teamId: "not a team" })).toBe("ck:a");
    const long = `ck:${"x".repeat(250)}`;
    expect(stampActionId(long, { teamId: "TA" })).toBe(long);
    // Malformed stamps are not read as a workspace.
    expect(parseActionId("ck:a|ta||")).toEqual({ id: "ck:a|ta||" });
    expect(parseActionId("ck:a|TA|")).toEqual({ id: "ck:a|TA|" });
    expect(parseActionId("ck:a|TA||yes")).toEqual({ id: "ck:a|TA||yes" });
  });

  it("decodes the minted id, and keys input state by it, without the stamp", () => {
    const evt = decodeInteraction(
      {
        type: "block_actions",
        channel: { id: "C1" },
        container: { message_ts: "7.1", thread_ts: "5.000001" },
        actions: [
          {
            type: "static_select",
            action_id: "ck:sel|TA||",
            selected_option: { value: "b" },
          },
        ],
        state: {
          values: {
            blk: {
              "ck:sel|TA||": {
                type: "static_select",
                selected_option: { value: "b" },
              },
              "ck:other|TA||": {
                type: "static_select",
                selected_option: { value: "c" },
              },
            },
          },
        },
      },
      { teamId: "TA" },
    );
    expect(evt?.id).toBe("ck:sel");
    expect(evt?.values).toEqual({ "ck:sel": "b", "ck:other": "c" });
  });
});

/** The mention, authorized by Slack for TA's installation. */
function crossOrgMention(eventId: string, taEnterprise: string | undefined) {
  return {
    type: "event_callback",
    team_id: "TB",
    enterprise_id: "EB",
    api_app_id: "A1",
    event_id: eventId,
    event_time: 1,
    authorizations: [
      {
        is_bot: true,
        user_id: "UBA",
        team_id: "TA",
        enterprise_id: taEnterprise ?? null,
        is_enterprise_install: false,
      },
    ],
    event: {
      type: "app_mention",
      channel: "C1",
      user: "U2",
      user_team: "TB",
      text: "<@UBA> go",
      ts: "5.000001",
    },
  };
}

/**
 * The click as Slack sends it: `team`, `enterprise` and the org-wide flag
 * are the clicker's org (EB); a message click carries the posting team.
 */
function crossOrgClick(
  surface: "message" | "ephemeral",
  action: { action_id: string; value?: string },
  clickerOrgWide: boolean,
) {
  return {
    type: "block_actions",
    api_app_id: "A1",
    team: { id: "TB", domain: "tb", enterprise_id: "EB" },
    enterprise: { id: "EB", name: "eb" },
    is_enterprise_install: clickerOrgWide,
    user: { id: "U2", username: "u2", name: "u2", team_id: "TB" },
    trigger_id: "trig-x",
    channel: { id: "C1", name: "shared" },
    container: {
      type: "message",
      channel_id: "C1",
      message_ts: "101.0001",
      thread_ts: "5.000001",
      is_ephemeral: surface === "ephemeral",
    },
    ...(surface === "message"
      ? {
          message: {
            type: "message",
            subtype: "bot_message",
            ts: "101.0001",
            thread_ts: "5.000001",
            bot_id: "BBA",
            user: "UBA",
            team: "TA",
          },
        }
      : { response_url: "https://hooks.slack.test/actions/x" }),
    actions: [{ type: "button", ...action, action_ts: "9.0003" }],
  };
}

/**
 * Cross-org Slack Connect: the app is installed in TA (in enterprise EA, or
 * outside any Grid), the clicker belongs to TB in another org, EB, which has
 * its own org-wide install of the app. A click on TA's message must be
 * authorized for TA's installation only: never with EB, whose pairing with
 * TA names no installation (or, as an org-wide install, the wrong bot).
 */
describe("workspace resolution: cross-org Slack Connect click through real Bolt (posted by TA, clicker from org EB)", () => {
  afterEach(async () => {
    while (channels.length > 0) await channels.pop()!.ɵruntime.stop();
  });

  type Source = {
    teamId?: string;
    enterpriseId?: string;
    isEnterpriseInstall: boolean;
  };

  /**
   * Installation lookup the way an installation store does it: by
   * enterprise for an org-wide install, by (enterprise, team) otherwise. A
   * Grid team asked for without its enterprise, or paired with a foreign
   * one, has no installation.
   */
  function crossOrgAdapter(taEnterprise: string | undefined) {
    const sources: Source[] = [];
    const adapter = slack({
      ingress: "handler",
      signingSecret: SECRET,
      authorize: async (src) => {
        sources.push({
          teamId: src.teamId,
          enterpriseId: src.enterpriseId,
          isEnterpriseInstall: src.isEnterpriseInstall,
        });
        if (src.isEnterpriseInstall) {
          return src.enterpriseId === "EB"
            ? { botToken: "xoxb-eb", botUserId: "UBE", botId: "BBE" }
            : null;
        }
        if (src.teamId === "TA" && src.enterpriseId === taEnterprise) {
          return { botToken: "xoxb-ta", botUserId: "UBA", botId: "BBA" };
        }
        return null;
      },
      assistant: false,
      logLevel: LogLevel.ERROR,
    });
    const posts: Array<{ channel: string; blocks: unknown }> = [];
    const ephemerals: Array<{ blocks: unknown }> = [];
    const client = {
      chat: {
        postMessage: vi.fn(
          async (args: { channel: string; blocks: unknown }) => {
            posts.push(args);
            return { ok: true, ts: `${100 + posts.length}.0001` };
          },
        ),
        postEphemeral: vi.fn(async (args: { blocks: unknown }) => {
          ephemerals.push(args);
          return { ok: true, message_ts: `${200 + ephemerals.length}.0001` };
        }),
        update: vi.fn().mockResolvedValue({ ok: true }),
      },
      users: { info: vi.fn().mockResolvedValue({ user: { id: "U2" } }) },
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
    return { adapter, posts, ephemerals, sources };
  }

  const surfaces = [
    { name: "stamped picker", surface: "message", stamped: true },
    { name: "stamped ephemeral picker", surface: "ephemeral", stamped: true },
    { name: "message without a stamp", surface: "message", stamped: false },
  ] as const;

  for (const taEnterprise of ["EA", undefined]) {
    for (const clickerOrgWide of [false, true]) {
      for (const { name, surface, stamped } of surfaces) {
        const label = `TA ${taEnterprise ? "in EA" : "outside Grid"}, EB ${
          clickerOrgWide ? "org-wide" : "per-workspace"
        }, ${name}`;

        it(`authorizes only TA's installation and resolves the choice (${label})`, async () => {
          const { adapter, posts, ephemerals, sources } =
            crossOrgAdapter(taEnterprise);
          const state: { chosen?: unknown } = {};
          let choose!: (v: unknown) => void;
          const choice = new Promise((r) => {
            choose = r;
          });
          const channel = createChannel({
            identifyUser: "platform",
            adapters: [adapter],
            agent: () => new NoopAgent(),
          });
          channel.onMention(async ({ thread }) => {
            if (surface === "ephemeral") {
              await thread.postEphemeral(
                "U2",
                Actions({
                  children: [
                    Button({
                      value: "yes",
                      onClick: () => choose("yes"),
                      children: "Yes",
                    }),
                  ],
                }),
                { fallbackToDM: false },
              );
              state.chosen = await choice;
            } else {
              state.chosen = await thread.awaitChoice(
                Actions({
                  children: [Button({ value: "yes", children: "Yes" })],
                }),
              );
            }
          });
          await channel.ɵruntime.start();
          channels.push(channel);

          const mention = await adapter.handler!(
            signedEvent(crossOrgMention(`EvX-${label}`, taEnterprise)),
          );
          expect(mention.status).toBe(200);
          await settle();
          const posted =
            surface === "ephemeral"
              ? ephemerals.at(-1)!.blocks
              : posts.at(-1)!.blocks;
          const button = firstButton(posted);
          const actionId = stamped
            ? button.action_id
            : parseActionId(button.action_id).id;
          expect(parseActionId(actionId).workspace !== undefined).toBe(stamped);
          sources.length = 0;

          const click = await adapter.handler!(
            signedInteraction(
              crossOrgClick(
                surface,
                {
                  action_id: actionId,
                  ...(button.value !== undefined
                    ? { value: button.value }
                    : {}),
                },
                clickerOrgWide,
              ),
            ),
          );
          expect(click.status).toBe(200);
          await settle();
          expect(state.chosen).toBe("yes");
          expect(sources.length).toBeGreaterThan(0);
          // Only TA's own pair, as the mention used it (from the stamp, or
          // without one from the installation the turn posted with); never
          // the clicker's org or its org-wide flag.
          const expected = {
            teamId: "TA",
            enterpriseId: taEnterprise,
            isEnterpriseInstall: false,
          };
          for (const src of sources) expect(src).toEqual(expected);
        });
      }
    }
  }

  it("the click's key, reply target and tenant match the mention's; EB appears nowhere", async () => {
    const { adapter, posts } = crossOrgAdapter("EA");
    const sink = makeSink();
    await adapter.start(sink);
    try {
      await adapter.handler!(signedEvent(crossOrgMention("EvXK", "EA")));
      await settle();
      const [turn] = sink.onTurn.mock.calls[0] as unknown as [
        { conversationKey: string; replyTarget: Record<string, unknown> },
      ];
      expect(turn.replyTarget).toMatchObject({
        teamId: "TA",
        enterpriseId: "EA",
      });
      await adapter.post(
        turn.replyTarget as never,
        [
          Actions({
            children: [
              Button({ value: "v", onClick: { id: "ck:pick" } as never }),
            ],
          }),
        ] as never,
      );
      const button = firstButton(posts.at(-1)!.blocks);
      for (const actionId of [button.action_id, "ck:pick"]) {
        await adapter.handler!(
          signedInteraction(
            crossOrgClick("message", { action_id: actionId, value: "v" }, true),
          ),
        );
      }
      await settle();
      const events = sink.onInteraction.mock.calls.map(
        (c) =>
          (
            c as unknown as [
              {
                conversationKey: string;
                replyTarget: Record<string, unknown>;
                identityContext: { tenant: { id: string } };
              },
            ]
          )[0],
      );
      expect(events).toHaveLength(2);
      const [withStamp, withoutStamp] = events;
      for (const evt of events) {
        expect(evt.conversationKey).toBe(turn.conversationKey);
        expect(evt.identityContext.tenant.id).toBe("TA");
        expect(JSON.stringify(evt.replyTarget)).not.toContain("EB");
        expect(evt.replyTarget.isEnterpriseInstall).toBeUndefined();
      }
      expect(withStamp!.replyTarget).toMatchObject({
        teamId: "TA",
        enterpriseId: "EA",
      });
      expect(withoutStamp!.replyTarget).toEqual(withStamp!.replyTarget);
    } finally {
      await adapter.stop();
    }
  });

  it("a modal submitted from org EB is authorized and looked up for TA's pair; the envelope's triple wins whole", async () => {
    const { adapter, sources } = crossOrgAdapter("EA");
    const sink = makeSink();
    await adapter.start(sink);
    try {
      // The modal is opened from a turn in TA, whose egress used {TA, EA}.
      await adapter.handler!(signedEvent(crossOrgMention("EvXM", "EA")));
      await settle();
      const [turn] = sink.onTurn.mock.calls[0] as unknown as [
        { replyTarget: Record<string, unknown> },
      ];
      await adapter.post(
        turn.replyTarget as never,
        [
          Actions({
            children: [
              Button({ value: "v", onClick: { id: "ck:open" } as never }),
            ],
          }),
        ] as never,
      );
      sources.length = 0;
      const submit = (
        envelope: Record<string, unknown> | undefined,
        appInstalledTeam: string | null = "TA",
      ) =>
        adapter.handler!(
          signedInteraction({
            type: "view_submission",
            api_app_id: "A1",
            team: { id: "TB", enterprise_id: "EB" },
            enterprise: { id: "EB" },
            is_enterprise_install: true,
            user: { id: "U2", name: "u2", team_id: "TB" },
            view: {
              id: "V1",
              type: "modal",
              callback_id: "cb",
              team_id: "TB",
              ...(appInstalledTeam
                ? { app_installed_team_id: appInstalledTeam }
                : {}),
              private_metadata: envelope
                ? JSON.stringify({ __cpk: envelope })
                : "",
              state: { values: {} },
            },
          }),
        );
      const expectOnlyTA = () => {
        expect(sources.length).toBeGreaterThan(0);
        for (const src of sources) {
          expect(src.teamId).toBe("TA");
          expect(src.enterpriseId).not.toBe("EB");
          expect(src.isEnterpriseInstall).toBe(false);
        }
      };
      // Bolt authorizes each submit for `view.app_installed_team_id`.
      await submit(undefined);
      await submit({ channel: "C1", teamId: "TA", enterpriseId: "EA" });
      await submit({ channel: "C1", teamId: "TA" });
      await settle();
      expectOnlyTA();
      // Without `app_installed_team_id` Bolt authorizes the submitter's own
      // (EB org-wide) installation; the envelope still names TA alone.
      await submit({ channel: "C1", teamId: "TA" }, null);
      await settle();
      sources.length = 0;
      const calls = sink.onModalSubmit.mock.calls as unknown as Array<
        [{ identityContext: { lookupProfile?: () => Promise<unknown> } }]
      >;
      expect(calls).toHaveLength(4);
      const userCache = (
        adapter as unknown as { userCache: Map<string, unknown> }
      ).userCache;
      for (const [evt] of calls) {
        // Each lookup asks for its own workspace's client, not a cached user.
        userCache.clear();
        await evt.identityContext.lookupProfile!();
      }
      expectOnlyTA();
    } finally {
      await adapter.stop();
    }
  });

  for (const taEnterprise of ["EA", undefined]) {
    it(`a second adapter sharing the state store authorizes an unstamped EB click for TA's pair only (TA ${
      taEnterprise ? "in EA" : "outside Grid"
    })`, async () => {
      const shared = new MemoryStore();
      const first = crossOrgAdapter(taEnterprise);
      const firstSink = makeSink();
      await first.adapter.start(firstSink, { stateStore: shared });
      await first.adapter.handler!(
        signedEvent(crossOrgMention("EvXS", taEnterprise)),
      );
      await settle();
      await first.adapter.stop();

      const second = crossOrgAdapter(taEnterprise);
      const sink = makeSink();
      await second.adapter.start(sink, { stateStore: shared });
      try {
        for (const clickerOrgWide of [false, true]) {
          await second.adapter.handler!(
            signedInteraction(
              crossOrgClick(
                "message",
                { action_id: "ck:pick", value: "v" },
                clickerOrgWide,
              ),
            ),
          );
        }
        await settle();
        expect(second.sources.length).toBeGreaterThan(0);
        for (const src of second.sources) {
          expect(src).toEqual({
            teamId: "TA",
            enterpriseId: taEnterprise,
            isEnterpriseInstall: false,
          });
        }
        expect(sink.onInteraction).toHaveBeenCalledTimes(2);
      } finally {
        await second.adapter.stop();
      }
    });
  }

  it("an org-wide install's click still resolves, from the posting team or another team in its org", async () => {
    const sources: Source[] = [];
    const adapter = slack({
      ingress: "handler",
      signingSecret: SECRET,
      authorize: async (src) => {
        sources.push({
          teamId: src.teamId,
          enterpriseId: src.enterpriseId,
          isEnterpriseInstall: src.isEnterpriseInstall,
        });
        return src.isEnterpriseInstall && src.enterpriseId === "EA"
          ? { botToken: "xoxb-ea", botUserId: "UBA", botId: "BBA" }
          : null;
      },
      assistant: false,
      logLevel: LogLevel.ERROR,
    });
    const posts: Array<{ blocks: unknown }> = [];
    const client = {
      chat: {
        postMessage: vi.fn(async (args: { blocks: unknown }) => {
          posts.push(args);
          return { ok: true, ts: `${100 + posts.length}.0001` };
        }),
        update: vi.fn().mockResolvedValue({ ok: true }),
      },
      users: { info: vi.fn().mockResolvedValue({ user: { id: "U2" } }) },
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
    const chosen: unknown[] = [];
    const channel = createChannel({
      identifyUser: "platform",
      adapters: [adapter],
      agent: () => new NoopAgent(),
    });
    channel.onMention(async ({ thread }) => {
      chosen.push(
        await thread.awaitChoice(
          Actions({ children: [Button({ value: "yes", children: "Yes" })] }),
        ),
      );
    });
    await channel.ɵruntime.start();
    channels.push(channel);

    const clicks = [
      { team: "TA", stamped: true },
      { team: "TA2", stamped: true },
      { team: "TA", stamped: false },
    ];
    for (const [i, c] of clicks.entries()) {
      const ts = `${6 + i}.000001`;
      await adapter.handler!(
        signedEvent({
          type: "event_callback",
          team_id: "TA",
          enterprise_id: "EA",
          api_app_id: "A1",
          event_id: `EvOrg${i}`,
          event_time: 1,
          authorizations: [
            {
              is_bot: true,
              user_id: "UBA",
              team_id: null,
              enterprise_id: "EA",
              is_enterprise_install: true,
            },
          ],
          event: {
            type: "app_mention",
            channel: "C1",
            user: "U1",
            text: "<@UBA> go",
            ts,
          },
        }),
      );
      await settle();
      const button = firstButton(posts.at(-1)!.blocks);
      expect(parseActionId(button.action_id).workspace).toEqual({
        teamId: "TA",
        enterpriseId: "EA",
        isEnterpriseInstall: true,
      });
      sources.length = 0;
      const res = await adapter.handler!(
        signedInteraction({
          type: "block_actions",
          api_app_id: "A1",
          team: { id: c.team, enterprise_id: "EA" },
          enterprise: { id: "EA" },
          is_enterprise_install: true,
          user: { id: "U1", name: "u1", team_id: c.team },
          channel: { id: "C1" },
          container: {
            type: "message",
            channel_id: "C1",
            message_ts: "101.0001",
            thread_ts: ts,
            is_ephemeral: false,
          },
          message: {
            type: "message",
            ts: `${100 + posts.length}.0001`,
            thread_ts: ts,
            bot_id: "BBA",
            user: "UBA",
            team: "TA",
          },
          actions: [
            {
              type: "button",
              action_id: c.stamped
                ? button.action_id
                : parseActionId(button.action_id).id,
              value: button.value,
              action_ts: "9.0004",
            },
          ],
        }),
      );
      expect(res.status).toBe(200);
      await settle();
      expect(chosen).toHaveLength(i + 1);
      expect(sources.length).toBeGreaterThan(0);
      for (const src of sources) {
        expect(src).toMatchObject({
          enterpriseId: "EA",
          isEnterpriseInstall: true,
        });
      }
    }
    expect(chosen).toEqual(["yes", "yes", "yes"]);
  });
});

/** An installation-store lookup as the Grid tests record it. */
type GridSource = {
  teamId?: string;
  enterpriseId?: string;
  isEnterpriseInstall: boolean;
};

/** A mention in T5, authorized by Slack for the E1 installation. */
function gridMention(orgWide: boolean) {
  return {
    type: "event_callback",
    team_id: "T5",
    enterprise_id: "E1",
    api_app_id: "A1",
    event_id: `EvGrid-${orgWide}`,
    event_time: 1,
    authorizations: [
      {
        is_bot: true,
        user_id: "UB",
        team_id: orgWide ? null : "T5",
        enterprise_id: "E1",
        is_enterprise_install: orgWide,
      },
    ],
    event: {
      type: "app_mention",
      channel: "C1",
      user: "U5",
      text: "<@UB> go",
      ts: "5.000001",
    },
  };
}

/** The T6 user's side of an interaction payload, as Slack sends it. */
function gridClicker(orgWide: boolean) {
  return {
    api_app_id: "A1",
    // An org-wide install's payloads carry `team: null`.
    team: orgWide ? null : { id: "T6", domain: "t6", enterprise_id: "E1" },
    enterprise: { id: "E1", name: "e1" },
    is_enterprise_install: orgWide,
    user: { id: "U6", username: "u6", name: "u6", team_id: "T6" },
  };
}

/**
 * The T5 user's own side of an interaction payload: the clicker and the
 * surface are the same team, so the clicker's enterprise and org-wide flag
 * describe the posting installation.
 */
function t5Clicker(orgWide: boolean) {
  return {
    api_app_id: "A1",
    team: orgWide ? null : { id: "T5", domain: "t5", enterprise_id: "E1" },
    enterprise: { id: "E1", name: "e1" },
    is_enterprise_install: orgWide,
    user: { id: "U5", username: "u5", name: "u5", team_id: "T5" },
  };
}

/** A signed Events API envelope for the E1 installation in T5. */
function gridEvent(
  orgWide: boolean,
  eventId: string,
  event: Record<string, unknown>,
) {
  return {
    type: "event_callback",
    team_id: "T5",
    enterprise_id: "E1",
    api_app_id: "A1",
    event_id: eventId,
    event_time: 1,
    authorizations: [
      {
        is_bot: true,
        user_id: "UB",
        team_id: orgWide ? null : "T5",
        enterprise_id: "E1",
        is_enterprise_install: orgWide,
      },
    ],
    event,
  };
}

function expectedSource(orgWide: boolean): GridSource {
  return { teamId: "T5", enterpriseId: "E1", isEnterpriseInstall: orgWide };
}

/**
 * An installation store holding T5's per-workspace Grid install, found by
 * team alone or by its exact (team, E1) pair: the shape of Bolt's
 * InstallationStore, and what a proactive send without the enterprise
 * reaches.
 */
const byTeamOrPair = (src: GridSource) =>
  !src.isEnterpriseInstall &&
  src.teamId === "T5" &&
  (src.enterpriseId === undefined || src.enterpriseId === "E1");

/**
 * Same org (Enterprise Grid): the app posted in T5, enterprise E1; the
 * clicker or submitter is in T6, another workspace of E1. Without a stamp
 * the payload's enterprise is the clicker's, which the payload cannot tell
 * apart from another org's (Slack Connect), so the surface team's enterprise
 * comes from the installation the turn itself used.
 */
describe("workspace resolution: same-org Grid click and modal through real Bolt (posted in T5, clicker in T6, both in E1)", () => {
  type Source = {
    teamId?: string;
    enterpriseId?: string;
    isEnterpriseInstall: boolean;
  };

  /**
   * An installation store: an org-wide install is found by enterprise only
   * (`isEnterpriseInstall`), a per-workspace Grid install by its exact
   * (enterprise, team) pair.
   */
  function gridAdapter(
    orgWide: boolean,
    installed: (src: Source) => boolean = (src) =>
      orgWide
        ? src.isEnterpriseInstall && src.enterpriseId === "E1"
        : !src.isEnterpriseInstall &&
          src.teamId === "T5" &&
          src.enterpriseId === "E1",
  ) {
    const sources: Source[] = [];
    const adapter = slack({
      ingress: "handler",
      signingSecret: SECRET,
      authorize: async (src) => {
        sources.push({
          teamId: src.teamId,
          enterpriseId: src.enterpriseId,
          isEnterpriseInstall: src.isEnterpriseInstall,
        });
        return installed(src)
          ? { botToken: "xoxb-e1", botUserId: "UB", botId: "BB" }
          : null;
      },
      assistant: false,
      logLevel: LogLevel.ERROR,
    });
    const posts: Array<{ blocks: unknown }> = [];
    const client = {
      chat: {
        postMessage: vi.fn(async (args: { blocks: unknown }) => {
          posts.push(args);
          return { ok: true, ts: `${100 + posts.length}.0001` };
        }),
        update: vi.fn().mockResolvedValue({ ok: true }),
      },
      users: { info: vi.fn().mockResolvedValue({ user: { id: "U6" } }) },
      conversations: {
        replies: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
        history: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
        open: vi.fn().mockResolvedValue({ ok: true, channel: { id: "D5" } }),
      },
    };
    (
      adapter as unknown as { workspaces: { makeClient: unknown } }
    ).workspaces.makeClient = () => client;
    (adapter as unknown as { store: { client: unknown } }).store.client =
      client;
    return { adapter, posts, sources };
  }

  async function startWithTurn(orgWide: boolean, stateStore?: StateStore) {
    const env = gridAdapter(orgWide);
    const sink = makeSink();
    await env.adapter.start(sink, { stateStore });
    await env.adapter.handler!(signedEvent(gridMention(orgWide)));
    await settle();
    const [turn] = sink.onTurn.mock.calls[0] as unknown as [
      { conversationKey: string; replyTarget: Record<string, unknown> },
    ];
    expect(turn.replyTarget).toMatchObject({
      teamId: "T5",
      enterpriseId: "E1",
    });
    if (orgWide) {
      // Slack names no team in an org-wide install's `authorizations`; the
      // turn's reply (or the modal it opens) is what used {T5, E1}. A
      // per-workspace install is learned from the mention itself.
      await env.adapter.post(
        turn.replyTarget as never,
        [Actions({ children: [Button({ value: "r" })] })] as never,
      );
    }
    return { ...env, sink, turn };
  }

  for (const orgWide of [false, true]) {
    const label = orgWide ? "org-wide install" : "per-workspace install";

    it(`an unstamped click from T6 is authorized and keyed like the turn (${label})`, async () => {
      const { adapter, posts, sources, sink, turn } =
        await startWithTurn(orgWide);
      try {
        await adapter.post(
          turn.replyTarget as never,
          [
            Actions({
              children: [
                Button({ value: "v", onClick: { id: "ck:pick" } as never }),
              ],
            }),
          ] as never,
        );
        sources.length = 0;
        const res = await adapter.handler!(
          signedInteraction({
            type: "block_actions",
            ...gridClicker(orgWide),
            trigger_id: "trig-g",
            channel: { id: "C1", name: "c1" },
            container: {
              type: "message",
              channel_id: "C1",
              message_ts: "101.0001",
              thread_ts: "5.000001",
              is_ephemeral: false,
            },
            message: {
              type: "message",
              subtype: "bot_message",
              ts: "101.0001",
              thread_ts: "5.000001",
              bot_id: "BB",
              user: "UB",
              team: "T5",
            },
            actions: [
              {
                type: "button",
                action_id: parseActionId(
                  firstButton(posts.at(-1)!.blocks).action_id,
                ).id,
                value: "v",
                action_ts: "9.0005",
              },
            ],
          }),
        );
        expect(res.status).toBe(200);
        await settle();
        expect(sources.length).toBeGreaterThan(0);
        for (const src of sources) expect(src).toEqual(expectedSource(orgWide));
        expect(sink.onInteraction).toHaveBeenCalledTimes(1);
        const [evt] = sink.onInteraction.mock.calls[0] as unknown as [
          { conversationKey: string; replyTarget: Record<string, unknown> },
        ];
        expect(evt.conversationKey).toBe(turn.conversationKey);
        const { recipientUserId: _clicker, ...clickTarget } = evt.replyTarget;
        const { recipientUserId: _mentioner, ...turnTarget } = turn.replyTarget;
        expect(clickTarget).toEqual(turnTarget);
        // The click's reply goes out through the turn's installation.
        sources.length = 0;
        await adapter.post(
          evt.replyTarget as never,
          [Actions({ children: [Button({ value: "w" })] })] as never,
        );
        for (const src of sources) expect(src).toEqual(expectedSource(orgWide));
        const cache = (
          adapter as unknown as { workspaces: { cache: Map<string, unknown> } }
        ).workspaces.cache;
        expect([...cache.keys()]).toEqual([`${orgWide ? 1 : 0}:E1:T5`]);
      } finally {
        await adapter.stop();
      }
    });

    it(`a modal submitted and closed from T6 for T5's install is delivered (${label})`, async () => {
      const { adapter, sources, sink } = await startWithTurn(orgWide);
      try {
        sources.length = 0;
        for (const type of ["view_submission", "view_closed"]) {
          const res = await adapter.handler!(
            signedInteraction({
              type,
              ...gridClicker(orgWide),
              view: {
                id: "V1",
                type: "modal",
                callback_id: "cb",
                team_id: "T6",
                app_installed_team_id: "T5",
                private_metadata: "",
                notify_on_close: true,
                state: { values: {} },
              },
            }),
          );
          expect(res.status).toBe(200);
        }
        await settle();
        expect(sink.onModalSubmit).toHaveBeenCalledTimes(1);
        expect(sink.onModalClose).toHaveBeenCalledTimes(1);
        // The submitter's profile is read through T5's installation too.
        const [submitted] = sink.onModalSubmit.mock.calls[0] as unknown as [
          { identityContext: { lookupProfile?: () => Promise<unknown> } },
        ];
        (
          adapter as unknown as { userCache: Map<string, unknown> }
        ).userCache.clear();
        await expect(
          submitted.identityContext.lookupProfile!(),
        ).resolves.toBeDefined();
        expect(sources.length).toBeGreaterThan(0);
        for (const src of sources) expect(src).toEqual(expectedSource(orgWide));
      } finally {
        await adapter.stop();
      }
    });

    it(`an App Home click from T6 keeps T5's enterprise and org-wide flag (${label})`, async () => {
      const { adapter, sources } = await startWithTurn(orgWide);
      try {
        sources.length = 0;
        const res = await adapter.handler!(
          signedInteraction({
            type: "block_actions",
            ...gridClicker(orgWide),
            trigger_id: "trig-h",
            container: { type: "view", view_id: "V2" },
            view: {
              id: "V2",
              type: "home",
              team_id: "T6",
              app_installed_team_id: "T5",
              private_metadata: "",
              state: { values: {} },
            },
            actions: [
              {
                type: "button",
                action_id: "ck:home",
                value: "h",
                action_ts: "9.0006",
              },
            ],
          }),
        );
        expect(res.status).toBe(200);
        await settle();
        expect(sources).toEqual([expectedSource(orgWide)]);
      } finally {
        await adapter.stop();
      }
    });
  }

  /** An unstamped click from T6 on T5's message `101.0001`. */
  function gridClick(orgWide: boolean, actionId = "ck:pick") {
    return {
      type: "block_actions",
      ...gridClicker(orgWide),
      trigger_id: "trig-g",
      channel: { id: "C1", name: "c1" },
      container: {
        type: "message",
        channel_id: "C1",
        message_ts: "101.0001",
        thread_ts: "5.000001",
        is_ephemeral: false,
      },
      message: {
        type: "message",
        subtype: "bot_message",
        ts: "101.0001",
        thread_ts: "5.000001",
        bot_id: "BB",
        user: "UB",
        team: "T5",
      },
      actions: [
        { type: "button", action_id: actionId, value: "v", action_ts: "9.1" },
      ],
    };
  }

  const gridSubmit = (orgWide: boolean) => ({
    type: "view_submission",
    ...gridClicker(orgWide),
    view: {
      id: "V1",
      type: "modal",
      callback_id: "cb",
      team_id: "T6",
      app_installed_team_id: "T5",
      private_metadata: "",
      state: { values: {} },
    },
  });

  for (const orgWide of [false, true]) {
    const label = orgWide ? "org-wide install" : "per-workspace install";

    it(`a second adapter sharing the state store resolves T6's click and modal like the first one's turn (${label})`, async () => {
      const shared = new MemoryStore();
      const first = await startWithTurn(orgWide, shared);
      await settle();
      await first.adapter.stop();

      // A fresh instance: another replica, or the same process restarted.
      const second = gridAdapter(orgWide);
      const sink = makeSink();
      await second.adapter.start(sink, { stateStore: shared });
      try {
        await second.adapter.handler!(signedInteraction(gridClick(orgWide)));
        await second.adapter.handler!(signedInteraction(gridSubmit(orgWide)));
        await settle();
        expect(second.sources.length).toBeGreaterThan(0);
        for (const src of second.sources) {
          expect(src).toEqual(expectedSource(orgWide));
        }
        expect(sink.onInteraction).toHaveBeenCalledTimes(1);
        const [evt] = sink.onInteraction.mock.calls[0] as unknown as [
          { conversationKey: string; replyTarget: Record<string, unknown> },
        ];
        expect(evt.conversationKey).toBe(first.turn.conversationKey);
        expect(evt.replyTarget).toMatchObject({
          teamId: "T5",
          enterpriseId: "E1",
        });
        expect(evt.replyTarget.isEnterpriseInstall).toBe(
          orgWide ? true : undefined,
        );
        expect(sink.onModalSubmit).toHaveBeenCalledTimes(1);
      } finally {
        await second.adapter.stop();
      }
    });

    it(`a store that throws degrades to the in-memory directory and never fails the click (${label})`, async () => {
      const broken = new MemoryStore();
      broken.kv.get = () => Promise.reject(new Error("kv down"));
      broken.kv.set = () => {
        throw new Error("kv down");
      };
      broken.kv.delete = () => Promise.reject(new Error("kv down"));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { adapter, sources, sink } = await startWithTurn(orgWide, broken);
      try {
        sources.length = 0;
        const res = await adapter.handler!(
          signedInteraction(gridClick(orgWide)),
        );
        expect(res.status).toBe(200);
        await settle();
        for (const src of sources) expect(src).toEqual(expectedSource(orgWide));
        expect(sink.onInteraction).toHaveBeenCalledTimes(1);
        const logged = warn.mock.calls.map((c) => c.join(" "));
        expect(logged.some((l) => l.includes("write failed for team T5"))).toBe(
          true,
        );
        for (const line of logged) expect(line).not.toContain("xoxb");
      } finally {
        warn.mockRestore();
        await adapter.stop();
      }
    });
  }

  it("a store read that fails resolves by team only, as without a store", async () => {
    const broken = new MemoryStore();
    broken.kv.get = () => Promise.reject(new Error("kv down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // T5 outside any Grid: its install is found by team alone.
    const { adapter, sources } = gridAdapter(
      false,
      (src) => src.teamId === "T5" && src.enterpriseId === undefined,
    );
    const sink = makeSink();
    await adapter.start(sink, { stateStore: broken });
    try {
      const click = {
        ...gridClick(false),
        team: { id: "T6", domain: "t6" },
        enterprise: null,
      };
      const res = await adapter.handler!(signedInteraction(click));
      expect(res.status).toBe(200);
      await settle();
      expect(sources).toEqual([
        { teamId: "T5", enterpriseId: undefined, isEnterpriseInstall: false },
      ]);
      expect(sink.onInteraction).toHaveBeenCalledTimes(1);
      expect(
        warn.mock.calls.some((c) =>
          c.join(" ").includes("read failed for team T5: kv down"),
        ),
      ).toBe(true);
    } finally {
      warn.mockRestore();
      await adapter.stop();
    }
  });

  it("a stored installation that no longer authorizes is retried with the other flag, same enterprise", async () => {
    const shared = new MemoryStore();
    await shared.kv.set("slack:installation:T5", {
      enterpriseId: "E1",
      isEnterpriseInstall: true,
    });
    // Reinstalled per workspace since.
    const { adapter, sources } = gridAdapter(false);
    const sink = makeSink();
    await adapter.start(sink, { stateStore: shared });
    try {
      await adapter.handler!(signedInteraction(gridClick(false)));
      await settle();
      expect(sources).toEqual([
        { teamId: "T5", enterpriseId: "E1", isEnterpriseInstall: true },
        { teamId: "T5", enterpriseId: "E1", isEnterpriseInstall: false },
      ]);
      expect(sink.onInteraction).toHaveBeenCalledTimes(1);
      const [evt] = sink.onInteraction.mock.calls[0] as unknown as [
        { replyTarget: Record<string, unknown> },
      ];
      expect(evt.replyTarget.isEnterpriseInstall).toBeUndefined();
      await settle();
      expect(await shared.kv.get("slack:installation:T5")).toEqual({
        enterpriseId: "E1",
      });
    } finally {
      await adapter.stop();
    }
  });

  it("a proactive openDirect and thread send without the enterprise keep T5's learned enterprise for another replica's click", async () => {
    const shared = new MemoryStore();
    const first = gridAdapter(false, byTeamOrPair);
    const channel = createChannel({
      identifyUser: "platform",
      adapters: [first.adapter],
      agent: () => new NoopAgent(),
      store: { adapter: shared },
    });
    let turnKey: string | undefined;
    channel.onMention(async ({ thread }) => {
      turnKey = thread.conversationKey;
    });
    await channel.ɵruntime.start();
    try {
      await first.adapter.handler!(signedEvent(gridMention(false)));
      await settle();
      expect(turnKey).toBeDefined();
      expect(await shared.kv.get("slack:installation:T5")).toEqual({
        enterpriseId: "E1",
      });
      // The README's proactive calls: a DM by team and user, and a thread
      // address a caller stored or built without the enterprise.
      const dm = await channel.openDirect({
        platform: "slack",
        teamId: "T5",
        userId: "U5",
      });
      await (await channel.thread(dm)).post("hello");
      await (
        await channel.thread({
          platform: "slack",
          teamId: "T5",
          channel: "C1",
          threadTs: "5.000001",
        })
      ).post("again");
      await settle();
      expect(first.posts).toHaveLength(2);
      // The sends are completed from the directory (R5-A4), never asked by
      // team alone, and still leave the stored entry as learned.
      expect(first.sources).not.toContainEqual({
        teamId: "T5",
        enterpriseId: undefined,
        isEnterpriseInstall: false,
      });
      expect(await shared.kv.get("slack:installation:T5")).toEqual({
        enterpriseId: "E1",
      });
    } finally {
      await channel.ɵruntime.stop();
    }

    // Another replica: only the shared store knows T5's enterprise.
    const second = gridAdapter(false, byTeamOrPair);
    const sink = makeSink();
    await second.adapter.start(sink, { stateStore: shared });
    try {
      const res = await second.adapter.handler!(
        signedInteraction(gridClick(false)),
      );
      expect(res.status).toBe(200);
      await settle();
      expect(second.sources.length).toBeGreaterThan(0);
      for (const src of second.sources) {
        expect(src).toEqual(expectedSource(false));
      }
      expect(sink.onInteraction).toHaveBeenCalledTimes(1);
      const [evt] = sink.onInteraction.mock.calls[0] as unknown as [
        { conversationKey: string; replyTarget: Record<string, unknown> },
      ];
      expect(evt.conversationKey).toBe(turnKey);
      expect(evt.replyTarget).toMatchObject({
        teamId: "T5",
        enterpriseId: "E1",
      });
    } finally {
      await second.adapter.stop();
    }
  });

  it("an org-wide flag without an enterprise is never stored, and a stored one is a miss", async () => {
    const shared = new MemoryStore();
    // A lenient store: anything naming T5 authorizes.
    const first = gridAdapter(false, (src) => src.teamId === "T5");
    await first.adapter.start(makeSink(), { stateStore: shared });
    try {
      await first.adapter.openDirect({
        platform: "slack",
        teamId: "T5",
        isEnterpriseInstall: true,
        userId: "U5",
      });
      await settle();
      expect(first.sources).toEqual([
        { teamId: "T5", enterpriseId: undefined, isEnterpriseInstall: true },
      ]);
      expect(await shared.kv.get("slack:installation:T5")).toBeUndefined();
    } finally {
      await first.adapter.stop();
    }

    // Seeded by an earlier version: treated as unknown, so the click
    // resolves by team alone (T5 outside any Grid).
    await shared.kv.set("slack:installation:T5", { isEnterpriseInstall: true });
    const second = gridAdapter(
      false,
      (src) =>
        !src.isEnterpriseInstall &&
        src.teamId === "T5" &&
        src.enterpriseId === undefined,
    );
    const sink = makeSink();
    await second.adapter.start(sink, { stateStore: shared });
    try {
      const click = {
        ...gridClick(false),
        team: { id: "T6", domain: "t6" },
        enterprise: null,
      };
      const res = await second.adapter.handler!(signedInteraction(click));
      expect(res.status).toBe(200);
      await settle();
      expect(second.sources).toEqual([
        { teamId: "T5", enterpriseId: undefined, isEnterpriseInstall: false },
      ]);
      expect(sink.onInteraction).toHaveBeenCalledTimes(1);
    } finally {
      await second.adapter.stop();
    }
  });

  it("another replica's openDirect and thread send by team alone reach a per-workspace Grid install through the learned enterprise (R5-A4)", async () => {
    const shared = new MemoryStore();
    const channelOf = (env: ReturnType<typeof gridAdapter>) => {
      const channel = createChannel({
        identifyUser: "platform",
        adapters: [env.adapter],
        agent: () => new NoopAgent(),
        store: { adapter: shared },
      });
      channel.onMention(async () => {});
      return channel;
    };
    // Replica A: a mention teaches {T5, E1}.
    const first = gridAdapter(false);
    const channelA = channelOf(first);
    await channelA.ɵruntime.start();
    try {
      await first.adapter.handler!(signedEvent(gridMention(false)));
      await settle();
    } finally {
      await channelA.ɵruntime.stop();
    }
    expect(await shared.kv.get("slack:installation:T5")).toEqual({
      enterpriseId: "E1",
    });

    // Replica B: a fresh adapter, an installation store keyed E1-T5 (the
    // default gridAdapter store), and only the shared store knows E1.
    const second = gridAdapter(false);
    const channelB = channelOf(second);
    await channelB.ɵruntime.start();
    const set = vi.spyOn(shared.kv, "set");
    try {
      const dm = await channelB.openDirect({
        platform: "slack",
        teamId: "T5",
        userId: "U5",
      });
      // The address is what the caller passed.
      expect(dm).toEqual({ platform: "slack", teamId: "T5", channel: "D5" });
      await (await channelB.thread(dm)).post("hello");
      await (
        await channelB.thread({
          platform: "slack",
          teamId: "T5",
          channel: "C1",
          threadTs: "5.000001",
        })
      ).post("again");
      await settle();
      expect(second.posts).toHaveLength(2);
      expect(second.sources.length).toBeGreaterThan(0);
      for (const src of second.sources) {
        expect(src).toEqual(expectedSource(false));
      }
      // Read, never written, from this path.
      expect(set).not.toHaveBeenCalled();
    } finally {
      set.mockRestore();
      await channelB.ɵruntime.stop();
    }

    // An explicit enterprise wins over the directory, and an unknown team
    // is asked for by team alone, as before.
    const third = gridAdapter(false, () => true);
    const channelC = channelOf(third);
    await channelC.ɵruntime.start();
    try {
      await channelC.openDirect({
        platform: "slack",
        teamId: "T5",
        enterpriseId: "E2",
        userId: "U5",
      });
      await channelC.openDirect({
        platform: "slack",
        teamId: "T7",
        userId: "U7",
      });
      expect(third.sources).toEqual([
        { teamId: "T5", enterpriseId: "E2", isEnterpriseInstall: false },
        { teamId: "T7", enterpriseId: undefined, isEnterpriseInstall: false },
      ]);
    } finally {
      await channelC.ɵruntime.stop();
    }
  });

  describe("cold directory and the installation store contract", () => {
    // Cold directory: a restart with the default MemoryStore, an expired entry,
    // or an adapter started without a Channel (no state store at all).
    for (const orgWide of [false, true]) {
      const label = orgWide ? "org-wide install" : "per-workspace install";
      for (const store of ["no state store", "empty state store"] as const) {
        it(`cold directory, ${store}: T5's own user clicking, using App Home and submitting a modal resolves to {T5, E1} (${label})`, async () => {
          const { adapter, sources } = gridAdapter(orgWide);
          const sink = makeSink();
          await adapter.start(
            sink,
            store === "no state store"
              ? undefined
              : { stateStore: new MemoryStore() },
          );
          try {
            const click = {
              ...gridClick(orgWide),
              ...t5Clicker(orgWide),
            };
            const home = {
              type: "block_actions",
              ...t5Clicker(orgWide),
              trigger_id: "trig-h5",
              container: { type: "view", view_id: "V5" },
              view: {
                id: "V5",
                type: "home",
                team_id: "T5",
                app_installed_team_id: "T5",
                private_metadata: "",
                state: { values: {} },
              },
              actions: [
                {
                  type: "button",
                  action_id: "ck:home",
                  value: "h",
                  action_ts: "9.2",
                },
              ],
            };
            const submit = {
              ...gridSubmit(orgWide),
              ...t5Clicker(orgWide),
              view: { ...gridSubmit(orgWide).view, team_id: "T5" },
            };
            for (const payload of [click, home, submit]) {
              sources.length = 0;
              const res = await adapter.handler!(signedInteraction(payload));
              expect(res.status).toBe(200);
              await settle();
              expect(sources).toEqual([expectedSource(orgWide)]);
            }
            expect(sink.onInteraction).toHaveBeenCalledTimes(1);
            const [evt] = sink.onInteraction.mock.calls[0] as unknown as [
              { conversationKey: string; replyTarget: Record<string, unknown> },
            ];
            expect(evt.conversationKey).toBe("T5:C1::5.000001");
            expect(evt.replyTarget).toMatchObject({
              teamId: "T5",
              enterpriseId: "E1",
            });
            expect(evt.replyTarget.isEnterpriseInstall).toBe(
              orgWide ? true : undefined,
            );
            expect(sink.onModalSubmit).toHaveBeenCalledTimes(1);
          } finally {
            await adapter.stop();
          }
        });
      }

      it(`cold directory: an unstamped T6 click on T5's message asks for {T5} only and is dropped, never with the clicker's E1 (documented limit R5-B1, ${label})`, async () => {
        const { adapter, sources, sink } = await (async () => {
          const env = gridAdapter(orgWide);
          const s = makeSink();
          await env.adapter.start(s, { stateStore: new MemoryStore() });
          return { ...env, sink: s };
        })();
        try {
          const res = await adapter.handler!(
            signedInteraction(gridClick(orgWide)),
          );
          expect(res.status).toBe(200);
          await settle();
          expect(sources).toEqual([
            {
              teamId: "T5",
              enterpriseId: undefined,
              isEnterpriseInstall: false,
            },
          ]);
          expect(sink.onInteraction).not.toHaveBeenCalled();
        } finally {
          await adapter.stop();
        }
      });

      for (const type of ["app_uninstalled", "tokens_revoked"] as const) {
        it(`${type} through the signed handler deletes T5's stored entry, so another replica is cold again (${label})`, async () => {
          const shared = new MemoryStore();
          const first = await startWithTurn(orgWide, shared);
          try {
            await settle();
            expect(await shared.kv.get("slack:installation:T5")).toEqual({
              enterpriseId: "E1",
              ...(orgWide ? { isEnterpriseInstall: true } : {}),
            });
            const res = await first.adapter.handler!(
              signedEvent(
                gridEvent(
                  orgWide,
                  `EvGone-${type}-${orgWide}`,
                  type === "app_uninstalled"
                    ? { type }
                    : { type, tokens: { bot: ["UB"] } },
                ),
              ),
            );
            expect(res.status).toBe(200);
            await settle();
            expect(
              await shared.kv.get("slack:installation:T5"),
            ).toBeUndefined();
          } finally {
            await first.adapter.stop();
          }
          const second = gridAdapter(orgWide);
          const sink = makeSink();
          await second.adapter.start(sink, { stateStore: shared });
          try {
            await second.adapter.handler!(
              signedInteraction(gridClick(orgWide)),
            );
            await settle();
            expect(second.sources).toEqual([
              {
                teamId: "T5",
                enterpriseId: undefined,
                isEnterpriseInstall: false,
              },
            ]);
          } finally {
            await second.adapter.stop();
          }
        });
      }

      // Slack names the revoked user tokens in `tokens.oauth` and the bot
      // tokens in `tokens.bot`; with no bot token revoked the installation
      // is still valid and its learned entry must stay.
      for (const tokens of [
        { oauth: ["U9"], bot: [] },
        { oauth: ["U9"] },
      ] as const) {
        it(`tokens_revoked for user tokens only (${JSON.stringify(tokens)}) keeps T5's stored entry, so another replica's team-only openDirect still reaches {T5, E1} (${label})`, async () => {
          const shared = new MemoryStore();
          const first = await startWithTurn(orgWide, shared);
          const stored = {
            enterpriseId: "E1",
            ...(orgWide ? { isEnterpriseInstall: true } : {}),
          };
          try {
            await settle();
            expect(await shared.kv.get("slack:installation:T5")).toEqual(
              stored,
            );
            const res = await first.adapter.handler!(
              signedEvent(
                gridEvent(
                  orgWide,
                  `EvUserRevoked-${JSON.stringify(tokens)}-${orgWide}`,
                  { type: "tokens_revoked", tokens },
                ),
              ),
            );
            expect(res.status).toBe(200);
            await settle();
            expect(await shared.kv.get("slack:installation:T5")).toEqual(
              stored,
            );
          } finally {
            await first.adapter.stop();
          }
          const second = gridAdapter(orgWide);
          await second.adapter.start(makeSink(), { stateStore: shared });
          try {
            const dm = await second.adapter.openDirect!({
              platform: "slack",
              teamId: "T5",
              userId: "U5",
            });
            expect(dm).toMatchObject({ teamId: "T5", channel: "D5" });
            expect(second.sources[0]).toEqual(expectedSource(orgWide));
          } finally {
            await second.adapter.stop();
          }
        });
      }

      if (orgWide) {
        /** Teaches the org-wide install's sibling team T6 by a send to it. */
        const learnSibling = async (
          adapter: ReturnType<typeof gridAdapter>["adapter"],
        ) => {
          await adapter.openDirect!({
            platform: "slack",
            teamId: "T6",
            enterpriseId: "E1",
            isEnterpriseInstall: true,
            userId: "U6",
          });
          await settle();
        };

        it("tokens_revoked for user tokens only keeps every sibling team of the org-wide install (org-wide install)", async () => {
          const shared = new MemoryStore();
          const first = await startWithTurn(true, shared);
          try {
            await learnSibling(first.adapter);
            const stored = { enterpriseId: "E1", isEnterpriseInstall: true };
            expect(await shared.kv.get("slack:installation:T6")).toEqual(
              stored,
            );
            await first.adapter.handler!(
              signedEvent(
                gridEvent(true, "EvUserRevoked-siblings", {
                  type: "tokens_revoked",
                  tokens: { oauth: ["U9"], bot: [] },
                }),
              ),
            );
            await settle();
            for (const team of ["T5", "T6"]) {
              expect(await shared.kv.get(`slack:installation:${team}`)).toEqual(
                stored,
              );
            }
          } finally {
            await first.adapter.stop();
          }
        });

        it("tokens_revoked for the bot token still deletes every sibling team of the org-wide install (org-wide install)", async () => {
          const shared = new MemoryStore();
          const first = await startWithTurn(true, shared);
          try {
            await learnSibling(first.adapter);
            expect(await shared.kv.get("slack:installation:T6")).toBeDefined();
            await first.adapter.handler!(
              signedEvent(
                gridEvent(true, "EvBotRevoked-siblings", {
                  type: "tokens_revoked",
                  tokens: { oauth: ["U9"], bot: ["UB"] },
                }),
              ),
            );
            await settle();
            for (const team of ["T5", "T6"]) {
              expect(
                await shared.kv.get(`slack:installation:${team}`),
              ).toBeUndefined();
            }
          } finally {
            await first.adapter.stop();
          }
        });
      }

      it(`a learned entry is written with the 30-day TTL (${label})`, async () => {
        const store = new MemoryStore();
        const set = vi.spyOn(store.kv, "set");
        const { adapter } = await startWithTurn(orgWide, store);
        try {
          await settle();
          expect(set).toHaveBeenCalledWith(
            "slack:installation:T5",
            {
              enterpriseId: "E1",
              ...(orgWide ? { isEnterpriseInstall: true } : {}),
            },
            30 * 24 * 60 * 60 * 1000,
          );
        } finally {
          await adapter.stop();
        }
      });

      it(`a rejected store write or delete is logged, never an unhandled rejection (${label})`, async () => {
        const store = new MemoryStore();
        store.kv.set = () => Promise.reject(new Error("kv write down"));
        store.kv.delete = () => Promise.reject(new Error("kv delete down"));
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => unhandled.push(reason);
        process.on("unhandledRejection", onUnhandled);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
          const { adapter, sink } = await startWithTurn(orgWide, store);
          try {
            await adapter.handler!(
              signedEvent(
                gridEvent(orgWide, `EvGoneReject-${orgWide}`, {
                  type: "app_uninstalled",
                }),
              ),
            );
            await settle();
            await new Promise((r) => setTimeout(r, 10));
            expect(sink.onTurn).toHaveBeenCalledTimes(1);
          } finally {
            await adapter.stop();
          }
          expect(unhandled).toEqual([]);
          const logged = warn.mock.calls.map((c) => c.join(" "));
          expect(
            logged.some((l) =>
              l.includes("write failed for team T5: kv write down"),
            ),
          ).toBe(true);
          expect(
            logged.some((l) =>
              l.includes("delete failed for team T5: kv delete down"),
            ),
          ).toBe(true);
        } finally {
          process.off("unhandledRejection", onUnhandled);
          warn.mockRestore();
        }
      });
    }
  });
});

/** An unstamped click on TA's message by a user of TB in org EB. */
function crossOrgUnstamped(orgWide: boolean) {
  return {
    type: "block_actions",
    team: orgWide ? null : { id: "TB", enterprise_id: "EB" },
    enterprise: { id: "EB" },
    is_enterprise_install: orgWide,
    user: { id: "U2", team_id: "TB" },
    message: { ts: "1.0", team: "TA" },
    actions: [{ action_id: "ck:x" }],
  };
}

describe("InstallationDirectory and the posting installation of an unstamped surface", () => {
  it("takes the surface team's own installation, never the clicker's org", () => {
    const dir = new InstallationDirectory();
    for (const orgWide of [false, true]) {
      // Unknown team: team only.
      expect(
        postingInstallation(crossOrgUnstamped(orgWide), dir.lookup),
      ).toEqual({
        teamId: "TA",
      });
    }
    dir.record({ teamId: "TA", enterpriseId: "EA" });
    for (const orgWide of [false, true]) {
      expect(
        postingInstallation(crossOrgUnstamped(orgWide), dir.lookup),
      ).toEqual({
        teamId: "TA",
        enterpriseId: "EA",
      });
      expect(
        resolveWorkspace(crossOrgUnstamped(orgWide), undefined, dir.lookup),
      ).toEqual({ teamId: "TA", enterpriseId: "EA" });
    }
    // A stamp still wins over what was learned.
    const stamped = {
      ...crossOrgUnstamped(true),
      actions: [{ action_id: "ck:x|TA|EZ|" }],
    };
    expect(postingInstallation(stamped, dir.lookup)).toEqual({
      teamId: "TA",
      enterpriseId: "EZ",
    });
  });

  it("forgets by team and by enterprise, and keeps the newest 10,000 teams", () => {
    const dir = new InstallationDirectory();
    dir.record({ teamId: "T1", enterpriseId: "E1", isEnterpriseInstall: true });
    dir.record({ teamId: "T2", enterpriseId: "E1" });
    dir.record({ teamId: "T3", enterpriseId: "E3" });
    expect(dir.lookup("T1")).toEqual({
      teamId: "T1",
      enterpriseId: "E1",
      isEnterpriseInstall: true,
    });
    dir.forget("T3");
    expect(dir.lookup("T3")).toBeUndefined();
    expect(dir.lookup("T2")).toBeDefined();
    dir.forget(undefined, "E1");
    expect(dir.lookup("T1")).toBeUndefined();
    expect(dir.lookup("T2")).toBeUndefined();
    for (let i = 0; i <= 10_000; i++) {
      dir.record({ teamId: `T${i}`, enterpriseId: "E9" });
    }
    expect(dir.lookup("T0")).toBeUndefined();
    expect(dir.lookup("T1")).toBeDefined();
    expect(dir.lookup("T10000")).toBeDefined();
  });

  it("Workspaces learns each team installation authorize accepts and forgets it on evict", async () => {
    const directory = new InstallationDirectory();
    const ws = new Workspaces({
      authorize: async (src) =>
        src.teamId === "T5" && src.enterpriseId === "E1"
          ? { botToken: "xoxb", botUserId: "UB" }
          : null,
      directory,
    });
    await expect(ws.identity("T9", "E1")).rejects.toThrow();
    expect(directory.lookup("T9")).toBeUndefined();
    await ws.identity("T5", "E1");
    expect(directory.lookup("T5")).toEqual({
      teamId: "T5",
      enterpriseId: "E1",
    });
    ws.evict("T5");
    expect(directory.lookup("T5")).toBeUndefined();
  });

  it("records only what an accepted pair established: no team-only downgrade, no flag without an enterprise", async () => {
    const store = new MemoryStore();
    const directory = new InstallationDirectory();
    directory.attach(store);
    // A lenient authorize: accepts whatever names T5 or T7.
    const ws = new Workspaces({
      authorize: async (src) =>
        src.teamId === "T5" || src.teamId === "T7"
          ? { botToken: "xoxb", botUserId: "UB" }
          : null,
      directory,
    });
    await ws.identity("T5", "E1");
    await ws.identity("T5");
    await ws.identity("T5", undefined, true);
    await ws.identity("T7", undefined, true);
    await ws.identity("T7");
    await settle();
    expect(directory.lookup("T5")).toEqual({
      teamId: "T5",
      enterpriseId: "E1",
    });
    expect(directory.lookup("T7")).toBeUndefined();
    expect(await store.kv.get("slack:installation:T5")).toEqual({
      enterpriseId: "E1",
    });
    expect(await store.kv.get("slack:installation:T7")).toBeUndefined();
    // Ingress callers of record() get the same rule.
    directory.record({ teamId: "T5" });
    directory.record({ teamId: "T5", isEnterpriseInstall: true });
    expect(directory.lookup("T5")).toEqual({
      teamId: "T5",
      enterpriseId: "E1",
    });
    // A learned flag change for the same enterprise is kept.
    directory.record({
      teamId: "T5",
      enterpriseId: "E1",
      isEnterpriseInstall: true,
    });
    expect(directory.lookup("T5")).toEqual({
      teamId: "T5",
      enterpriseId: "E1",
      isEnterpriseInstall: true,
    });
  });

  it("treats a stored entry that is not a learned installation as a miss", async () => {
    const store = new MemoryStore();
    const invalid: Record<string, unknown> = {
      TA: [],
      TB: { isEnterpriseInstall: true },
      TC: {},
      TD: { enterpriseId: "E1", isEnterpriseInstall: "yes" },
      TE: "E1",
      TF: { enterpriseId: 5 },
      TG: ["E1"],
    };
    for (const [team, value] of Object.entries(invalid)) {
      await store.kv.set(`slack:installation:${team}`, value);
    }
    await store.kv.set("slack:installation:TH", {
      enterpriseId: "E1",
      isEnterpriseInstall: true,
    });
    const directory = new InstallationDirectory();
    directory.attach(store);
    for (const team of Object.keys(invalid)) {
      expect(await directory.load(team)).toBeUndefined();
      expect(directory.lookup(team)).toBeUndefined();
    }
    expect(await directory.load("TH")).toEqual({
      teamId: "TH",
      enterpriseId: "E1",
      isEnterpriseInstall: true,
    });
  });
});
