import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Client } from "discord.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DiscordAdapter } from "../adapter.js";
import type { DiscordAdapterOptions } from "../adapter.js";

/** One REST request as it left the real discord.js client. */
interface DiscordCall {
  method: string;
  body: { content?: string; allowed_mentions?: unknown };
}

const CHANNEL_ID = "100000000000000001";
const MESSAGE = {
  id: "100000000000000002",
  channel_id: CHANNEL_ID,
  type: 0,
  content: "",
  author: { id: "100000000000000003", username: "bot", bot: true },
  attachments: [],
  embeds: [],
  mentions: [],
  mention_roles: [],
  timestamp: "2026-01-01T00:00:00.000Z",
};

let server: Server;
let calls: DiscordCall[];

beforeEach(async () => {
  calls = [];
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.method === "GET") {
        // A DM channel is the smallest sendable channel discord.js will build.
        res.end(JSON.stringify({ id: CHANNEL_ID, type: 1, recipients: [] }));
        return;
      }
      calls.push({ method: req.method ?? "", body: JSON.parse(raw) });
      res.end(JSON.stringify(MESSAGE));
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
});

/** The real adapter and its own discord.js client, pointed at the local server. */
function makeAdapter(opts: Partial<DiscordAdapterOptions> = {}) {
  const adapter = new DiscordAdapter({ botToken: "t", appId: "app", ...opts });
  const { client } = adapter as unknown as { client: Client };
  const { port } = server.address() as AddressInfo;
  client.rest.options.api = `http://127.0.0.1:${port}/api`;
  client.rest.setToken("t");
  // Set at login; discord.js reads it when it builds an edit.
  Object.assign(client, { user: { id: MESSAGE.author.id } });
  return adapter;
}

const target = { channelId: CHANNEL_ID };
const card = [
  {
    type: "section",
    props: {
      children: [{ type: "text", props: { value: "Hi @everyone <@&1> <@2>" } }],
    },
  },
];
async function* reply() {
  yield "Hi @everyone ";
  yield "<@&1> <@2>";
}

const usersOnly = { parse: ["users"], replied_user: true };

describe("channel-wide mentions in Discord replies", () => {
  it("lets a card and its update notify single users only", async () => {
    const adapter = makeAdapter();
    const ref = await adapter.post(target, card);
    await adapter.update(ref, card);

    expect(calls.map((c) => [c.method, c.body.allowed_mentions])).toEqual([
      ["POST", usersOnly],
      ["PATCH", usersOnly],
    ]);
  });

  it("lets a streamed reply and its edits notify single users only", async () => {
    await makeAdapter().stream(target, reply());

    expect(calls[0]!.method).toBe("POST");
    expect(calls.at(-1)!.method).toBe("PATCH");
    expect(calls.at(-1)!.body.content).toBe("Hi @everyone <@&1> <@2>");
    for (const call of calls) {
      expect(call.body.allowed_mentions).toEqual(usersOnly);
    }
  });

  it("keeps Discord's own mention parsing with allowChannelMentions", async () => {
    const adapter = makeAdapter({ allowChannelMentions: true });
    await adapter.post(target, card);

    expect(calls[0]!.body.allowed_mentions).toBeUndefined();
  });
});
