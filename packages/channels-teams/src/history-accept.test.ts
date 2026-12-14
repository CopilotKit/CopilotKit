import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  afterAll,
  afterEach,
} from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { MsalTokenProvider } from "@microsoft/agents-hosting";
import { createChannel, MemoryStore } from "@copilotkit/channels-core";
import type { Channel, StateStore } from "@copilotkit/channels-core";
import { teams } from "./adapter.js";

/**
 * The durable transcript holds a user message only for a turn the channel
 * accepted: a redelivered activity (same id) or a turn dropped under
 * `concurrency: "drop"` must not append its user message.
 *
 * Real dependencies end to end: a real `Channel` (`createChannel`) with the
 * Teams adapter in anonymous handler mode, so each activity goes through the
 * real `CloudAdapter.process` and the turn runs on the real inbound
 * `TurnContext`. Only the Bot Connector is a local HTTP server (it receives the
 * typing pings), and the token provider is stubbed so nothing leaves the
 * machine.
 */

const CONVERSATION = "19:history@thread.v2";
const HISTORY_KEY = `teams:history:${CONVERSATION}`;

let connectorUrl = "";
const connector = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: "sent-1" }));
  });
});
const envKeys = ["clientId", "clientSecret", "tenantId"];
const savedEnv: Record<string, string | undefined> = {};
let getAccessToken: ReturnType<typeof vi.spyOn>;
const active: Channel[] = [];

beforeAll(async () => {
  for (const k of envKeys) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  getAccessToken = vi
    .spyOn(MsalTokenProvider.prototype, "getAccessToken")
    .mockResolvedValue("FAKE-TOKEN");
  await new Promise<void>((resolve) =>
    connector.listen(0, "127.0.0.1", () => resolve()),
  );
  const { port } = connector.address() as AddressInfo;
  connectorUrl = `http://127.0.0.1:${port}/`;
});

afterAll(async () => {
  getAccessToken.mockRestore();
  for (const k of envKeys) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  await new Promise((r) => connector.close(r));
});

afterEach(async () => {
  while (active.length > 0) await active.pop()!.ɵruntime.stop();
});

function activity(id: string, text: string) {
  return {
    type: "message",
    id,
    text,
    channelId: "msteams",
    serviceUrl: connectorUrl,
    conversation: { id: CONVERSATION, conversationType: "personal" },
    from: { id: "29:user-1", role: "user", name: "User" },
    recipient: { id: "28:bot", name: "bot" },
  };
}

function post(body: unknown): Request {
  return new Request("http://bot.local/api/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** One replica: a real Channel with the Teams handler-mode adapter. */
async function replica(
  store: StateStore,
  onMessage: () => Promise<void>,
  concurrency?: "drop",
) {
  const adapter = teams({
    ingress: "handler",
    allowedServiceUrls: [connectorUrl],
  });
  const channel = createChannel({
    identifyUser: "platform",
    adapters: [adapter],
    agent: () => ({ agentId: "unused" }) as never,
    store: { adapter: store, ...(concurrency ? { concurrency } : {}) },
  });
  channel.onMessage(onMessage);
  await channel.ɵruntime.start();
  active.push(channel);
  return adapter;
}

async function userEntries(store: StateStore): Promise<unknown[]> {
  const entries = await store.list.range<{ role: string; content: unknown }>(
    HISTORY_KEY,
  );
  return entries.filter((e) => e.role === "user").map((e) => e.content);
}

describe("Teams durable history records only accepted turns", () => {
  it("a redelivered activity (same id) on another replica leaves one user entry", async () => {
    const store = new MemoryStore();
    const handled: string[] = [];
    const a = await replica(store, async () => {
      handled.push("a");
    });
    const b = await replica(store, async () => {
      handled.push("b");
    });

    const first = await a.handler!(post(activity("act-1", "hello")));
    expect(first.status).toBe(200);
    // Teams retries the same activity; this time a different replica gets it.
    const retry = await b.handler!(post(activity("act-1", "hello")));
    expect(retry.status).toBe(200);

    expect(handled).toEqual(["a"]);
    expect(await userEntries(store)).toEqual(["hello"]);
  });

  it('a turn dropped under concurrency:"drop" leaves no user entry', async () => {
    const store = new MemoryStore();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    const handled: string[] = [];
    let calls = 0;
    const adapter = await replica(
      store,
      async () => {
        calls += 1;
        handled.push(String(calls));
        if (calls === 1) {
          started();
          await held;
        }
      },
      "drop",
    );

    // The anonymous path holds the HTTP turn for the whole run.
    const firstDone = adapter.handler!(post(activity("act-1", "first")));
    await running;
    const second = await adapter.handler!(post(activity("act-2", "second")));
    expect(second.status).toBe(200);
    release();
    expect((await firstDone).status).toBe(200);

    expect(handled).toEqual(["1"]);
    expect(await userEntries(store)).toEqual(["first"]);
  });
});
