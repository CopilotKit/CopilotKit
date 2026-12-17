import { describe, test, expect, afterEach, vi } from "vitest";
import type { AgentSubscriber } from "@ag-ui/client";
import { createChannel } from "./create-channel.js";
import type { Channel } from "./create-channel.js";
import { FakeAdapter } from "./testing/fake-adapter.js";
import { FakeAgent } from "./testing/fake-agent.js";
import { MemoryStore } from "./state/memory-store.js";
import { NotInstalledError, NotReachableError } from "./platform-adapter.js";
import { ChannelChoiceInitiatorUnknownError } from "./thread.js";
import type {
  AddressedTarget,
  ChannelAgentLifecycleArgs,
  ConversationAddress,
  OpenDirectInput,
  ReplyTarget,
} from "./platform-adapter.js";
import { Actions, Button } from "@copilotkit/channels-ui";
import type { ChannelNode, MessageRef } from "@copilotkit/channels-ui";

const tick = () => new Promise((r) => setTimeout(r, 0));

/** A Slack-platform fake that rebuilds reply targets from addresses. */
class AddressableFakeAdapter extends FakeAdapter {
  targetForCalls: ConversationAddress[] = [];
  postTargets: ReplyTarget[] = [];

  constructor() {
    super({ platform: "slack" });
  }

  async targetFor(address: ConversationAddress): Promise<AddressedTarget> {
    this.targetForCalls.push(address);
    const to = address.platform === "slack" ? address.channel : "";
    return { target: { to }, conversationKey: "slack-conv" };
  }

  override async post(
    target: ReplyTarget,
    ir: ChannelNode[],
  ): Promise<MessageRef> {
    this.postTargets.push(target);
    return super.post(target, ir);
  }
}

const slackAddress: ConversationAddress = {
  platform: "slack",
  teamId: "T1",
  channel: "C123",
};

function findButtonIds(nodes: ChannelNode[]): string[] {
  const ids: string[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (typeof value !== "object" || value === null || !("props" in value)) {
      return;
    }
    const node = value as ChannelNode;
    const onClick = node.props.onClick as { id?: unknown } | undefined;
    if (node.type === "button" && typeof onClick?.id === "string") {
      ids.push(onClick.id);
    }
    for (const propValue of Object.values(node.props)) visit(propValue);
  };
  visit(nodes);
  return ids;
}

const activeChannels: Channel[] = [];

async function startChannel(adapter: FakeAdapter) {
  const channel = createChannel({
    identifyUser: "platform",
    adapters: [adapter],
    agent: () => new FakeAgent(),
    store: { adapter: new MemoryStore() },
  });
  await channel.ɵruntime.start();
  activeChannels.push(channel);
  return channel;
}

describe("channel.thread(address)", () => {
  afterEach(async () => {
    while (activeChannels.length > 0) {
      await activeChannels.pop()!.ɵruntime.stop();
    }
  });

  test("thread(address).post reaches the adapter outside any turn", async () => {
    const fake = new AddressableFakeAdapter();
    const channel = await startChannel(fake);

    const thread = await channel.thread(slackAddress);
    await thread.post("hello");

    expect(fake.targetForCalls).toEqual([slackAddress]);
    expect(fake.posted).toHaveLength(1);
    expect(fake.postTargets).toEqual([{ to: "C123" }]);
  });

  test("a button on a card posted via thread(address) routes to onInteraction", async () => {
    const fake = new AddressableFakeAdapter();
    const channel = await startChannel(fake);
    const clicked: unknown[] = [];

    const thread = await channel.thread(slackAddress);
    await thread.post(
      Actions({
        children: [
          Button({
            value: { approve: true },
            onClick: (ctx) => {
              clicked.push(ctx.action.value);
            },
            children: "Approve",
          }),
        ],
      }),
    );

    const [id] = findButtonIds(fake.posted[0]!);
    expect(id).toBeDefined();
    fake.emitInteraction({
      id: id!,
      conversationKey: "slack-conv",
      actor: { id: "U1", kind: "human" },
    });
    await tick();

    expect(clicked).toEqual([{ approve: true }]);
  });

  test("thread(address) for an unserved platform throws NotReachableError", async () => {
    const fake = new AddressableFakeAdapter();
    const channel = await startChannel(fake);

    await expect(
      channel.thread({
        platform: "teams",
        tenantId: "tenant-1",
        serviceUrl: "https://smba.example.test",
        conversationId: "conv-1",
        conversationType: "personal",
      }),
    ).rejects.toBeInstanceOf(NotReachableError);
  });
});

/** A Slack-platform fake that serves one workspace and refuses the rest. */
class WorkspaceFakeAdapter extends AddressableFakeAdapter {
  opened: OpenDirectInput[] = [];

  constructor(
    readonly teamId: string,
    private readonly refusal: (platform: string) => Error = (platform) =>
      new NotReachableError(platform),
  ) {
    super();
  }

  override async targetFor(
    address: ConversationAddress,
  ): Promise<AddressedTarget> {
    this.targetForCalls.push(address);
    if (address.platform !== "slack" || address.teamId !== this.teamId) {
      throw this.refusal(address.platform);
    }
    return {
      target: { to: `${this.teamId}/${address.channel}` },
      conversationKey: `${this.teamId}:conv`,
    };
  }

  async openDirect(input: OpenDirectInput): Promise<ConversationAddress> {
    if (input.platform !== "slack" || input.teamId !== this.teamId) {
      throw this.refusal(input.platform);
    }
    this.opened.push(input);
    return { platform: "slack", teamId: this.teamId, channel: "D1" };
  }
}

describe("several adapters serving one platform", () => {
  const started: Channel[] = [];
  afterEach(async () => {
    while (started.length > 0) await started.pop()!.ɵruntime.stop();
  });

  async function startWith(...adapters: FakeAdapter[]) {
    const channel = createChannel({
      identifyUser: "platform",
      adapters,
      agent: () => new FakeAgent(),
      store: { adapter: new MemoryStore() },
    });
    await channel.ɵruntime.start();
    started.push(channel);
    return channel;
  }

  test("thread(address) falls through to the adapter that serves the workspace", async () => {
    const t1 = new WorkspaceFakeAdapter("T1");
    const t2 = new WorkspaceFakeAdapter("T2", (p) => new NotInstalledError(p));
    const channel = await startWith(t1, t2);

    const thread = await channel.thread({ ...slackAddress, teamId: "T2" });
    await thread.post("hi");

    expect(thread.conversationKey).toBe("T2:conv");
    expect(t1.posted).toHaveLength(0);
    expect(t2.postTargets).toEqual([{ to: "T2/C123" }]);
  });

  test("thread(address) rethrows the last refusal when no adapter serves the workspace", async () => {
    const t1 = new WorkspaceFakeAdapter("T1");
    const t2 = new WorkspaceFakeAdapter("T2", (p) => new NotInstalledError(p));
    const channel = await startWith(t1, t2);

    await expect(
      channel.thread({ ...slackAddress, teamId: "T9" }),
    ).rejects.toBeInstanceOf(NotInstalledError);
    expect(t1.targetForCalls).toHaveLength(1);
    expect(t2.targetForCalls).toHaveLength(1);
  });

  test("thread(address) does not swallow an unexpected adapter error", async () => {
    const boom = new Error("boom");
    const t1 = new WorkspaceFakeAdapter("T1", () => boom);
    const t2 = new WorkspaceFakeAdapter("T2");
    const channel = await startWith(t1, t2);

    await expect(
      channel.thread({ ...slackAddress, teamId: "T2" }),
    ).rejects.toBe(boom);
    expect(t2.targetForCalls).toHaveLength(0);
  });

  test("openDirect falls through to the adapter that serves the workspace", async () => {
    const t1 = new WorkspaceFakeAdapter("T1");
    const t2 = new WorkspaceFakeAdapter("T2");
    const channel = await startWith(t1, t2);

    const address = await channel.openDirect({
      platform: "slack",
      teamId: "T2",
      userId: "U9",
    });

    expect(address).toEqual({ platform: "slack", teamId: "T2", channel: "D1" });
    expect(t1.opened).toEqual([]);
    expect(t2.opened).toHaveLength(1);
    await expect(
      channel.openDirect({ platform: "slack", teamId: "T9", userId: "U9" }),
    ).rejects.toBeInstanceOf(NotReachableError);
  });
});

/** A FakeAgent step that raises an "approval" interrupt and ends the run. */
function interrupt(subscriber: AgentSubscriber): void {
  subscriber.onCustomEvent?.({
    event: { name: "approval", value: { requestId: "r1" } },
  } as never);
  subscriber.onRunFinishedEvent?.({ event: {} } as never);
}

describe("human-in-the-loop on a thread(address) thread", () => {
  const started: Channel[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (started.length > 0) await started.pop()!.ɵruntime.stop();
  });

  const approval = () =>
    Actions({
      children: [Button({ value: { approved: true }, children: "Approve" })],
    });

  test("awaitChoice without answerableBy lets anyone in the conversation answer", async () => {
    const fake = new AddressableFakeAdapter();
    const channel = await startChannel(fake);
    started.push(activeChannels.pop()!);

    const thread = await channel.thread(slackAddress);
    const choice = thread.awaitChoice(approval()).catch((err: unknown) => err);
    await tick();
    expect(fake.posted).toHaveLength(1);
    const [id] = findButtonIds(fake.posted[0]!);
    fake.emitInteraction({
      id: id!,
      conversationKey: "slack-conv",
      replyTarget: { to: "C123" },
      actor: { id: "U1", kind: "human" },
    });

    expect(await choice).toEqual({ approved: true });
  });

  test('an explicit answerableBy: "initiator" still rejects: there is no initiator', async () => {
    const fake = new AddressableFakeAdapter();
    const channel = await startChannel(fake);
    started.push(activeChannels.pop()!);

    const thread = await channel.thread(slackAddress);
    await expect(
      thread.awaitChoice(approval(), { answerableBy: "initiator" }),
    ).rejects.toBeInstanceOf(ChannelChoiceInitiatorUnknownError);
    expect(fake.posted).toHaveLength(0);
  });

  test("a run started on it can be resumed by anyone in the conversation by default", async () => {
    const fake = new AddressableFakeAdapter();
    const lifecycleCalls: ChannelAgentLifecycleArgs[] = [];
    fake.runAgentLifecycle = vi.fn(async (args: ChannelAgentLifecycleArgs) => {
      lifecycleCalls.push(args);
      return args.execute(args.renderer.subscriber, undefined);
    });
    const resumed: unknown[] = [];
    const channel = createChannel({
      identifyUser: "platform",
      adapters: [fake],
      agent: new FakeAgent([interrupt]),
      store: { adapter: new MemoryStore() },
    });
    channel.onInterrupt("approval", async ({ thread }) => {
      await thread.post(
        Actions({
          children: [
            Button({
              value: { approved: true },
              onClick: async ({ thread: clicked }) => {
                await clicked.assertCanResume();
                resumed.push(await clicked.resume({ approved: true }));
              },
              children: "Approve",
            }),
          ],
        }),
      );
    });
    await channel.ɵruntime.start();
    started.push(channel);

    const thread = await channel.thread(slackAddress);
    await thread.runAgent({ prompt: "remind the team" });
    const [id] = findButtonIds(fake.posted.at(-1)!);
    expect(id).toBeDefined();

    await fake.getSink().onInteraction({
      platform: "slack",
      id: id!,
      conversationKey: "slack-conv",
      replyTarget: { to: "C123" },
      eventId: "bob-click",
      actor: { id: "U_BOB", kind: "human" },
    });

    expect(resumed).toHaveLength(1);
    expect(lifecycleCalls).toHaveLength(2);
    expect(lifecycleCalls[1]!.isResume).toBe(true);
  });
});
