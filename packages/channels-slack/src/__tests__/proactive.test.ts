import { createHmac } from "node:crypto";
import { afterEach, describe, it, expect, vi } from "vitest";
import { LogLevel } from "@slack/bolt";
import { slack } from "../adapter.js";
import type { SlackAuthorize, SlackInstallation } from "../index.js";
import {
  createChannel,
  MemoryStore,
  NotInstalledError,
  NotReachableError,
} from "@copilotkit/channels-core";
import type { ConversationAddress } from "@copilotkit/channels-core";
import { AbstractAgent, EventType } from "@ag-ui/client";
import { EMPTY, of } from "rxjs";
import { WebClient, LogLevel as WebLogLevel } from "@slack/web-api";
import { parseConversationKey } from "../interaction.js";

/**
 * Posting outside a turn: a conversation address captured from a turn is
 * enough to rebuild the reply target (and the workspace's token) later, even
 * on a fresh adapter instance.
 */

const SECRET = "test-signing-secret";

const INSTALLATIONS: Record<string, SlackInstallation> = {
  T1: { botToken: "xoxb-T1", botUserId: "UB1", botId: "BB1" },
  T2: { botToken: "xoxb-T2", botUserId: "UB2", botId: "BB2" },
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

function mention(teamId: string, eventId: string): string {
  return JSON.stringify({
    type: "event_callback",
    team_id: teamId,
    api_app_id: "A1",
    event_id: eventId,
    event_time: 1,
    authorizations: [
      {
        is_bot: true,
        user_id: INSTALLATIONS[teamId]!.botUserId,
        team_id: teamId,
      },
    ],
    event: {
      type: "app_mention",
      channel: "C1",
      user: "U1",
      text: `<@${INSTALLATIONS[teamId]!.botUserId}> hi`,
      ts: "5.000001",
    },
  });
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
}

/** An adapter whose per-token clients are recorded fakes (no network). */
function makeAdapter(authorize: SlackAuthorize) {
  const adapter = slack({
    ingress: "handler",
    signingSecret: SECRET,
    authorize,
    assistant: false,
    logLevel: LogLevel.ERROR,
  });
  const posts: Array<{ token: string; args: Record<string, unknown> }> = [];
  const fakeFor = (token: string) => ({
    chat: {
      postMessage: vi.fn(async (args: Record<string, unknown>) => {
        posts.push({ token, args });
        return { ok: true, ts: "9.0001" };
      }),
      update: vi.fn().mockResolvedValue({ ok: true }),
    },
    users: { info: vi.fn().mockResolvedValue({ user: { id: "U1" } }) },
    conversations: {
      replies: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
      history: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
    },
  });
  (
    adapter as unknown as { workspaces: { makeClient: unknown } }
  ).workspaces.makeClient = (token: string) => fakeFor(token);
  (adapter as unknown as { store: { client: unknown } }).store.client =
    fakeFor("xoxb-store");
  return { adapter, posts };
}

describe("post outside a turn by conversation address", () => {
  it("channel.thread(address).post posts with the workspace's token after a restart", async () => {
    const shared = new MemoryStore();
    const authorize = async ({ teamId }: { teamId?: string }) =>
      INSTALLATIONS[teamId ?? ""] ?? null;

    // First process: a T2 turn yields the address.
    const first = makeAdapter(authorize);
    let captured: ConversationAddress | undefined;
    let capturedKey: string | undefined;
    const channel1 = createChannel({
      identifyUser: "platform",
      adapters: [first.adapter],
      agent: () => new NoopAgent(),
      store: { adapter: shared },
    });
    channel1.onMention(async ({ thread }) => {
      captured = thread.address;
      capturedKey = thread.conversationKey;
    });
    await channel1.ɵruntime.start();
    try {
      await first.adapter.handler!(signedRequest(mention("T2", "EvP1")));
      await settle();
    } finally {
      await channel1.ɵruntime.stop();
    }
    expect(captured).toEqual({
      platform: "slack",
      teamId: "T2",
      channel: "C1",
      threadTs: "5.000001",
    });

    // "Restart": a new adapter and channel over the same store.
    const second = makeAdapter(authorize);
    const channel2 = createChannel({
      identifyUser: "platform",
      adapters: [second.adapter],
      agent: () => new NoopAgent(),
      store: { adapter: shared },
    });
    channel2.onMention(async () => {});
    await channel2.ɵruntime.start();
    try {
      const thread = await channel2.thread(captured!);
      expect(thread.conversationKey).toBe(capturedKey);
      expect((await second.adapter.targetFor(captured!)).conversationKey).toBe(
        capturedKey,
      );
      await thread.post("good morning");
      expect(second.posts).toHaveLength(1);
      expect(second.posts[0]!.token).toBe("xoxb-T2");
      expect(second.posts[0]!.args).toMatchObject({
        channel: "C1",
        thread_ts: "5.000001",
      });
      expect(first.posts.filter((p) => p.token === "xoxb-T1")).toEqual([]);
    } finally {
      await channel2.ɵruntime.stop();
    }
  });

  it("thread(address) for an uninstalled workspace rejects with NotInstalledError within one authorize call", async () => {
    const authorize = vi.fn<SlackAuthorize>(
      async ({ teamId }) => INSTALLATIONS[teamId ?? ""] ?? null,
    );
    const { adapter, posts } = makeAdapter(authorize);
    const channel = createChannel({
      identifyUser: "platform",
      adapters: [adapter],
      agent: () => new NoopAgent(),
    });
    channel.onMention(async () => {});
    await channel.ɵruntime.start();
    try {
      authorize.mockClear();
      await expect(
        channel.thread({
          platform: "slack",
          teamId: "T9",
          channel: "C1",
          threadTs: "5.000001",
        }),
      ).rejects.toBeInstanceOf(NotInstalledError);
      expect(authorize).toHaveBeenCalledTimes(1);
      expect(posts).toEqual([]);
    } finally {
      await channel.ɵruntime.stop();
    }
  });

  it("an org-wide Enterprise Grid address round-trips through JSON and posts with the org token after a restart", async () => {
    const shared = new MemoryStore();
    const ORG: SlackInstallation = {
      botToken: "xoxb-org",
      botUserId: "UBORG",
      botId: "BBORG",
    };
    const orgOnly: SlackAuthorize = async (source) =>
      source.enterpriseId === "E1" && source.isEnterpriseInstall ? ORG : null;
    const orgMention = JSON.stringify({
      type: "event_callback",
      team_id: "T1",
      enterprise_id: "E1",
      is_enterprise_install: true,
      api_app_id: "A1",
      event_id: "EvOrg1",
      event_time: 1,
      authorizations: [
        {
          enterprise_id: "E1",
          team_id: null,
          user_id: "UBORG",
          is_bot: true,
          is_enterprise_install: true,
        },
      ],
      event: {
        type: "app_mention",
        channel: "C1",
        user: "U1",
        text: "<@UBORG> hi",
        ts: "5.000001",
      },
    });

    const first = makeAdapter(orgOnly);
    let captured: ConversationAddress | undefined;
    const channel1 = createChannel({
      identifyUser: "platform",
      adapters: [first.adapter],
      agent: () => new NoopAgent(),
      store: { adapter: shared },
    });
    channel1.onMention(async ({ thread }) => {
      captured = thread.address;
    });
    await channel1.ɵruntime.start();
    try {
      await first.adapter.handler!(signedRequest(orgMention));
      await settle();
    } finally {
      await channel1.ɵruntime.stop();
    }
    expect(captured).toEqual({
      platform: "slack",
      teamId: "T1",
      enterpriseId: "E1",
      isEnterpriseInstall: true,
      channel: "C1",
      threadTs: "5.000001",
    });
    const restored = JSON.parse(
      JSON.stringify(captured),
    ) as ConversationAddress;
    expect(restored).toEqual(captured);

    const second = makeAdapter(orgOnly);
    const channel2 = createChannel({
      identifyUser: "platform",
      adapters: [second.adapter],
      agent: () => new NoopAgent(),
      store: { adapter: shared },
    });
    channel2.onMention(async () => {});
    await channel2.ɵruntime.start();
    try {
      const thread = await channel2.thread(restored);
      expect((await second.adapter.targetFor(restored)).target).toMatchObject({
        enterpriseId: "E1",
        isEnterpriseInstall: true,
      });
      await thread.post("good morning");
      expect(second.posts).toHaveLength(1);
      expect(second.posts[0]!.token).toBe("xoxb-org");
    } finally {
      await channel2.ɵruntime.stop();
    }
  });
});

describe("openDirect", () => {
  it("openDirect opens a DM and returns its address", async () => {
    const authorize = async ({ teamId }: { teamId?: string }) =>
      INSTALLATIONS[teamId ?? ""] ?? null;
    const { adapter } = makeAdapter(authorize);
    const opened: Array<{ token: string; users: string }> = [];
    (
      adapter as unknown as { workspaces: { makeClient: unknown } }
    ).workspaces.makeClient = (token: string) => ({
      conversations: {
        open: vi.fn(async (args: { users: string }) => {
          opened.push({ token, users: args.users });
          return { ok: true, channel: { id: "D123" } };
        }),
      },
    });
    const address = await adapter.openDirect!({
      platform: "slack",
      teamId: "T2",
      userId: "U9",
    });
    expect(opened).toEqual([{ token: "xoxb-T2", users: "U9" }]);
    expect(address).toEqual({
      platform: "slack",
      teamId: "T2",
      channel: "D123",
    });
  });

  it("openDirect for an org-wide Enterprise Grid install uses the org token and the address carries enterpriseId/isEnterpriseInstall", async () => {
    const ORG: SlackInstallation = {
      botToken: "xoxb-org",
      botUserId: "UBORG",
      botId: "BBORG",
    };
    const orgOnly: SlackAuthorize = async (source) =>
      source.enterpriseId === "E1" && source.isEnterpriseInstall ? ORG : null;
    const { adapter } = makeAdapter(orgOnly);
    const opened: Array<{ token: string; users: string }> = [];
    (
      adapter as unknown as { workspaces: { makeClient: unknown } }
    ).workspaces.makeClient = (token: string) => ({
      conversations: {
        open: vi.fn(async (args: { users: string }) => {
          opened.push({ token, users: args.users });
          return { ok: true, channel: { id: "D456" } };
        }),
      },
    });
    const address = await adapter.openDirect!({
      platform: "slack",
      teamId: "T1",
      enterpriseId: "E1",
      isEnterpriseInstall: true,
      userId: "U9",
    });
    expect(opened).toEqual([{ token: "xoxb-org", users: "U9" }]);
    expect(address).toEqual({
      platform: "slack",
      teamId: "T1",
      enterpriseId: "E1",
      isEnterpriseInstall: true,
      channel: "D456",
    });
  });
});

const addressFor = (teamId: string): ConversationAddress => ({
  platform: "slack",
  teamId,
  channel: "C1",
  threadTs: "5.000001",
});

describe("uninstall and token revocation", () => {
  function lifecycleEvent(
    type: "app_uninstalled" | "tokens_revoked",
    teamId: string,
    eventId: string,
  ): string {
    return JSON.stringify({
      type: "event_callback",
      team_id: teamId,
      api_app_id: "A1",
      event_id: eventId,
      event_time: 1,
      event:
        type === "app_uninstalled"
          ? { type }
          : { type, tokens: { bot: [INSTALLATIONS[teamId]!.botUserId] } },
    });
  }

  it.each(["app_uninstalled", "tokens_revoked"] as const)(
    "after %s for T2, thread(address) re-authorizes instead of using the cached token",
    async (type) => {
      const installed: Record<string, SlackInstallation> = { ...INSTALLATIONS };
      const authorize = vi.fn<SlackAuthorize>(
        async ({ teamId }) => installed[teamId ?? ""] ?? null,
      );
      const { adapter, posts } = makeAdapter(authorize);
      const platformEvents: string[] = [];
      const channel = createChannel({
        identifyUser: "platform",
        adapters: [adapter],
        agent: () => new NoopAgent(),
      });
      channel.onMention(async () => {});
      // The raw platform-event passthrough still sees the event.
      channel.onPlatformEvent("slack", (e) => {
        platformEvents.push(e.type);
      });
      await channel.ɵruntime.start();
      try {
        await (await channel.thread(addressFor("T1"))).post("one");
        await (await channel.thread(addressFor("T2"))).post("two");
        expect(posts.map((p) => p.token)).toEqual(["xoxb-T1", "xoxb-T2"]);

        delete installed.T2;
        const res = await adapter.handler!(
          signedRequest(lifecycleEvent(type, "T2", `Ev-${type}`)),
        );
        expect(res.status).toBe(200);
        await settle();
        expect(platformEvents).toContain(type);

        authorize.mockClear();
        await expect(channel.thread(addressFor("T2"))).rejects.toBeInstanceOf(
          NotInstalledError,
        );
        expect(authorize).toHaveBeenCalledTimes(1);
        expect(authorize).toHaveBeenCalledWith(
          expect.objectContaining({ teamId: "T2" }),
        );

        // T1 is untouched: still served from the cache.
        authorize.mockClear();
        await (await channel.thread(addressFor("T1"))).post("three");
        expect(authorize).not.toHaveBeenCalled();
        expect(posts.at(-1)!.token).toBe("xoxb-T1");
      } finally {
        await channel.ɵruntime.stop();
      }
    },
  );
});

const orgAddress = (teamId: string): ConversationAddress => ({
  platform: "slack",
  teamId,
  enterpriseId: "E1",
  isEnterpriseInstall: true,
  channel: "C1",
  threadTs: "5.000001",
});

describe("org-wide uninstall eviction", () => {
  it.each([true, "true"] as const)(
    "app_uninstalled with is_enterprise_install=%j evicts the whole enterprise, siblings included",
    async (flag) => {
      let installed = true;
      const authorize = vi.fn<SlackAuthorize>(async () =>
        installed
          ? { botToken: "xoxb-org", botUserId: "UBORG", botId: "BBORG" }
          : null,
      );
      const { adapter } = makeAdapter(authorize);
      const channel = createChannel({
        identifyUser: "platform",
        adapters: [adapter],
        agent: () => new NoopAgent(),
      });
      channel.onMention(async () => {});
      await channel.ɵruntime.start();
      try {
        await channel.thread(orgAddress("T1"));
        await channel.thread(orgAddress("T2"));
        authorize.mockClear();
        // Both teams are served from the cache.
        await channel.thread(orgAddress("T1"));
        await channel.thread(orgAddress("T2"));
        expect(authorize).not.toHaveBeenCalled();

        installed = false;
        const res = await adapter.handler!(
          signedRequest(
            JSON.stringify({
              type: "event_callback",
              team_id: "T1",
              enterprise_id: "E1",
              is_enterprise_install: flag,
              api_app_id: "A1",
              event_id: `Ev-org-${String(flag)}`,
              event_time: 1,
              event: { type: "app_uninstalled" },
            }),
          ),
        );
        expect(res.status).toBe(200);
        await settle();

        // The uninstalled team re-authorizes...
        await expect(channel.thread(orgAddress("T1"))).rejects.toBeInstanceOf(
          NotInstalledError,
        );
        // ...and so does a sibling team of the same enterprise.
        await expect(channel.thread(orgAddress("T2"))).rejects.toBeInstanceOf(
          NotInstalledError,
        );
        expect(authorize).toHaveBeenCalledTimes(2);
      } finally {
        await channel.ɵruntime.stop();
      }
    },
  );
});

describe("single-token adapters and foreign workspace addresses", () => {
  /** A single-token adapter for `teamId` whose Web API client is a fake. */
  function singleAdapter(teamId: string, token: string) {
    const adapter = slack({
      ingress: "handler",
      signingSecret: SECRET,
      botToken: token,
      assistant: false,
      logLevel: LogLevel.ERROR,
    });
    const posts: Array<{ token: string; args: Record<string, unknown> }> = [];
    const opened: Array<{ token: string; users: string }> = [];
    const fake = {
      auth: {
        test: vi.fn().mockResolvedValue({
          ok: true,
          user_id: `UB-${teamId}`,
          bot_id: `BB-${teamId}`,
          team_id: teamId,
        }),
      },
      chat: {
        postMessage: vi.fn(async (args: Record<string, unknown>) => {
          posts.push({ token, args });
          return { ok: true, ts: "9.0001" };
        }),
        update: vi.fn().mockResolvedValue({ ok: true }),
      },
      users: { info: vi.fn().mockResolvedValue({ user: { id: "U1" } }) },
      conversations: {
        open: vi.fn(async (args: { users: string }) => {
          opened.push({ token, users: args.users });
          return { ok: true, channel: { id: "D777" } };
        }),
        replies: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
        history: vi.fn().mockResolvedValue({ ok: true, messages: [] }),
      },
    };
    // A Bolt stand-in: start() only registers listeners on it.
    const app = {
      init: vi.fn().mockResolvedValue(undefined),
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      client: fake,
      error() {},
      event() {},
      message() {},
      action() {},
      command() {},
      view() {},
      assistant() {},
      use() {},
    };
    (adapter as unknown as { app: unknown }).app = app;
    (adapter as unknown as { client: unknown }).client = fake;
    (adapter as unknown as { store: { client: unknown } }).store.client = fake;
    // What start()'s auth.test would record, for calls made without a channel.
    (adapter as unknown as { teamId: string }).teamId = teamId;
    return { adapter, posts, opened };
  }

  const started: Array<ReturnType<typeof createChannel>> = [];
  afterEach(async () => {
    while (started.length > 0) await started.pop()!.ɵruntime.stop();
  });

  async function startChannel(adapters: Array<ReturnType<typeof slack>>) {
    const channel = createChannel({
      identifyUser: "platform",
      adapters,
      agent: () => new NoopAgent(),
    });
    channel.onMention(async () => {});
    await channel.ɵruntime.start();
    started.push(channel);
    return channel;
  }

  it("thread(address) for T2 posts with T2's token when the T1 adapter is listed first", async () => {
    const t1 = singleAdapter("T1", "xoxb-single-T1");
    const t2 = singleAdapter("T2", "xoxb-single-T2");
    const channel = await startChannel([t1.adapter, t2.adapter]);
    const thread = await channel.thread(addressFor("T2"));
    await thread.post("hello T2");
    expect(t1.posts).toEqual([]);
    expect(t2.posts.map((p) => p.token)).toEqual(["xoxb-single-T2"]);

    await (await channel.thread(addressFor("T1"))).post("hello T1");
    expect(t1.posts.map((p) => p.token)).toEqual(["xoxb-single-T1"]);
  });

  it("thread(address) for a workspace no adapter serves rejects with NotReachableError", async () => {
    const t1 = singleAdapter("T1", "xoxb-single-T1");
    const channel = await startChannel([t1.adapter]);
    await expect(channel.thread(addressFor("T9"))).rejects.toBeInstanceOf(
      NotReachableError,
    );
    expect(t1.posts).toEqual([]);
  });

  it("single-mode targetFor rejects an address from another workspace", async () => {
    const { adapter } = singleAdapter("T1", "xoxb-single-T1");
    await expect(adapter.targetFor(addressFor("T2"))).rejects.toBeInstanceOf(
      NotReachableError,
    );
    await expect(adapter.targetFor(addressFor("T1"))).resolves.toMatchObject({
      target: { channel: "C1" },
    });
  });

  it("openDirect picks the adapter of the requested workspace and returns the bot's own teamId", async () => {
    const t1 = singleAdapter("T1", "xoxb-single-T1");
    const t2 = singleAdapter("T2", "xoxb-single-T2");
    const channel = await startChannel([t1.adapter, t2.adapter]);
    const address = await channel.openDirect({
      platform: "slack",
      teamId: "T2",
      userId: "U9",
    });
    expect(t1.opened).toEqual([]);
    expect(t2.opened).toEqual([{ token: "xoxb-single-T2", users: "U9" }]);
    expect(address).toEqual({
      platform: "slack",
      teamId: "T2",
      channel: "D777",
    });

    await expect(
      t1.adapter.openDirect!({ platform: "slack", teamId: "T2", userId: "U9" }),
    ).rejects.toBeInstanceOf(NotReachableError);
    expect(t1.opened).toEqual([]);
  });
});

describe("a run on a top-level channel address", () => {
  /** One Web API request as it left a real `WebClient`. */
  interface WireCall {
    method: string;
    token: string | undefined;
    params: Record<string, string>;
  }

  /**
   * Real `WebClient`s whose HTTP transport (the axios adapter) is stubbed:
   * the SDK builds and serialises every request, the stub records it and
   * answers `ok`. No network.
   */
  function wiredAdapter() {
    const adapter = slack({
      ingress: "handler",
      signingSecret: SECRET,
      authorize: async ({ teamId }) => INSTALLATIONS[teamId ?? ""] ?? null,
      assistant: false,
      logLevel: LogLevel.ERROR,
    });
    const calls: WireCall[] = [];
    const transport = async (config: {
      url?: string;
      data?: unknown;
      headers?: Record<string, unknown>;
    }) => {
      const method = (config.url ?? "").split("/api/")[1] ?? "";
      const params = Object.fromEntries(
        new URLSearchParams(String(config.data ?? "")),
      );
      const auth = String(
        (config.headers as { Authorization?: string })?.Authorization ?? "",
      );
      calls.push({
        method,
        token: auth.replace(/^Bearer /, "") || undefined,
        params,
      });
      const data =
        method === "conversations.replies" || method === "conversations.history"
          ? { ok: true, messages: [] }
          : { ok: true, ts: "9.0001", channel: params.channel };
      return {
        data,
        status: 200,
        statusText: "OK",
        headers: {},
        config,
        request: { path: `/api/${method}` },
      };
    };
    const makeClient = (token: string) =>
      new WebClient(token, {
        adapter: transport as never,
        logLevel: WebLogLevel.ERROR,
        retryConfig: { retries: 0 },
      });
    (
      adapter as unknown as { workspaces: { makeClient: unknown } }
    ).workspaces.makeClient = makeClient;
    (adapter as unknown as { store: { client: unknown } }).store.client =
      makeClient("xoxb-store");
    return { adapter, calls };
  }

  class RecordingAgent extends AbstractAgent {
    static seen: unknown[][] = [];
    run(input: { messages: unknown[] }) {
      RecordingAgent.seen.push([...input.messages]);
      return EMPTY;
    }
  }

  afterEach(() => {
    RecordingAgent.seen = [];
    vi.restoreAllMocks();
  });

  it("reads history without sending a non-ts thread scope to Slack and logs no warning", async () => {
    const warn = vi.spyOn(console, "warn");
    const { adapter, calls } = wiredAdapter();
    const channel = createChannel({
      identifyUser: "platform",
      adapters: [adapter],
      agent: () => new RecordingAgent(),
    });
    channel.onMention(async () => {});
    await channel.ɵruntime.start();
    try {
      const address: ConversationAddress = {
        platform: "slack",
        teamId: "T1",
        channel: "C1",
      };
      const thread = await channel.thread(address);
      await thread.runAgent({ prompt: "status report" });
      await settle();

      // No Web API request ever carries a thread ts that is not a Slack ts.
      for (const c of calls) {
        for (const field of ["ts", "thread_ts"] as const) {
          if (c.params[field] !== undefined) {
            expect(c.params[field], `${c.method}.${field}`).toMatch(
              /^\d+(\.\d+)?$/,
            );
          }
        }
      }
      expect(calls.map((c) => c.method)).not.toContain("conversations.replies");
      // The agent ran with a valid (empty) history plus the prompt.
      expect(RecordingAgent.seen).toHaveLength(1);
      expect(RecordingAgent.seen[0]).toEqual([
        expect.objectContaining({ role: "user", content: "status report" }),
      ]);
      // The ownership lookup for that key on a fresh process (no cached
      // participation) makes no bogus call either.
      const key = (await adapter.targetFor(address)).conversationKey;
      const fresh = wiredAdapter();
      const store = (
        fresh.adapter as unknown as {
          store: { has(k: unknown): Promise<boolean> };
        }
      ).store;
      await expect(store.has(parseConversationKey(key))).resolves.toBe(false);
      expect(fresh.calls).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      await channel.ɵruntime.stop();
    }
  });
});

/**
 * A channel-thread address carries no recipient user, and `chat.startStream`
 * in a channel requires `recipient_user_id`. A recipient-less run must not
 * attempt a native stream (Slack would reject it) and must not mark the
 * workspace's native streaming as failed, so later turns keep streaming
 * natively. Real WebClients; only the HTTP request is stubbed.
 */
describe("recipient-less channel targets do not degrade native streaming", () => {
  interface Sent {
    method: string;
    body: Record<string, unknown>;
  }

  class TextAgent extends AbstractAgent {
    run(input: { threadId: string; runId: string }) {
      const { threadId, runId } = input;
      return of(
        { type: EventType.RUN_STARTED, threadId, runId },
        {
          type: EventType.TEXT_MESSAGE_START,
          messageId: "m1",
          role: "assistant",
        },
        { type: EventType.TEXT_MESSAGE_CONTENT, messageId: "m1", delta: "hi" },
        { type: EventType.TEXT_MESSAGE_END, messageId: "m1" },
        { type: EventType.RUN_FINISHED, threadId, runId },
      ) as never;
    }
  }

  /** Answers like Slack: a channel stream without a recipient is rejected. */
  function stubSlack(): Sent[] {
    const sent: Sent[] = [];
    vi.spyOn(
      WebClient.prototype as unknown as {
        makeRequest: (...args: unknown[]) => Promise<unknown>;
      },
      "makeRequest",
    ).mockImplementation(async (url: unknown, body: unknown) => {
      const method = String(url).replace(/^.*\/api\//, "");
      const b = (body ?? {}) as Record<string, unknown>;
      sent.push({ method, body: b });
      let data: Record<string, unknown> = {
        ok: true,
        ts: "9.0001",
        channel: b.channel,
      };
      if (method === "auth.test") {
        data = { ok: true, user_id: "UB1", bot_id: "BB1", team_id: "T1" };
      } else if (
        method === "conversations.replies" ||
        method === "conversations.history"
      ) {
        data = { ok: true, messages: [] };
      } else if (
        method === "chat.startStream" &&
        !String(b.channel).startsWith("D") &&
        !b.recipient_user_id
      ) {
        data = { ok: false, error: "invalid_arguments" };
      }
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        request: { path: `/api/${method}` },
        data,
      };
    });
    return sent;
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const address: ConversationAddress = {
    platform: "slack",
    teamId: "T1",
    channel: "C1",
    threadTs: "4.000001",
  };

  async function exercise(
    adapter: ReturnType<typeof slack>,
    sent: Sent[],
  ): Promise<void> {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const channel = createChannel({
      identifyUser: "platform",
      adapters: [adapter],
      agent: () => new TextAgent(),
    });
    channel.onMention(async ({ thread }) => {
      await thread.runAgent();
    });
    await channel.ɵruntime.start();
    try {
      const thread = await channel.thread(address);
      await thread.runAgent({ prompt: "status report" });
      await thread.stream("second update");
      await settle();

      const starts = () => sent.filter((s) => s.method === "chat.startStream");
      // The recipient-less target never tried a native stream...
      expect(starts()).toEqual([]);
      // ...and still delivered both replies through the legacy path.
      expect(
        sent.filter(
          (s) =>
            s.method === "chat.postMessage" &&
            s.body.channel === "C1" &&
            s.body.thread_ts === "4.000001",
        ),
      ).toHaveLength(2);

      // A normal mention turn in the same workspace still streams natively.
      const res = await adapter.handler!(signedRequest(mention("T1", "EvR1")));
      expect(res.status).toBe(200);
      await settle();
      expect(starts()).toHaveLength(1);
      expect(starts()[0]!.body).toMatchObject({
        channel: "C1",
        thread_ts: "5.000001",
        recipient_user_id: "U1",
        recipient_team_id: "T1",
      });
    } finally {
      await channel.ɵruntime.stop();
    }
  }

  it("multi-workspace: a channel.thread run uses the legacy path and later turns stream natively", async () => {
    const sent = stubSlack();
    const adapter = slack({
      ingress: "handler",
      signingSecret: SECRET,
      authorize: async ({ teamId }) => INSTALLATIONS[teamId ?? ""] ?? null,
      assistant: false,
      logLevel: LogLevel.ERROR,
    });
    await exercise(adapter, sent);
  });

  it("single token: a channel.thread run uses the legacy path and later turns stream natively", async () => {
    const sent = stubSlack();
    const adapter = slack({
      ingress: "handler",
      signingSecret: SECRET,
      botToken: "xoxb-T1",
      assistant: false,
      logLevel: LogLevel.ERROR,
    });
    await exercise(adapter, sent);
  });
});
