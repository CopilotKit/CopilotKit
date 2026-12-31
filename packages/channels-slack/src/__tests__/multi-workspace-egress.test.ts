import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { inspect } from "node:util";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LogLevel } from "@slack/bolt";
import { WebClient } from "@slack/web-api";
import { NotReachableError } from "@copilotkit/channels-core";
import { Modal, TextInput } from "@copilotkit/channels-ui";
import { slack } from "../adapter.js";
import type { MessageRef } from "@copilotkit/channels-core";
import { SlackConversationStore } from "../conversation-store.js";
import type { SlackAuthorize } from "../workspaces.js";
import type { ConversationKey } from "../types.js";

const FILE_URL = "https://files.slack.com/files-pri/T2-F1/note.txt";

function makeClient(messages: unknown[]) {
  return {
    conversations: {
      replies: vi.fn(async () => ({ ok: true, messages })),
      history: vi.fn(async () => ({ ok: true, messages })),
    },
  };
}

const makeAgent = () => ({ messages: [], threadId: "" }) as never;

describe("multi-workspace egress", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("file download uses the target workspace's token", async () => {
    const t2Client = makeClient([
      {
        ts: "100.0",
        user: "UHUMAN",
        text: "see file",
        subtype: "file_share",
        files: [
          {
            id: "F1",
            name: "note.txt",
            mimetype: "text/plain",
            url_private: FILE_URL,
            size: 5,
          },
        ],
      },
    ]);
    const fetchMock = vi.fn(
      async () =>
        new Response("hello", {
          status: 200,
          headers: { "content-type": "text/plain" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const store = new SlackConversationStore({
      client: makeClient([]) as never,
      botUserId: "UDEFAULT",
      botToken: "xoxb-default",
      credentialsFor: async (key: ConversationKey) => {
        expect(key.teamId).toBe("T2");
        return {
          client: t2Client as never,
          botToken: "xoxb-T2",
          botUserId: "UBOT2",
        };
      },
    });

    await store.getOrCreate(
      { channelId: "C1", scope: "100.0", teamId: "T2" },
      { channel: "C1", threadTs: "100.0" },
      makeAgent,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      { headers: Record<string, string> },
    ];
    expect(url).toBe(FILE_URL);
    expect(init.headers.Authorization === "Bearer xoxb-T2").toBe(true);
  });

  it("history is read with the target workspace's client", async () => {
    const defaultClient = makeClient([]);
    const t2Client = makeClient([{ ts: "100.0", user: "UHUMAN", text: "hi" }]);
    const store = new SlackConversationStore({
      client: defaultClient as never,
      botUserId: "UDEFAULT",
      botToken: "xoxb-default",
      credentialsFor: async () => ({
        client: t2Client as never,
        botToken: "xoxb-T2",
        botUserId: "UBOT2",
      }),
    });
    const session = await store.getOrCreate(
      { channelId: "C1", scope: "100.0", teamId: "T2" },
      { channel: "C1", threadTs: "100.0" },
      makeAgent,
    );
    expect(t2Client.conversations.replies).toHaveBeenCalledTimes(1);
    expect(defaultClient.conversations.replies).not.toHaveBeenCalled();
    expect(session.threadId).toMatch(/^slack-T2-C1-100\.0-/);
  });

  it("propagates credentialsFor failures from getOrCreate but not has()", async () => {
    const store = new SlackConversationStore({
      client: makeClient([]) as never,
      botUserId: "UDEFAULT",
      botToken: "xoxb-default",
      credentialsFor: async () => {
        throw new Error("workspace not installed");
      },
    });
    const key = { channelId: "C1", scope: "100.0", teamId: "T9" };
    await expect(
      store.getOrCreate(key, { channel: "C1", threadTs: "100.0" }, makeAgent),
    ).rejects.toThrow("workspace not installed");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(store.has(key)).resolves.toBe(false);
  });
});

const TOKENS: Record<string, string> = {
  T1: "xoxb-egress-t1",
  T2: "xoxb-egress-t2",
};

const installed: SlackAuthorize = async ({ teamId }) =>
  teamId && TOKENS[teamId]
    ? { botToken: TOKENS[teamId]!, botUserId: `UB-${teamId}` }
    : null;

interface Call {
  method: string;
  token: string;
}

/** A Web API stand-in that records which token each call was made with. */
function recordingClient(token: string, calls: Call[]) {
  const rec =
    <T>(method: string, result: T) =>
    async (..._args: unknown[]) => {
      calls.push({ method, token });
      return result;
    };
  return {
    chat: {
      postMessage: rec("chat.postMessage", { ok: true, ts: "7.1" }),
      update: rec("chat.update", { ok: true }),
      delete: rec("chat.delete", { ok: true }),
      startStream: rec("chat.startStream", { ok: true, ts: "8.1" }),
      appendStream: rec("chat.appendStream", { ok: true }),
      stopStream: rec("chat.stopStream", { ok: true }),
      postEphemeral: rec("chat.postEphemeral", { ok: true, message_ts: "9.1" }),
    },
    files: { uploadV2: rec("files.uploadV2", { ok: true }) },
    reactions: {
      add: rec("reactions.add", { ok: true }),
      remove: rec("reactions.remove", { ok: true }),
    },
    views: { open: rec("views.open", { ok: true }) },
    conversations: {
      replies: rec("conversations.replies", {
        ok: true,
        messages: [{ ts: "5.1", user: "UH", text: "hi" }],
      }),
    },
    users: {
      list: rec("users.list", {
        ok: true,
        members: [{ id: "UA", name: "alice" }],
      }),
      info: rec("users.info", { ok: true, user: { id: "UH", name: "h" } }),
    },
  };
}

function multiAdapter(authorize: SlackAuthorize = installed) {
  return slack({
    ingress: "handler",
    signingSecret: "test-signing-secret",
    authorize,
    assistant: false,
    logLevel: LogLevel.ERROR,
  });
}

type Internals = {
  client: unknown;
  workspaces: { makeClient: (token: string) => unknown };
};

const text = [{ type: "text", props: { value: "hi" } }] as never;

function signedRequest(raw: string): Request {
  const ts = Math.floor(Date.now() / 1000);
  const hash = createHmac("sha256", "test-signing-secret")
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

describe("multi-workspace egress through the adapter", () => {
  it("post, update, stream, delete, postFile, reactions, ephemeral, modal, getMessages and lookupUser each use the target workspace's token", async () => {
    const calls: Call[] = [];
    const adapter = multiAdapter();
    const internals = adapter as unknown as Internals;
    // A shared default client: any send that skips per-workspace routing
    // lands here and is recorded with the "default" token.
    internals.client = recordingClient("default", calls);
    internals.workspaces.makeClient = (token) => recordingClient(token, calls);

    const t2 = {
      channel: "C1",
      threadTs: "5.1",
      teamId: "T2",
      recipientUserId: "U1",
    };

    const ref = await adapter.post(t2, text);
    expect(ref).toMatchObject({ teamId: "T2" });
    await adapter.update(ref, text);
    const streamed = await adapter.stream(
      t2,
      (async function* () {
        yield "hello";
        await new Promise((r) => setTimeout(r, 0));
        yield " world";
      })(),
    );
    expect(streamed).toMatchObject({ teamId: "T2" });
    await adapter.stream(
      { channel: "D1", teamId: "T2" },
      (async function* () {
        yield "flat";
      })(),
    );
    await adapter.delete(ref);
    expect(
      await adapter.postFile(t2, {
        bytes: new Uint8Array([1]),
        filename: "a.txt",
      }),
    ).toEqual({ ok: true });
    const msg: MessageRef = { id: "5.1" };
    expect(await adapter.addReaction(t2, msg, "eyes" as never)).toEqual({
      ok: true,
    });
    expect(await adapter.removeReaction(t2, msg, "eyes" as never)).toEqual({
      ok: true,
    });
    const eph = await adapter.postEphemeral(t2, "U1", text, {
      fallbackToDM: false,
    });
    expect(eph).toMatchObject({ ok: true, ref: { teamId: "T2" } });
    expect(
      await adapter.openModal(t2, "trigger-1", [
        Modal({
          callbackId: "cb",
          title: "Title",
          children: [TextInput({ id: "note", label: "Note" })],
        }),
      ] as never),
    ).toEqual({ ok: true });
    const messages = await adapter.getMessages(t2);
    expect(messages).toHaveLength(1);
    expect(await adapter.lookupUser({ query: "alice", target: t2 })).toEqual(
      expect.objectContaining({ id: "UA" }),
    );

    expect(new Set(calls.map((c) => c.method))).toEqual(
      new Set([
        "chat.postMessage",
        "chat.update",
        "chat.startStream",
        "chat.appendStream",
        "chat.stopStream",
        "chat.delete",
        "files.uploadV2",
        "reactions.add",
        "reactions.remove",
        "chat.postEphemeral",
        "views.open",
        "conversations.replies",
        "users.info",
        "users.list",
      ]),
    );
    expect(calls.filter((c) => c.token !== TOKENS.T2)).toEqual([]);

    // The other workspace sends with its own token.
    calls.length = 0;
    await adapter.post({ channel: "C1", teamId: "T1" }, text);
    expect(calls).toEqual([{ method: "chat.postMessage", token: TOKENS.T1 }]);

    // No workspace to send to: not reachable, and nothing is sent.
    calls.length = 0;
    await expect(adapter.post({ channel: "C1" }, text)).rejects.toBeInstanceOf(
      NotReachableError,
    );
    expect(await adapter.lookupUser({ query: "alice" })).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("no token appears in a thrown error's message", async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(req.headers.authorization ?? "");
      req.resume();
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: false, error: "token_revoked" }));
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const { port } = server.address() as AddressInfo;
      let revoked = false;
      const adapter = multiAdapter(async (source) =>
        revoked ? null : installed(source),
      );
      const internals = adapter as unknown as Internals;
      internals.client = recordingClient("default", []);
      internals.workspaces.makeClient = (token) =>
        new WebClient(token, {
          slackApiUrl: `http://127.0.0.1:${port}/api/`,
          retryConfig: { retries: 0 },
          logLevel: LogLevel.ERROR,
        });
      const t2 = { channel: "C1", threadTs: "5.1", teamId: "T2" };

      const err = await adapter.post(t2, text).then(
        () => undefined,
        (e: unknown) => e as Error,
      );
      expect(err).toBeInstanceOf(Error);
      expect(err!.message).toContain("token_revoked");
      expect(seen).toEqual([`Bearer ${TOKENS.T2}`]);

      const failed = await adapter.postEphemeral(t2, "U1", text, {
        fallbackToDM: false,
      });
      expect(failed).toMatchObject({ ok: false });

      // Revoked and uninstalled: the next send fails before any request.
      revoked = true;
      const notInstalled = await adapter.delete({ id: "7.1", ...t2 }).then(
        () => undefined,
        (e: unknown) => e as Error,
      );
      expect(notInstalled?.name).toBe("NotInstalledError");

      for (const message of [
        err!.message,
        String(err),
        (failed as { error?: string }).error ?? "",
        notInstalled!.message,
      ]) {
        for (const token of Object.values(TOKENS)) {
          expect(message.includes(token)).toBe(false);
        }
        expect(message).not.toMatch(/xox[a-z]-/);
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

const noop = async () => {};

describe("Enterprise Grid workspaces", () => {
  it("history reads authorize with the conversation's enterprise id and share the send client", async () => {
    const authorize = vi.fn<SlackAuthorize>(async ({ teamId, enterpriseId }) =>
      teamId === "T1" && enterpriseId === "E1"
        ? { botToken: "xoxb-grid-t1", botUserId: "UB-T1" }
        : null,
    );
    const adapter = multiAdapter(authorize);
    const internals = adapter as unknown as Internals;
    const calls: Call[] = [];
    internals.client = recordingClient("default", calls);
    const made: string[] = [];
    internals.workspaces.makeClient = (token) => {
      made.push(token);
      return recordingClient(token, calls);
    };
    const target = {
      channel: "C1",
      threadTs: "5.1",
      teamId: "T1",
      enterpriseId: "E1",
    };

    await adapter.post(target, text);
    await adapter.conversationStore.getOrCreate(
      "T1:C1::5.1",
      target as never,
      makeAgent,
    );

    expect(authorize).toHaveBeenCalled();
    for (const [source] of authorize.mock.calls) {
      expect(source).toMatchObject({ teamId: "T1", enterpriseId: "E1" });
    }
    expect(made).toEqual(["xoxb-grid-t1"]);
    expect(calls).toEqual([
      { method: "chat.postMessage", token: "xoxb-grid-t1" },
      { method: "conversations.replies", token: "xoxb-grid-t1" },
    ]);
  });

  it("an org-wide install serves an inbound turn and its reply", async () => {
    const ORG = { botToken: "xoxb-org-e1", botUserId: "UB-ORG" };
    const authorize = vi.fn<SlackAuthorize>(async (source) =>
      source.enterpriseId === "E1" && source.isEnterpriseInstall ? ORG : null,
    );
    const adapter = multiAdapter(authorize);
    const internals = adapter as unknown as Internals;
    const calls: Call[] = [];
    internals.client = recordingClient("default", calls);
    internals.workspaces.makeClient = (token) => recordingClient(token, calls);

    const turns: Array<{ replyTarget: unknown }> = [];
    await adapter.start({
      onTurn: async (turn) => {
        turns.push(turn);
      },
      onInteraction: noop,
      onWelcome: noop,
      onCommand: noop,
      onThreadStarted: noop,
      onReaction: noop,
      onModalSubmit: noop,
      onModalClose: noop,
    });
    try {
      const raw = JSON.stringify({
        type: "event_callback",
        team_id: "T1",
        enterprise_id: "E1",
        is_enterprise_install: true,
        api_app_id: "A1",
        event_id: "EvOrg1",
        event_time: 1,
        authorizations: [
          {
            is_bot: true,
            user_id: ORG.botUserId,
            team_id: "T1",
            enterprise_id: "E1",
            is_enterprise_install: true,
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
      const res = await adapter.handler!(signedRequest(raw));
      expect(res.status).toBe(200);
      for (let i = 0; i < 20 && turns.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 0));
      }
      expect(turns).toHaveLength(1);
      expect(turns[0]!.replyTarget).toMatchObject({
        teamId: "T1",
        enterpriseId: "E1",
        isEnterpriseInstall: true,
      });

      calls.length = 0;
      await adapter.post(turns[0]!.replyTarget as never, text);
      expect(calls).toEqual([
        { method: "chat.postMessage", token: ORG.botToken },
      ]);
      expect(authorize).toHaveBeenCalledWith(
        expect.objectContaining({
          teamId: "T1",
          enterpriseId: "E1",
          isEnterpriseInstall: true,
        }),
      );
    } finally {
      await adapter.stop?.();
    }
  });
});

/** A network-level WebClient error still carrying the request's headers. */
function leakyError(): Error {
  return Object.assign(new Error("A request error occurred: socket hang up"), {
    code: "slack_webapi_request_error",
    original: {
      message: "socket hang up",
      config: { headers: { Authorization: "Bearer xoxb-leak-123" } },
      request: { _header: "Authorization: Bearer xoxb-leak-123" },
    },
  });
}

function logged(spies: Array<{ mock: { calls: unknown[][] } }>): string {
  return spies
    .flatMap((s) => s.mock.calls.flat())
    .map((arg) => inspect(arg, { depth: Infinity }))
    .join("\n");
}

describe("Slack errors in logs", () => {
  it("a failing history fetch or ownership lookup logs no token", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // An earlier test leaves console.warn spied; count only this test's calls.
    warn.mockClear();
    error.mockClear();
    try {
      const failing = {
        conversations: {
          replies: vi.fn(async () => {
            throw leakyError();
          }),
          history: vi.fn(async () => {
            throw leakyError();
          }),
        },
      };
      const store = new SlackConversationStore({
        client: failing as never,
        botUserId: "UB",
        botToken: "xoxb-leak-123",
      });
      await store.getOrCreate(
        { channelId: "C1", scope: "100.0" },
        { channel: "C1", threadTs: "100.0" },
        makeAgent,
      );
      await store.getOrCreate(
        { channelId: "D1", scope: "dm" },
        { channel: "D1" },
        makeAgent,
      );
      expect(await store.has({ channelId: "C2", scope: "200.0" })).toBe(false);

      expect(warn).toHaveBeenCalledTimes(3);
      const out = logged([warn, error]);
      expect(out).toContain("slack_webapi_request_error");
      expect(out).not.toContain("xox");
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it("a failing reacted-thread lookup logs no token", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    warn.mockClear();
    try {
      const adapter = multiAdapter();
      const internals = adapter as unknown as Internals;
      internals.workspaces.makeClient = () => ({
        conversations: {
          replies: async () => {
            throw leakyError();
          },
        },
      });
      await (
        adapter as unknown as {
          recordReactedThread: (ref: unknown) => Promise<void>;
        }
      ).recordReactedThread({ id: "5.1", channel: "C1", teamId: "T1" });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(logged([warn])).not.toContain("xox");
    } finally {
      warn.mockRestore();
    }
  });
});

describe("per-workspace clients carry the workspace's team id", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("an org-wide install's post, lookupUser and openDirect send team_id like Bolt's own per-event client", async () => {
    const ORG = { botToken: "xoxb-org-e1", botUserId: "UB-ORG" };
    const adapter = multiAdapter(async (source) =>
      source.enterpriseId === "E1" && source.isEnterpriseInstall ? ORG : null,
    );
    (adapter as unknown as Internals).client = recordingClient("default", []);
    const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
    // Below the team_id injection of `apiCall`, above any network access.
    vi.spyOn(
      WebClient.prototype as unknown as {
        makeRequest: (...args: unknown[]) => Promise<unknown>;
      },
      "makeRequest",
    ).mockImplementation(async (url: unknown, body: unknown) => {
      sent.push({ url: String(url), body: body as Record<string, unknown> });
      return {
        status: 200,
        headers: { "content-type": "application/json" },
        request: { path: "" },
        data: {
          ok: true,
          ts: "7.1",
          channel: { id: "D9" },
          members: [{ id: "UA", name: "alice" }],
        },
      };
    });
    const target = {
      channel: "C1",
      threadTs: "5.1",
      teamId: "T1",
      enterpriseId: "E1",
      isEnterpriseInstall: true,
    };

    await adapter.post(target, text);
    expect(await adapter.lookupUser({ query: "alice", target })).toEqual(
      expect.objectContaining({ id: "UA" }),
    );
    expect(
      await adapter.openDirect({
        platform: "slack",
        teamId: "T1",
        enterpriseId: "E1",
        isEnterpriseInstall: true,
        userId: "U1",
      } as never),
    ).toMatchObject({ channel: "D9" });

    expect(sent.map((s) => s.url.replace(/^.*\/api\//, ""))).toEqual([
      "chat.postMessage",
      "users.list",
      "conversations.open",
    ]);
    for (const { body } of sent) expect(body.team_id).toBe("T1");
  });
});
