import { describe, it, expect, vi } from "vitest";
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
    team: string,
    botUserId: string,
    message: Record<string, unknown>,
    extra?: {
      body?: Record<string, unknown>;
      context?: Record<string, unknown>;
    },
  ) =>
    handler?.({
      message: { channel: "D1", channel_type: "im", ts: "1.1", ...message },
      body: {
        team_id: team,
        api_app_id: "A1",
        authorizations: [{ is_bot: true, user_id: botUserId }],
        ...extra?.body,
      },
      context: { teamId: team, botUserId, ...extra?.context },
      client: {},
    });
  return { turns, fire };
}

describe("slack-listener multi-workspace", () => {
  it("multi-workspace: each workspace's own bot message is ignored", async () => {
    const f = setup({ multiWorkspace: true });
    await f.fire("T1", "UB1", { user: "UB1", text: "bot says hi" });
    await f.fire("T2", "UB2", { user: "UB2", text: "bot says hi" });
    expect(f.turns).toHaveLength(0);
    await f.fire("T1", "UB1", { user: "UH1", text: "human one" });
    await f.fire("T2", "UB2", { user: "UH2", text: "human two" });
    expect(f.turns).toHaveLength(2);
  });

  it("turns carry their workspace", async () => {
    const f = setup({ multiWorkspace: true });
    await f.fire("T2", "UB2", { user: "UH2", text: "hello" });
    expect(f.turns[0]!.workspace).toMatchObject({
      teamId: "T2",
      botUserId: "UB2",
      appId: "A1",
    });
  });

  it("legacy config keeps using the configured bot user id", async () => {
    const f = setup({});
    await f.fire("T1", "UB1", { user: "UB1", text: "not ignored" });
    expect(f.turns).toHaveLength(1);
    await f.fire("T1", "UB1", { user: "UCONFIGURED", text: "ignored" });
    expect(f.turns).toHaveLength(1);
  });
});

describe("slack-listener org-wide installs", () => {
  it("turns carry isEnterpriseInstall from Bolt's context, else the body", async () => {
    const f = setup({ multiWorkspace: true });
    await f.fire(
      "T1",
      "UB1",
      { user: "UH1", text: "one" },
      {
        // An org-wide install's event names the enterprise in its
        // authorizations entry, where Bolt reads it.
        body: {
          enterprise_id: "E1",
          is_enterprise_install: true,
          authorizations: [
            {
              is_bot: true,
              user_id: "UB1",
              enterprise_id: "E1",
              is_enterprise_install: true,
            },
          ],
        },
      },
    );
    await f.fire(
      "T1",
      "UB1",
      { user: "UH1", text: "two" },
      { context: { enterpriseId: "E1", isEnterpriseInstall: true } },
    );
    await f.fire("T2", "UB2", { user: "UH2", text: "three" });
    expect(f.turns.map((t) => t.workspace?.isEnterpriseInstall)).toEqual([
      true,
      true,
      undefined,
    ]);
    expect(f.turns[0]!.workspace).toMatchObject({
      teamId: "T1",
      enterpriseId: "E1",
    });
  });
});
