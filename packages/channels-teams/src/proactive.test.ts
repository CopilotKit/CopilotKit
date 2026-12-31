import { describe, it, expect, vi, afterEach } from "vitest";
import {
  CloudAdapter,
  ConnectorClient,
  CreateConversationOptionsBuilder,
  MsalTokenProvider,
} from "@microsoft/agents-hosting";
import type { TurnContext } from "@microsoft/agents-hosting";
import { ActivityTypes } from "@microsoft/agents-activity";
import {
  createChannel,
  MemoryStore,
  NotInstalledError,
  NotReachableError,
} from "@copilotkit/channels-core";
import type {
  Channel,
  ConversationAddress,
  StateStore,
} from "@copilotkit/channels-core";
import { teams } from "./adapter.js";
import type { TeamsAdapter } from "./adapter.js";

const APP_ID = "00000000-aaaa-bbbb-cccc-000000000123";
const SERVICE_URL = "https://smba.trafficmanager.net/amer/";

const active: Channel[] = [];

function agent() {
  // The agent is never run: these tests only post outside a turn.
  return { agentId: "unused" } as never;
}

function startChannel(adapter: TeamsAdapter, store: StateStore) {
  const channel = createChannel({
    identifyUser: "platform",
    adapters: [adapter],
    agent,
    store: { adapter: store },
  });
  active.push(channel);
  return channel;
}

/** An inbound message turn as the anonymous (in-turn) path sees it. */
function inboundContext(): TurnContext {
  const reference = {
    channelId: "msteams",
    serviceUrl: SERVICE_URL,
    conversation: {
      id: "19:abc@thread.tacv2",
      tenantId: "tenant-1",
      conversationType: "channel",
      isGroup: true,
    },
    activityId: "activity-9",
  };
  const activity = {
    type: ActivityTypes.Message,
    id: "activity-9",
    text: "hi",
    conversation: reference.conversation,
    from: { id: "user-1", name: "Tester" },
    getConversationReference: () => reference,
    removeRecipientMention: () => "hi",
  };
  return {
    activity,
    sendActivity: vi.fn().mockResolvedValue({ id: "sent" }),
  } as unknown as TurnContext;
}

async function captureAddress(): Promise<{
  address: ConversationAddress;
  store: StateStore;
}> {
  const store = new MemoryStore();
  const first = teams({ ingress: "handler" });
  const channel = startChannel(first, store);
  let address: ConversationAddress | undefined;
  channel.onMessage(async ({ thread }) => {
    address = thread.address;
  });
  await channel.ɵruntime.start();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await (first as any).handleActivity(inboundContext(), (first as any).sink);
  await vi.waitFor(() => expect(address).toBeDefined());
  return { address: address!, store };
}

describe("Teams thread(address)", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    while (active.length > 0) await active.pop()!.ɵruntime.stop();
  });

  it("thread(address).post sends via continueConversation after a restart", async () => {
    const { address, store } = await captureAddress();
    expect(address).toMatchObject({
      platform: "teams",
      tenantId: "tenant-1",
      serviceUrl: SERVICE_URL,
      conversationId: "19:abc@thread.tacv2",
      conversationType: "channel",
      replyToId: "activity-9",
    });
    await active.pop()!.ɵruntime.stop();

    const sendActivity = vi.fn().mockResolvedValue({ id: "m-1" });
    const continueConversation = vi
      .spyOn(CloudAdapter.prototype, "continueConversation")
      .mockImplementation(async (_appId, _ref, logic) => {
        await logic({ sendActivity } as unknown as TurnContext);
      });

    const second = teams({
      ingress: "handler",
      clientId: APP_ID,
      clientSecret: "local-secret",
      tenantId: "tenant-1",
    });
    const channel = startChannel(second, store);
    await channel.ɵruntime.start();

    const thread = await channel.thread(address);
    await thread.post("hello after restart");

    expect(continueConversation).toHaveBeenCalledTimes(1);
    const ref = continueConversation.mock.calls[0]![1] as {
      serviceUrl: string;
      conversation: { id: string };
    };
    expect(continueConversation.mock.calls[0]![0]).toBe(APP_ID);
    expect(ref.serviceUrl).toBe(SERVICE_URL);
    expect(ref.conversation.id).toBe("19:abc@thread.tacv2");
    expect(sendActivity).toHaveBeenCalledWith("hello after restart");
  });

  it("thread(address) with a serviceUrl outside allowedServiceUrls rejects before any token request", async () => {
    const getAccessToken = vi
      .spyOn(MsalTokenProvider.prototype, "getAccessToken")
      .mockResolvedValue("FAKE-BOT-APP-TOKEN");
    const continueConversation = vi.spyOn(
      CloudAdapter.prototype,
      "continueConversation",
    );
    const adapter = teams({
      ingress: "handler",
      clientId: APP_ID,
      clientSecret: "local-secret",
      tenantId: "tenant-1",
    });
    const targetFor = vi.spyOn(adapter, "targetFor");
    const channel = startChannel(adapter, new MemoryStore());
    await channel.ɵruntime.start();

    await expect(
      channel.thread({
        platform: "teams",
        tenantId: "tenant-1",
        serviceUrl: "https://evil.example.com/",
        conversationId: "19:abc@thread.tacv2",
        conversationType: "channel",
      }),
    ).rejects.toBeInstanceOf(NotReachableError);
    expect(targetFor).toHaveBeenCalledTimes(1);

    await expect(
      channel.thread({
        platform: "teams",
        tenantId: "tenant-1",
        serviceUrl: SERVICE_URL,
        conversationId: "19:abc@thread.tacv2",
        conversationType: "channel",
      }),
    ).resolves.toBeDefined();
    expect(targetFor).toHaveBeenCalledTimes(2);

    expect(getAccessToken).not.toHaveBeenCalled();
    expect(continueConversation).not.toHaveBeenCalled();
  });
});

describe("Teams openDirect", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    while (active.length > 0) await active.pop()!.ɵruntime.stop();
  });

  async function startWithCredentials() {
    const adapter = teams({
      ingress: "handler",
      clientId: APP_ID,
      clientSecret: "local-secret",
      tenantId: "tenant-1",
    });
    const channel = startChannel(adapter, new MemoryStore());
    await channel.ɵruntime.start();
    return channel;
  }

  const input = {
    platform: "teams",
    tenantId: "tenant-1",
    userId: "29:user-1",
    serviceUrl: SERVICE_URL,
  } as const;

  it("openDirect for a user without the app installed rejects with NotReachableError", async () => {
    const createConversation = vi
      .spyOn(CloudAdapter.prototype, "createConversationAsync")
      .mockRejectedValue(
        Object.assign(new Error("Forbidden"), { status: 403 }),
      );
    const channel = await startWithCredentials();

    const error = await channel.openDirect(input).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(NotReachableError);
    expect((error as Error).cause).toMatchObject({ status: 403 });
    expect(createConversation).toHaveBeenCalledTimes(1);
  });

  it("openDirect returns the new conversation's address", async () => {
    const createConversation = vi
      .spyOn(CloudAdapter.prototype, "createConversationAsync")
      .mockImplementation(async (_a, _c, _s, _u, _p, logic) => {
        await logic({
          activity: { conversation: { id: "a:new" } },
        } as unknown as TurnContext);
      });
    const channel = await startWithCredentials();

    await expect(channel.openDirect(input)).resolves.toEqual({
      platform: "teams",
      tenantId: "tenant-1",
      serviceUrl: SERVICE_URL,
      conversationId: "a:new",
      conversationType: "personal",
    });
    expect(createConversation).toHaveBeenCalledWith(
      APP_ID,
      "msteams",
      SERVICE_URL,
      "https://api.botframework.com",
      expect.objectContaining({
        agent: { id: APP_ID, role: "bot" },
        members: [{ id: "29:user-1" }],
        tenantId: "tenant-1",
      }),
      expect.any(Function),
    );
  });

  it("openDirect with a serviceUrl outside allowedServiceUrls rejects before any token request", async () => {
    const createConversation = vi.spyOn(
      CloudAdapter.prototype,
      "createConversationAsync",
    );
    const channel = await startWithCredentials();

    await expect(
      channel.openDirect({ ...input, serviceUrl: "https://evil.example.com/" }),
    ).rejects.toBeInstanceOf(NotReachableError);
    expect(createConversation).not.toHaveBeenCalled();

    createConversation.mockImplementation(async (_a, _c, _s, _u, _p, logic) => {
      await logic({
        activity: { conversation: { id: "a:new" } },
      } as unknown as TurnContext);
    });
    await expect(channel.openDirect(input)).resolves.toBeDefined();
    expect(createConversation).toHaveBeenCalledTimes(1);
  });

  it("openDirect rejects with NotReachableError when the adapter is not started", async () => {
    const adapter = teams({
      ingress: "handler",
      clientId: APP_ID,
      clientSecret: "local-secret",
      tenantId: "tenant-1",
    });
    await expect(adapter.openDirect(input)).rejects.toBeInstanceOf(
      NotReachableError,
    );
  });
});

describe("Teams openDirect wire payload", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    while (active.length > 0) await active.pop()!.ɵruntime.stop();
  });

  /**
   * Drive the real `CloudAdapter.createConversationAsync` and connector
   * client, stubbing only the token and `fetch`, so the assertion is on the
   * bytes the SDK would put on the wire.
   */
  it("openDirect sends the create-conversation body the SDK's own builder produces", async () => {
    vi.spyOn(MsalTokenProvider.prototype, "getAccessToken").mockResolvedValue(
      "FAKE-BOT-APP-TOKEN",
    );
    const requests: { url: string; method: string; body: unknown }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        requests.push({
          url: String(url),
          method: init?.method ?? "GET",
          body: JSON.parse(String(init?.body)),
        });
        return new Response(JSON.stringify({ id: "a:new" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    const adapter = teams({
      ingress: "handler",
      clientId: APP_ID,
      clientSecret: "local-secret",
      tenantId: "tenant-1",
    });
    const channel = startChannel(adapter, new MemoryStore());
    await channel.ɵruntime.start();

    const address = await channel.openDirect({
      platform: "teams",
      tenantId: "tenant-1",
      userId: "29:user-1",
      serviceUrl: SERVICE_URL,
    });

    expect(address).toMatchObject({ conversationId: "a:new" });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: "POST",
      url: `${SERVICE_URL}v3/conversations`,
    });
    const expected = CreateConversationOptionsBuilder.create(
      APP_ID,
      "msteams",
      SERVICE_URL,
    )
      .withUser("29:user-1")
      .withTenantId("tenant-1")
      .build();
    // What ConnectorClient.createConversation would serialize for the
    // builder's parameters: the same JSON round trip fetch receives.
    expect(requests[0]!.body).toStrictEqual(
      JSON.parse(JSON.stringify(expected.parameters)),
    );
    expect(requests[0]!.body).toMatchObject({
      agent: { id: APP_ID },
      members: [{ id: "29:user-1" }],
    });
  });
});

describe("teams raw platform events", () => {
  it("installationUpdate reaches onPlatformEvent and creates no turn", async () => {
    const adapter = teams({ ingress: "handler" });
    const channel = startChannel(adapter, new MemoryStore());
    const events: unknown[] = [];
    const onMessage = vi.fn();
    channel.onPlatformEvent("teams", async (evt) => {
      events.push(evt);
    });
    channel.onMessage(onMessage);
    await channel.ɵruntime.start();

    const context = {
      activity: {
        type: "installationUpdate",
        id: "act-1",
        action: "add",
        conversation: { id: "19:abc", tenantId: "tenant-1" },
      },
      sendActivity: vi.fn(),
    } as unknown as TurnContext;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (adapter as any).handleActivity(context, (adapter as any).sink);

    expect(onMessage).not.toHaveBeenCalled();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      platform: "teams",
      workspace: { id: "tenant-1" },
      eventId: "act-1",
      type: "installationUpdate",
      payload: { action: "add" },
    });
  });
});

describe("Teams tenantAllowed outside a turn", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    while (active.length > 0) await active.pop()!.ɵruntime.stop();
  });

  const addr = (tenantId: string) =>
    ({
      platform: "teams",
      tenantId,
      serviceUrl: SERVICE_URL,
      conversationId: "19:abc@thread.tacv2",
      conversationType: "channel",
    }) as const;

  async function start(tenantAllowed: (t: string) => Promise<boolean>) {
    const adapter = teams({
      ingress: "handler",
      clientId: APP_ID,
      clientSecret: "local-secret",
      tenantId: "tenant-1",
      tenantAllowed,
    });
    const channel = startChannel(adapter, new MemoryStore());
    await channel.ɵruntime.start();
    return channel;
  }

  it("thread(address) for a refused tenant rejects with NotInstalledError before any token request", async () => {
    const getAccessToken = vi
      .spyOn(MsalTokenProvider.prototype, "getAccessToken")
      .mockResolvedValue("FAKE-BOT-APP-TOKEN");
    const continueConversation = vi.spyOn(
      CloudAdapter.prototype,
      "continueConversation",
    );
    const channel = await start(async (t) => t === "tenant-1");

    await expect(channel.thread(addr("tenant-2"))).rejects.toBeInstanceOf(
      NotInstalledError,
    );
    await expect(channel.thread(addr("tenant-1"))).resolves.toBeDefined();
    expect(getAccessToken).not.toHaveBeenCalled();
    expect(continueConversation).not.toHaveBeenCalled();
  });

  it("openDirect for a refused tenant rejects with NotInstalledError before createConversationAsync", async () => {
    const getAccessToken = vi
      .spyOn(MsalTokenProvider.prototype, "getAccessToken")
      .mockResolvedValue("FAKE-BOT-APP-TOKEN");
    const createConversation = vi
      .spyOn(CloudAdapter.prototype, "createConversationAsync")
      .mockImplementation(async (_a, _c, _s, _u, _p, logic) => {
        await logic({
          activity: { conversation: { id: "a:new" } },
        } as unknown as TurnContext);
      });
    const channel = await start(async (t) => t === "tenant-1");
    const input = {
      platform: "teams",
      userId: "29:user-1",
      serviceUrl: SERVICE_URL,
    } as const;

    await expect(
      channel.openDirect({ ...input, tenantId: "tenant-2" }),
    ).rejects.toBeInstanceOf(NotInstalledError);
    expect(createConversation).not.toHaveBeenCalled();
    expect(getAccessToken).not.toHaveBeenCalled();

    await expect(
      channel.openDirect({ ...input, tenantId: "tenant-1" }),
    ).resolves.toBeDefined();
    expect(createConversation).toHaveBeenCalledTimes(1);
  });

  it("a throwing tenantAllowed propagates", async () => {
    const channel = await start(async () => {
      throw new Error("lookup down");
    });
    await expect(channel.thread(addr("tenant-1"))).rejects.toThrow(
      "lookup down",
    );
  });
});

describe("Teams edits on an addressed thread", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    while (active.length > 0) await active.pop()!.ɵruntime.stop();
  });

  const ADDRESS: ConversationAddress = {
    platform: "teams",
    tenantId: "tenant-1",
    serviceUrl: SERVICE_URL,
    conversationId: "a:personal-chat",
    conversationType: "personal",
  };

  async function addressedThread() {
    const sendActivity = vi.fn().mockResolvedValue({ id: "m-1" });
    const updateActivity = vi.fn().mockResolvedValue(undefined);
    const deleteActivity = vi.fn().mockResolvedValue(undefined);
    const continueConversation = vi
      .spyOn(CloudAdapter.prototype, "continueConversation")
      .mockImplementation(async (_appId, _ref, logic) => {
        await logic({
          sendActivity,
          updateActivity,
          deleteActivity,
        } as unknown as TurnContext);
      });
    const adapter = teams({
      ingress: "handler",
      clientId: APP_ID,
      clientSecret: "local-secret",
      tenantId: "tenant-1",
    });
    const channel = startChannel(adapter, new MemoryStore());
    await channel.ɵruntime.start();
    const thread = await channel.thread(ADDRESS);
    return {
      thread,
      sendActivity,
      updateActivity,
      deleteActivity,
      continueConversation,
    };
  }

  it("a streamed reply edits the posted message for later chunks", async () => {
    const { thread, sendActivity, updateActivity, continueConversation } =
      await addressedThread();
    await thread.stream(
      (async function* () {
        yield "hel";
        // Let the first chunk post before the rest arrives.
        await vi.waitFor(() => expect(sendActivity).toHaveBeenCalled());
        yield "lo";
      })(),
    );
    expect(sendActivity).toHaveBeenCalledTimes(1);
    expect(updateActivity).toHaveBeenCalled();
    const last = updateActivity.mock.calls.at(-1)![0] as {
      id: string;
      text: string;
    };
    expect(last).toMatchObject({ id: "m-1", text: "hello" });
    expect(continueConversation.mock.calls.length).toBeGreaterThan(1);
    for (const call of continueConversation.mock.calls) {
      expect(
        (call[1] as { conversation: { id: string } }).conversation.id,
      ).toBe("a:personal-chat");
    }
  });

  it("update and delete on a posted ref reach the connector", async () => {
    const { thread, updateActivity, deleteActivity } = await addressedThread();
    const ref = await thread.post("first");
    await thread.update(ref, "second");
    expect(updateActivity).toHaveBeenCalledTimes(1);
    expect(updateActivity.mock.calls[0]![0]).toMatchObject({
      id: "m-1",
      text: "second",
    });
    await thread.delete(ref);
    expect(deleteActivity).toHaveBeenCalledWith("m-1");
  });

  it("update and delete on a streamed ref reach the connector", async () => {
    const { thread, updateActivity, deleteActivity } = await addressedThread();
    const ref = await thread.stream("streamed");
    updateActivity.mockClear();
    await thread.update(ref, "edited");
    expect(updateActivity).toHaveBeenCalledTimes(1);
    await thread.delete(ref);
    expect(deleteActivity).toHaveBeenCalledWith("m-1");
  });
});

interface ConnectorRequest {
  method: string;
  url: string;
  data: { replyToId?: string };
}

describe("Teams sends to an address without replyToId", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    while (active.length > 0) await active.pop()!.ɵruntime.stop();
  });

  /**
   * Drive the real `CloudAdapter.continueConversation` and connector client,
   * stubbing only the token and the HTTP request, so the assertion is on the
   * connector path the SDK actually chose.
   */
  async function connectorRequests(address: ConversationAddress) {
    vi.spyOn(MsalTokenProvider.prototype, "getAccessToken").mockResolvedValue(
      "FAKE-BOT-APP-TOKEN",
    );
    // The connector's private HTTP seam: every connector call ends here.
    const executeRequest = vi
      .spyOn(
        ConnectorClient.prototype as unknown as {
          executeRequest: (config: ConnectorRequest) => Promise<unknown>;
        },
        "executeRequest",
      )
      .mockResolvedValue({ status: 200, data: { id: "m-1" } });
    const adapter = teams({
      ingress: "handler",
      clientId: APP_ID,
      clientSecret: "local-secret",
      tenantId: "tenant-1",
    });
    const channel = startChannel(adapter, new MemoryStore());
    await channel.ɵruntime.start();
    const thread = await channel.thread(address);
    await thread.post("hello");
    return executeRequest.mock.calls.map((call) => call[0]);
  }

  it("an openDirect address posts to the conversation, not as a reply", async () => {
    vi.spyOn(
      CloudAdapter.prototype,
      "createConversationAsync",
    ).mockImplementation(async (_a, _c, _s, _u, _p, logic) => {
      await logic({
        activity: { conversation: { id: "a:new" } },
      } as unknown as TurnContext);
    });
    const opener = teams({
      ingress: "handler",
      clientId: APP_ID,
      clientSecret: "local-secret",
      tenantId: "tenant-1",
    });
    const openerChannel = startChannel(opener, new MemoryStore());
    await openerChannel.ɵruntime.start();
    const address = await openerChannel.openDirect({
      platform: "teams",
      tenantId: "tenant-1",
      userId: "29:user-1",
      serviceUrl: SERVICE_URL,
    });
    expect(address).not.toHaveProperty("replyToId");

    const requests = await connectorRequests(address);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: "post",
      url: "v3/conversations/a:new/activities",
    });
    expect(requests[0]!.data.replyToId).toBeUndefined();
  });

  it("an address with replyToId still replies in the thread", async () => {
    const requests = await connectorRequests({
      platform: "teams",
      tenantId: "tenant-1",
      serviceUrl: SERVICE_URL,
      conversationId: "19:abc@thread.tacv2",
      conversationType: "channel",
      replyToId: "activity-9",
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      method: "post",
      url: "v3/conversations/19:abc@thread.tacv2/activities/activity-9",
    });
    expect(requests[0]!.data.replyToId).toBe("activity-9");
  });
});
