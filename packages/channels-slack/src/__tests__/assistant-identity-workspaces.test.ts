import { createHmac } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import { LogLevel } from "@slack/bolt";
import { slack } from "../adapter.js";
import type { SlackInstallation } from "../index.js";
import type { IngressSink } from "@copilotkit/channels-core";

/** Pane turns report the identity context of the workspace they came from. */

const SECRET = "test-signing-secret";

const INSTALLATIONS: Record<string, SlackInstallation> = {
  T1: { botToken: "xoxb-t1", botUserId: "UB1", botId: "BB1" },
  T2: { botToken: "xoxb-t2", botUserId: "UB2", botId: "BB2" },
};

const BOT_USER: Record<string, string> = { T1: "UB1", T2: "UB2" };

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

const threadStarted = (teamId: string, eventId: string) =>
  event(teamId, eventId, {
    type: "assistant_thread_started",
    assistant_thread: {
      user_id: "U1",
      channel_id: "D1",
      thread_ts: "100.0",
      context: {},
    },
  });

const paneMessage = (teamId: string, eventId: string) =>
  event(teamId, eventId, {
    type: "message",
    channel: "D1",
    channel_type: "im",
    user: "U1",
    text: "hello",
    ts: "101.0",
    thread_ts: "100.0",
  });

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

async function startWithSink() {
  const adapter = slack({
    ingress: "handler",
    signingSecret: SECRET,
    authorize: async ({ teamId }) => INSTALLATIONS[teamId ?? ""] ?? null,
    // title off: auto-title would make a real Web API call per first pane message.
    assistant: { title: false },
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
  (adapter as unknown as { client: unknown }).client = client;
  (adapter as unknown as { store: { client: unknown } }).store.client = client;
  // Multi-workspace mode resolves a per-workspace client through
  // `workspaces.makeClient`; without this stub the default builds a real
  // WebClient and any call would reach slack.com with a fake token.
  (
    adapter as unknown as { workspaces: { makeClient: unknown } }
  ).workspaces.makeClient = () => client;
  const sink = makeSink();
  await adapter.start(sink);
  return { adapter, sink };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
}

type IdentityCall = [
  { identityContext: { tenant: { id: string }; installation: { id: string } } },
];

describe("assistant pane identity per workspace", () => {
  it("an assistant pane turn in T2 reports tenant T2 in its identity context", async () => {
    const { adapter, sink } = await startWithSink();
    await adapter.handler!(signedRequest(threadStarted("T2", "EvS")));
    await adapter.handler!(signedRequest(paneMessage("T2", "EvM")));
    await settle();
    expect(sink.onThreadStarted).toHaveBeenCalledTimes(1);
    expect(sink.onTurn).toHaveBeenCalledTimes(1);
    const started = (
      sink.onThreadStarted.mock.calls as unknown as IdentityCall[]
    )[0]![0].identityContext;
    const turn = (sink.onTurn.mock.calls as unknown as IdentityCall[])[0]![0]
      .identityContext;
    for (const ctx of [started, turn]) {
      expect(ctx.tenant.id).toBe("T2");
      expect(ctx.tenant.id).not.toBe("unknown");
      expect(ctx.installation.id).toBe("A1");
    }
  });

  it("pane turns in T1 and T2 report their own tenants", async () => {
    const { adapter, sink } = await startWithSink();
    await adapter.handler!(signedRequest(paneMessage("T1", "EvM1")));
    await adapter.handler!(signedRequest(paneMessage("T2", "EvM2")));
    await settle();
    const calls = sink.onTurn.mock.calls as unknown as Array<
      [
        {
          conversationKey: string;
          identityContext: { tenant: { id: string } };
        },
      ]
    >;
    expect(calls).toHaveLength(2);
    const byKey = Object.fromEntries(
      calls.map(([t]) => [t.conversationKey, t.identityContext.tenant.id]),
    );
    expect(byKey).toEqual({ "T1:D1::100.0": "T1", "T2:D1::100.0": "T2" });
  });
});

describe("assistant pane in an org-wide Enterprise Grid install", () => {
  it("the reply target carries isEnterpriseInstall and a send authorizes with it", async () => {
    const sources: Array<Record<string, unknown>> = [];
    const adapter = slack({
      ingress: "handler",
      signingSecret: SECRET,
      authorize: async (source) => {
        sources.push({ ...source });
        return INSTALLATIONS[source.teamId ?? ""] ?? null;
      },
      assistant: { title: false },
      logLevel: LogLevel.ERROR,
    });
    const postMessage = vi.fn().mockResolvedValue({ ok: true, ts: "2.1" });
    (
      adapter as unknown as { workspaces: { makeClient: unknown } }
    ).workspaces.makeClient = () => ({ chat: { postMessage } });
    const sink = makeSink();
    await adapter.start(sink);
    try {
      // Slack marks an org-wide install on the event's authorization.
      const raw = JSON.parse(paneMessage("T2", "EvEnt")) as {
        authorizations: Array<Record<string, unknown>>;
      };
      raw.authorizations[0]!.is_enterprise_install = true;
      raw.authorizations[0]!.enterprise_id = "E1";
      await adapter.handler!(
        signedRequest(JSON.stringify({ ...raw, enterprise_id: "E1" })),
      );
      await settle();
      expect(sink.onTurn).toHaveBeenCalledTimes(1);
      const target = (
        sink.onTurn.mock.calls as unknown as Array<
          [{ replyTarget: Record<string, unknown> }]
        >
      )[0]![0].replyTarget;
      expect(target).toMatchObject({
        teamId: "T2",
        enterpriseId: "E1",
        isEnterpriseInstall: true,
      });

      sources.length = 0;
      await adapter.post(
        target as never,
        [{ type: "text", props: { value: "hi" } }] as never,
      );
      expect(postMessage).toHaveBeenCalledTimes(1);
      expect(sources).toEqual([
        expect.objectContaining({
          teamId: "T2",
          enterpriseId: "E1",
          isEnterpriseInstall: true,
        }),
      ]);
    } finally {
      await adapter.stop();
    }
  });
});
