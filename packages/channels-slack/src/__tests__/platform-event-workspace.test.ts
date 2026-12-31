import { createHmac } from "node:crypto";
import { describe, it, expect, vi } from "vitest";
import { LogLevel } from "@slack/bolt";
import type { IngressSink, PlatformEvent } from "@copilotkit/channels-core";
import { slack } from "../adapter.js";

/**
 * A raw platform event and an uninstall eviction resolve their workspace by
 * the same rule as turns: Bolt's resolved installation (`context`) first,
 * payload fields as fallbacks. In a Slack Connect channel the envelope's
 * `team_id` names the event's origin team ("TEXT") while the app's
 * installation, `authorizations[0]`, is "T1". Every event below goes through
 * the real Bolt App via a signed HTTP request; Bolt builds the context.
 */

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

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
}

/** A Slack Connect envelope: payload team TEXT, installation T1. */
function connectEnvelope(eventId: string, inner: Record<string, unknown>) {
  return {
    type: "event_callback",
    team_id: "TEXT",
    api_app_id: "A1",
    event_id: eventId,
    event_time: 1,
    event: inner,
    authorizations: [
      {
        enterprise_id: null,
        team_id: "T1",
        user_id: "UB1",
        is_bot: true,
        is_enterprise_install: false,
      },
    ],
  };
}

type Workspaces = {
  makeClient: unknown;
  cache: Map<string, unknown>;
  clientFor(teamId: string): Promise<unknown>;
};

async function start() {
  const authorize = vi.fn(async () => ({
    botToken: "xoxb-t",
    botUserId: "UB1",
    botId: "BB1",
  }));
  const adapter = slack({
    ingress: "handler",
    signingSecret: SECRET,
    authorize,
    assistant: false,
    logLevel: LogLevel.ERROR,
  });
  const fakeClient = {
    auth: { test: vi.fn().mockResolvedValue({ ok: true, user_id: "UB1" }) },
    users: { info: vi.fn().mockResolvedValue({ ok: true, user: {} }) },
    conversations: {
      info: vi.fn().mockResolvedValue({ ok: true, channel: {} }),
      replies: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
      history: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
    },
    chat: { postMessage: vi.fn().mockResolvedValue({ ok: true, ts: "9.1" }) },
  };
  const workspaces = (adapter as unknown as { workspaces: Workspaces })
    .workspaces;
  workspaces.makeClient = () => fakeClient;
  const events: PlatformEvent[] = [];
  const turns: Array<{
    conversationKey: string;
    replyTarget: { teamId?: string };
  }> = [];
  const sink = {
    onTurn: vi.fn(async (t: (typeof turns)[number]) => {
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
  return { adapter, events, turns, workspaces, authorize };
}

describe("platform events and uninstall eviction follow the turn's workspace rule (Slack Connect)", () => {
  it("an app_mention's platform event names Bolt's installation, the same team as its turn", async () => {
    const { adapter, events, turns, authorize } = await start();
    const res = await adapter.handler!(
      signed(
        connectEnvelope("EvMention", {
          type: "app_mention",
          channel: "C1",
          user: "UEXT",
          text: "<@UB1> hello",
          ts: "1.1",
        }),
      ),
    );
    expect(res.status).toBe(200);
    await settle();

    // Bolt authorized the installation from authorizations[0], not team_id.
    expect(authorize).toHaveBeenCalledWith(
      expect.objectContaining({ teamId: "T1" }),
    );
    expect(turns).toHaveLength(1);
    expect(turns[0]!.replyTarget.teamId).toBe("T1");
    expect(turns[0]!.conversationKey).toMatch(/^T1:/);

    const evt = events.find((e) => e.eventId === "EvMention");
    expect(evt).toBeDefined();
    expect(evt!.workspace.id).toBe("T1");
    expect(evt!.workspace.id).toBe(turns[0]!.replyTarget.teamId);
  });

  it("app_uninstalled evicts Bolt's installation, not the payload's team", async () => {
    const { adapter, workspaces, events } = await start();
    await workspaces.clientFor("T1");
    await workspaces.clientFor("TEXT");
    const teams = () =>
      [...workspaces.cache.keys()].map((k) => k.slice(k.lastIndexOf(":") + 1));
    expect(teams()).toEqual(expect.arrayContaining(["T1", "TEXT"]));

    const res = await adapter.handler!(
      signed(connectEnvelope("EvUninstall", { type: "app_uninstalled" })),
    );
    expect(res.status).toBe(200);
    await settle();

    expect(teams()).not.toContain("T1");
    expect(teams()).toContain("TEXT");
    const evt = events.find((e) => e.eventId === "EvUninstall");
    expect(evt!.workspace.id).toBe("T1");
  });
});
