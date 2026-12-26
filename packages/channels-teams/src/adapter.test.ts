import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Activity, ActivityTypes } from "@microsoft/agents-activity";
import type { TurnContext } from "@microsoft/agents-hosting";
import { TeamsAdapter } from "./adapter.js";
import type { FileDeliveryConfig } from "./download-files.js";

/**
 * Regression coverage for the card-interaction auth fix.
 *
 * Adaptive Card `Action.Submit` clicks used to be handled on the inbound turn
 * context, whose connector client the M365 SDK builds with an anonymous
 * identity, so editing the card in place (`updateActivity`) was rejected 401
 * on real Teams. Credentialed interactions must instead run on the same
 * app-id-authenticated proactive (`continueConversation`) context as ordinary
 * replies. In the anonymous local Playground (no app id) the inbound context is
 * the only one available and is used directly.
 */
function cardClickContext(): TurnContext {
  const activity = {
    type: ActivityTypes.Message,
    value: { ckActionId: "ck:abc123", value: { confirmed: true } },
    conversation: { id: "conv-1" },
    from: { id: "user-1", name: "Tester" },
    replyToId: "card-activity-1",
    getConversationReference: () => ({
      conversation: { id: "conv-1" },
      serviceUrl: "https://smba.trafficmanager.net/amer/",
    }),
  };
  return { activity } as unknown as TurnContext;
}

function mockSink() {
  return {
    onTurn: vi.fn().mockResolvedValue(undefined),
    onCommand: vi.fn().mockResolvedValue(undefined),
    onInteraction: vi.fn().mockResolvedValue(undefined),
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("TeamsAdapter file-limit configuration", () => {
  describe.each([
    "maxBytesPerFile",
    "maxFiles",
    "maxBytesPerMessage",
    "downloadTimeoutMs",
    "maxDownloadTimeMs",
  ] as const)("files.%s", (option) => {
    it.each([Infinity, -Infinity, NaN, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
      "rejects %s at construction with the option name",
      (value) => {
        expect(() => new TeamsAdapter({ files: { [option]: value } })).toThrow(
          `files.${option} must be a nonnegative safe integer`,
        );
      },
    );
  });
});

describe("TeamsAdapter card interactions", () => {
  let prevClientId: string | undefined;
  beforeEach(() => {
    prevClientId = process.env.clientId;
    delete process.env.clientId;
  });
  afterEach(() => {
    if (prevClientId !== undefined) process.env.clientId = prevClientId;
  });

  it("routes the interaction through the authenticated proactive context when credentialed", async () => {
    const adapter = new TeamsAdapter({ clientId: "app-123" });
    const proactiveCtx = { id: "proactive" } as unknown as TurnContext;
    const continueConversation = vi.fn(
      async (
        _appId: string,
        _ref: unknown,
        cb: (c: TurnContext) => unknown,
      ) => {
        await cb(proactiveCtx);
      },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (adapter as any).cloud = { continueConversation };
    const sink = mockSink();
    const inbound = cardClickContext();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (adapter as any).handleActivity(inbound, sink);
    await flush(); // the interaction runs on a detached proactive context

    expect(continueConversation).toHaveBeenCalledWith(
      "app-123",
      expect.anything(),
      expect.any(Function),
    );
    expect(sink.onInteraction).toHaveBeenCalledTimes(1);
    const evt = sink.onInteraction.mock.calls[0]![0];
    expect(evt.id).toBe("ck:abc123");
    expect(evt.value).toEqual({ confirmed: true });
    // The reply/edit context must be the proactive one, NOT the (anonymous)
    // inbound click context. That was the 401 bug.
    expect(evt.replyTarget.context).toBe(proactiveCtx);
    expect(evt.messageRef.context).toBe(proactiveCtx);
    expect(evt.messageRef.id).toBe("card-activity-1");
  });

  it("uses the inbound context for interactions in anonymous mode (no app id)", async () => {
    const adapter = new TeamsAdapter({});
    const continueConversation = vi.fn();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (adapter as any).cloud = { continueConversation };
    const sink = mockSink();
    const inbound = cardClickContext();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (adapter as any).handleActivity(inbound, sink);
    await flush();

    expect(continueConversation).not.toHaveBeenCalled();
    expect(sink.onInteraction).toHaveBeenCalledTimes(1);
    const evt = sink.onInteraction.mock.calls[0]![0];
    expect(evt.replyTarget.context).toBe(inbound);
    expect(evt.messageRef.context).toBe(inbound);
  });
});

/** A plain inbound message activity carrying optional file attachments. */
function messageContext(
  text: string,
  attachments?: Array<Record<string, unknown>>,
): TurnContext {
  const activity = {
    type: ActivityTypes.Message,
    text,
    attachments,
    id: "event-1",
    timestamp: new Date("2026-07-31T12:00:00.000Z"),
    conversation: { id: "conv-1", tenantId: "tenant-1" },
    from: { id: "user-1", name: "Sam", role: "user" },
    removeRecipientMention: () => text,
    getConversationReference: () => ({
      conversation: { id: "conv-1" },
      serviceUrl: "https://smba.trafficmanager.net/amer/",
    }),
  };
  return { activity } as unknown as TurnContext;
}

describe("TeamsAdapter inbound files", () => {
  const prevClientId = process.env.clientId;
  beforeEach(() => delete process.env.clientId);
  afterEach(() => {
    if (prevClientId !== undefined) process.env.clientId = prevClientId;
  });

  it("starts fresh file, byte, and time budgets for each message after construction", async () => {
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    try {
      const adapter = new TeamsAdapter({
        files: {
          maxFiles: 1,
          maxBytesPerFile: 3,
          maxBytesPerMessage: 3,
          downloadTimeoutMs: 10,
          maxDownloadTimeMs: 10,
        },
      });
      const sink = mockSink();
      const handler = adapter as unknown as {
        handleActivity(
          context: TurnContext,
          ingress: ReturnType<typeof mockSink>,
        ): Promise<void>;
      };
      for (const payload of ["one", "two"]) {
        now += 100; // Exceeds both the construction time and the previous message's deadline.
        await handler.handleActivity(
          messageContext("hi", [
            {
              contentType: "text/plain",
              name: "file.txt",
              contentUrl: `data:text/plain,${payload}`,
            },
          ]),
          sink,
        );
        await flush();
        expect(sink.onTurn.mock.calls.at(-1)![0].contentParts).toContainEqual({
          type: "text",
          text: expect.stringContaining(payload),
        });
      }
      expect(sink.onTurn).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("delivers an uploaded CSV to the agent as a content part on the turn", async () => {
    const adapter = new TeamsAdapter({});
    const sink = mockSink();
    const csv = Buffer.from("month,sev1\nJan,3\nFeb,5\n").toString("base64");
    const ctx = messageContext("chart this", [
      {
        contentType: "text/csv",
        name: "incidents.csv",
        contentUrl: `data:text/csv;base64,${csv}`,
      },
    ]);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (adapter as any).handleActivity(ctx, sink);
    await flush();

    expect(sink.onTurn).toHaveBeenCalledTimes(1);
    const turn = sink.onTurn.mock.calls[0]![0];
    expect(turn.userText).toBe("chart this");
    expect(turn.actor).toEqual({
      id: "user-1",
      kind: "human",
      name: "Sam",
    });
    expect(turn.identityContext).toEqual(
      expect.objectContaining({
        tenant: { id: "tenant-1" },
        conversation: { id: "conv-1", kind: "conversation" },
        trigger: "message",
        event: {
          id: "event-1",
          occurredAt: "2026-07-31T12:00:00.000Z",
        },
      }),
    );
    expect(turn.contentParts).toBeDefined();
    // Leads with the user's text, then the decoded CSV as a text part.
    expect(turn.contentParts[0]).toEqual({ type: "text", text: "chart this" });
    const csvPart = turn.contentParts[1] as { type: string; text: string };
    expect(csvPart.type).toBe("text");
    expect(csvPart.text).toContain("month,sev1");
  });

  it.each([
    {
      files: { maxFiles: 1 },
      url: "https://attacker.example/file",
      reason: "file limit",
    },
    {
      files: { maxBytesPerMessage: 3 },
      url: "data:application/octet-stream,abc",
      reason: "byte cap",
    },
  ])(
    "shares the $reason with Graph fallback",
    async ({ files, url, reason }) => {
      const adapter = new TeamsAdapter({
        clientId: "app",
        clientSecret: "secret",
        tenantId: "tenant",
        files: files as FileDeliveryConfig,
      });
      const fetchSpy = vi.fn(() => {
        throw new Error("Graph must not run after budget exhaustion");
      });
      vi.stubGlobal("fetch", fetchSpy);
      const ctx = messageContext("hi", [
        { contentType: "application/octet-stream", contentUrl: url },
      ]);
      Object.assign(ctx.activity.conversation!, {
        conversationType: "channel",
      });
      Object.assign(ctx.activity, {
        channelData: {
          team: { aadGroupId: "team" },
          teamsChannelId: "channel",
        },
      });
      try {
        const collect = adapter as unknown as {
          collectInboundFileParts(
            activity: TurnContext["activity"],
          ): Promise<{ parts: unknown[]; notes: string[] }>;
        };
        const result = await collect.collectInboundFileParts(ctx.activity);
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(result.parts).toEqual([]);
        expect(result.notes.join(" ")).toContain(reason);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it.each([
    undefined,
    {
      maxFiles: 0,
      maxBytesPerFile: 0,
      maxBytesPerMessage: 0,
      downloadTimeoutMs: 0,
      maxDownloadTimeMs: 0,
    },
  ])("delivers text-only turns with file limits %j", async (files) => {
    const adapter = new TeamsAdapter({ files });
    const sink = mockSink();
    const ctx = messageContext("hi");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (adapter as any).handleActivity(ctx, sink);
    await flush();

    expect(sink.onTurn).toHaveBeenCalledTimes(1);
    const turn = sink.onTurn.mock.calls[0]![0];
    expect(turn.userText).toBe("hi");
    expect(turn.contentParts).toBeUndefined();
  });
});

describe("TeamsAdapter.postFile", () => {
  it("sends a PNG as an inline image attachment via a data: URI", async () => {
    const adapter = new TeamsAdapter({});
    const sendActivity = vi.fn().mockResolvedValue({ id: "msg-9" });
    const target = {
      conversationKey: "conv-1",
      reference: {},
      context: { sendActivity } as unknown as TurnContext,
    };

    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const res = await adapter.postFile(target, {
      bytes,
      filename: "chart.png",
      title: "Chart",
      altText: "Sev counts",
    });

    expect(res).toEqual({ ok: true, fileId: "msg-9" });
    const sent = sendActivity.mock.calls[0]![0];
    const attachment = sent.attachments[0];
    expect(attachment.contentType).toBe("image/png");
    expect(attachment.contentUrl).toBe(
      `data:image/png;base64,${Buffer.from(bytes).toString("base64")}`,
    );
    expect(attachment.name).toBe("Sev counts");
  });

  it("returns an error result when there is no context to send on", async () => {
    const adapter = new TeamsAdapter({});
    const res = await adapter.postFile(
      { conversationKey: "conv-1", reference: {} },
      { bytes: new Uint8Array([1]), filename: "x.png" },
    );
    expect(res.ok).toBe(false);
    expect(res.error).toBeDefined();
  });
});

describe("TeamsAdapter typing heartbeat", () => {
  it("sends typing immediately, repeats on a timer, and stops when cleared", () => {
    vi.useFakeTimers();
    try {
      const adapter = new TeamsAdapter({});
      const sendActivity = vi.fn().mockResolvedValue({ id: "t" });
      const target = {
        conversationKey: "c",
        reference: {},
        context: { sendActivity } as unknown as TurnContext,
      };

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const stop = (adapter as any).startTypingHeartbeat(target) as () => void;
      expect(sendActivity).toHaveBeenCalledTimes(1); // immediate

      vi.advanceTimersByTime(3500 * 2);
      expect(sendActivity).toHaveBeenCalledTimes(3); // two more ticks

      stop();
      vi.advanceTimersByTime(3500 * 3);
      expect(sendActivity).toHaveBeenCalledTimes(3); // none after stop

      // It sends a typing activity, not text.
      expect(sendActivity.mock.calls[0]![0].type).toBe("typing");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("TeamsAdapter.postEphemeral", () => {
  it.each([
    ["a known participant", "u", { id: "u" }],
    ["a known participant's actor", { id: "u", kind: "human" }, { id: "u" }],
  ])(
    "replies privately to %s in a personal chat",
    async (_label, user, who) => {
      const adapter = new TeamsAdapter({});
      const ref = { id: "m1", conversationKey: "k" };
      vi.spyOn(adapter, "post").mockResolvedValue(ref as never);
      const target = {
        conversationKey: "k",
        reference: {
          conversation: { conversationType: "personal" },
          user: who,
        },
      };
      await expect(
        adapter.postEphemeral(target as never, user as never, []),
      ).resolves.toEqual({ ok: true, usedFallback: false, ref });
    },
  );

  it.each([
    ["someone else", "other", { id: "u" }],
    ["someone else's actor", { id: "other", kind: "human" }, { id: "u" }],
    ["a missing participant and actor id", { kind: "human" }, undefined],
    ["an empty participant and recipient id", "", { id: "" }],
    ["an unknown participant", "u", undefined],
    ["a participant without an id", "u", {}],
    ["an unknown participant's actor", { id: "u", kind: "human" }, undefined],
  ])("declines to reach %s in a personal chat", async (_label, user, who) => {
    const adapter = new TeamsAdapter({});
    const post = vi
      .spyOn(adapter, "post")
      .mockResolvedValue({ id: "m1", conversationKey: "k" });
    const target = {
      conversationKey: "k",
      reference: {
        conversation: { conversationType: "personal" },
        user: who,
      },
    };
    await expect(
      adapter.postEphemeral(target as never, user as never, []),
    ).resolves.toBeNull();
    expect(post).not.toHaveBeenCalled();
  });

  it.each(["groupChat", "channel"])("declines in a %s", async (type) => {
    const adapter = new TeamsAdapter({});
    const post = vi.spyOn(adapter, "post");
    const target = {
      conversationKey: "k",
      reference: { conversation: { conversationType: type } },
    };
    await expect(
      adapter.postEphemeral(target as never, "u", []),
    ).resolves.toBeNull();
    expect(post).not.toHaveBeenCalled();
  });
});

describe("TeamsAdapter.postEphemeral participant proof", () => {
  it("declines on an addressed personal chat, whose participant is unknown", async () => {
    const adapter = new TeamsAdapter({});
    const post = vi.spyOn(adapter, "post");
    const { target } = await adapter.targetFor({
      platform: "teams",
      tenantId: "tenant-1",
      serviceUrl: "https://smba.trafficmanager.net/amer/",
      conversationId: "a:alice-personal-chat",
      conversationType: "personal",
    });
    await expect(
      adapter.postEphemeral(target, "29:bob", []),
    ).resolves.toBeNull();
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    ["no participant", undefined],
    ["a participant without an id", {}],
  ])("declines in a personal chat with %s", async (_label, who) => {
    const adapter = new TeamsAdapter({});
    const post = vi.spyOn(adapter, "post");
    const target = {
      conversationKey: "k",
      reference: {
        conversation: { conversationType: "personal" },
        user: who,
      },
    };
    await expect(
      adapter.postEphemeral(target as never, "29:bob", []),
    ).resolves.toBeNull();
    expect(post).not.toHaveBeenCalled();
  });
});

describe("TeamsAdapter waitUntil", () => {
  let prevClientId: string | undefined;
  beforeEach(() => {
    prevClientId = process.env.clientId;
    delete process.env.clientId;
  });
  afterEach(() => {
    if (prevClientId !== undefined) process.env.clientId = prevClientId;
  });

  it("receives the detached run, settling only after it finished", async () => {
    const waitUntil = vi.fn<(work: Promise<unknown>) => void>();
    const adapter = new TeamsAdapter({
      clientId: "app-123",
      ingress: "handler",
      waitUntil,
    });
    const continueConversation = vi.fn(
      async (
        _appId: string,
        _ref: unknown,
        cb: (c: TurnContext) => unknown,
      ) => {
        await cb({ id: "proactive" } as unknown as TurnContext);
      },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (adapter as any).cloud = { continueConversation };
    let release!: () => void;
    const deferred = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sink = mockSink();
    sink.onInteraction.mockImplementation(() => deferred);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (adapter as any).handleActivity(cardClickContext(), sink);

    expect(waitUntil).toHaveBeenCalledTimes(1);
    let settled = false;
    void waitUntil.mock.calls[0]![0].then(() => {
      settled = true;
    });
    await flush();
    expect(sink.onInteraction).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    release();
    await vi.waitFor(() => expect(settled).toBe(true));
  });

  it("receives a raw platform event's handler", async () => {
    const waitUntil = vi.fn<(work: Promise<unknown>) => void>();
    const adapter = new TeamsAdapter({ ingress: "handler", waitUntil });
    let release!: () => void;
    const deferred = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sink = { ...mockSink(), onPlatformEvent: vi.fn(() => deferred) };
    const context = {
      activity: {
        type: ActivityTypes.ConversationUpdate,
        id: "a1",
        conversation: { id: "conv-1", tenantId: "t1" },
      },
    } as unknown as TurnContext;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (adapter as any).handleActivity(context, sink);

    expect(sink.onPlatformEvent).toHaveBeenCalledTimes(1);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    let settled = false;
    void waitUntil.mock.calls[0]![0].then(() => {
      settled = true;
    });
    await flush();
    expect(settled).toBe(false);
    release();
    await vi.waitFor(() => expect(settled).toBe(true));
  });

  it("waitUntil outside handler mode throws", () => {
    expect(() => new TeamsAdapter({ waitUntil: () => {} })).toThrow(
      'waitUntil requires ingress: "handler"',
    );
  });
});

describe("TeamsAdapter platform-event payload", () => {
  it("serializes a real SDK Activity with a public channelId (not _channelId)", async () => {
    const adapter = new TeamsAdapter({});
    const activity = Activity.fromObject({
      type: "installationUpdate",
      id: "evt-1",
      action: "add",
      channelId: "msteams",
      conversation: { id: "conv-1", tenantId: "tenant-1" },
      from: { id: "user-1" },
    });
    const onPlatformEvent = vi.fn().mockResolvedValue(undefined);
    const sink = { ...mockSink(), onPlatformEvent };

    await (adapter as any).handleActivity({ activity } as TurnContext, sink);

    expect(onPlatformEvent).toHaveBeenCalledTimes(1);
    const evt = onPlatformEvent.mock.calls[0]![0];
    expect(evt.workspace.id).toBe("tenant-1");
    expect(evt.payload.channelId).toBe("msteams");
    expect(evt.payload).not.toHaveProperty("_channelId");
    expect(evt.payload.action).toBe("add");
  });
});
