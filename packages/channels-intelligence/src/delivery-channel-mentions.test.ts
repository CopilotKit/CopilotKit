import { AbstractAgent, EventType } from "@ag-ui/client";
import type { BaseEvent } from "@ag-ui/client";
import { createChannel } from "@copilotkit/channels-core";
import type { WelcomeHandler } from "@copilotkit/channels-core";
import type { ChannelNode } from "@copilotkit/channels-ui";
import { Observable } from "rxjs";
import { expect, it } from "vitest";
import type { ChannelProviderPayload } from "./delivery-contracts.js";
import { SLACK_STREAM_APPEND_FULL_TEXT_CAPABILITY } from "./delivery-contracts.js";
import { preparedDelivery } from "./delivery-test-gateway.js";
import type { PreparedChannelDelivery } from "./delivery-transport.js";
import { startChannelsOverRealtimeGateway } from "./realtime-gateway-launcher.js";

type Frame = [string | null, string | null, string, string, unknown];

interface GatewayOptions {
  /** Refuse `slack.stream.start`, so replies use plain messages. */
  refuseStream?: boolean;
  /** Lose the streamed text before this append (1-based). */
  loseStreamBeforeAppend?: number;
}

/**
 * The gateway end of the socket: hands out one delivery, records each payload,
 * and keeps the streamed text the way a reader would see it.
 */
function fakeGateway(options: GatewayOptions = {}) {
  const delivery: PreparedChannelDelivery = {
    ...preparedDelivery("mentions", "slack", { kind: "welcome" }),
    capabilities: [SLACK_STREAM_APPEND_FULL_TEXT_CAPABILITY],
  };
  const payloads: ChannelProviderPayload[] = [];
  let shown = "";
  let appends = 0;
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => (finish = resolve));

  const apply = (payload: ChannelProviderPayload): Record<string, unknown> => {
    payloads.push(payload);
    if (payload.kind === "slack.stream.start") {
      if (options.refuseStream) {
        return { status: "failed", error: "stream_start_failed" };
      }
      shown = payload.initialText ?? "";
    }
    if (payload.kind === "slack.stream.append") {
      appends += 1;
      const lost = appends === options.loseStreamBeforeAppend;
      shown = lost ? (payload.fullText ?? "") : shown + payload.delta;
      // The snapshot must equal the text the deltas add up to.
      expect(payload.fullText).toBe(shown);
    }
    return {
      providerReference: "pref_v1_mentions_01",
      providerMessageId: "pid_v1_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ",
    };
  };

  const answer = (event: string, value: unknown): unknown => {
    if (event === "claim") {
      return {
        result: "claimed",
        deliveryId: delivery.deliveryId,
        ownerGeneration: 1,
        joinToken: "chj_token_mentions",
        joinTokenExpiresAt: "2099-07-29T16:01:00.000Z",
        deliveryExpiresAt: "2099-07-29T17:00:00.000Z",
      };
    }
    const packet = value as {
      deliveryId?: string;
      seq?: number;
      packetId?: string;
      payload?: ChannelProviderPayload | { kind: "channel.delivery.terminal" };
    };
    if (!packet.payload) return {};
    const { deliveryId, seq, packetId, payload } = packet;
    let result: Record<string, unknown> = {};
    if (payload.kind === "channel.delivery.terminal") finish();
    else result = apply(payload);
    const phase = result.status === "failed" ? "failed" : "applied";
    return { deliveryId, seq, packetId, phase, result };
  };

  class GatewaySocket {
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;

    constructor() {
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }

    send(data: string): void {
      const [joinRef, ref, topic, event, value] = JSON.parse(data) as Frame;
      const isJoin = event === "phx_join";
      const response = isJoin
        ? topic === "control"
          ? {}
          : delivery
        : answer(event, value);
      this.reply([
        joinRef,
        ref,
        topic,
        "phx_reply",
        { status: "ok", response },
      ]);
      if (isJoin && topic === "control") {
        this.reply([
          joinRef,
          null,
          topic,
          "delivery_invitation",
          {
            protocol: delivery.protocol,
            deliveryId: delivery.deliveryId,
            canonicalThreadId: delivery.canonicalThreadId,
            channelName: delivery.channelName,
            adapter: delivery.adapter,
          },
        ]);
      }
    }

    close(): void {
      this.readyState = 3;
      this.onclose?.();
    }

    private reply(frame: Frame): void {
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(frame) }));
    }
  }

  return { GatewaySocket, payloads, finished, shown: () => shown };
}

/** Run `handler` in a managed Channel connected to the fake gateway. */
async function run(
  handler: WelcomeHandler,
  options: GatewayOptions & {
    allowChannelMentions?: boolean;
    agent?: AbstractAgent;
  } = {},
) {
  const gateway = fakeGateway(options);
  const channel = createChannel({
    name: "support",
    identifyUser: "platform",
    ...(options.agent ? { agent: options.agent } : {}),
    ...(options.allowChannelMentions !== undefined
      ? { allowChannelMentions: options.allowChannelMentions }
      : {}),
  });
  channel.onMessage(() => undefined);
  let failure: unknown;
  channel.onWelcome(async (args) => {
    try {
      await handler(args);
    } catch (error) {
      failure = error;
    }
  });
  const handle = await startChannelsOverRealtimeGateway([channel], {
    wsUrl: "ws://127.0.0.1/channels",
    apiKey: "cpk-test",
    scope: { projectId: 1, channelName: "support" },
    runtimeInstanceId: "rti_mentions",
    webSocket: gateway.GatewaySocket,
    runCanonical: async (args) => args.execute({}),
    loadHistory: async () => [],
  });
  try {
    await gateway.finished;
  } finally {
    await handle.stop();
  }
  if (failure !== undefined) throw failure;
  return gateway;
}

const card = (text: string): ChannelNode => ({
  type: "section",
  props: { children: text },
});

async function* pieces(...parts: string[]) {
  yield* parts;
}

/** An agent that replies with fixed text pieces, far enough apart to flush. */
class ScriptedAgent extends AbstractAgent {
  constructor(private readonly parts: string[]) {
    super();
  }

  override clone(): ScriptedAgent {
    return new ScriptedAgent(this.parts);
  }

  run(): Observable<BaseEvent> {
    const ids = { threadId: "thread_1", runId: "run_1" };
    return new Observable((subscriber) => {
      const emit = (event: BaseEvent) => subscriber.next(event);
      void (async () => {
        emit({ type: EventType.RUN_STARTED, ...ids } as BaseEvent);
        emit({
          type: EventType.TEXT_MESSAGE_START,
          messageId: "m1",
          role: "assistant",
        } as BaseEvent);
        for (const delta of this.parts) {
          emit({
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId: "m1",
            delta,
          } as BaseEvent);
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        emit({
          type: EventType.TEXT_MESSAGE_END,
          messageId: "m1",
        } as BaseEvent);
        emit({ type: EventType.RUN_FINISHED, ...ids } as BaseEvent);
        subscriber.complete();
      })();
    });
  }
}

it("neutralizes channel-wide mentions in a posted message", async () => {
  const { payloads } = await run(async ({ thread }) => {
    await thread.post(card("Hi <!channel> <!subteam^S1> <@U1>"));
  });

  expect(payloads).toMatchObject([
    {
      kind: "slack.message.create",
      text: "Hi ‹!channel> ‹!subteam^S1> <@U1>",
      blocks: [{ text: { text: "Hi ‹!channel> ‹!subteam^S1> <@U1>" } }],
    },
  ]);
});

it("neutralizes them in an updated message", async () => {
  const { payloads } = await run(async ({ thread }) => {
    const ref = await thread.post(card("Hi"));
    await thread.update(ref, card("Hi <!here> <@U1>"));
  });

  expect(payloads[1]).toMatchObject({
    kind: "slack.message.replace",
    text: "Hi ‹!here> <@U1>",
    blocks: [{ text: { text: "Hi ‹!here> <@U1>" } }],
  });
});

it("neutralizes them in an ephemeral message", async () => {
  const { payloads } = await run(async ({ thread }) => {
    await thread.postEphemeral("user_mentions", card("Hi <!here> <@U1>"), {
      fallbackToDM: false,
    });
  });

  expect(payloads).toMatchObject([
    {
      kind: "slack.message.ephemeral",
      text: "Hi ‹!here> <@U1>",
      blocks: [{ text: { text: "Hi ‹!here> <@U1>" } }],
    },
  ]);
});

it.each([
  [["Hi <!chan", "nel> <@U1>"], "Hi ‹!channel> <@U1>"],
  [["Hi ", "<", "!subteam^S1>", " <@U1>"], "Hi ‹!subteam^S1> <@U1>"],
  [["a ", "<", "b, ends with <!he"], "a <b, ends with <!he"],
])("streams %j as %j", async (parts, expected) => {
  const gateway = await run(async ({ thread }) => {
    await thread.stream(pieces(...parts));
  });

  expect(gateway.shown()).toBe(expected);
  expect(gateway.payloads.at(-1)?.kind).toBe("slack.stream.stop");
});

it("sends the same text when the stream is rebuilt from fullText", async () => {
  const gateway = await run(
    async ({ thread }) => {
      await thread.stream(pieces("Hi ", "there <!he", "re> and ", "<@U1>"));
    },
    { loseStreamBeforeAppend: 2 },
  );

  expect(gateway.shown()).toBe("Hi there ‹!here> and <@U1>");
});

it("neutralizes them in a stream that falls back to messages", async () => {
  const { payloads } = await run(
    async ({ thread }) => {
      await thread.stream(pieces("Hi <!chan", "nel> <@U1>"));
    },
    { refuseStream: true },
  );

  expect(payloads.at(-1)).toMatchObject({
    kind: "slack.message.replace",
    text: "Hi ‹!channel> <@U1>",
  });
});

it.each([false, true])(
  "neutralizes them in an agent reply (stream refused: %s)",
  async (refuseStream) => {
    const gateway = await run(
      async ({ thread }) => {
        await thread.runAgent();
      },
      {
        refuseStream,
        agent: new ScriptedAgent(["Hi <!chan", "nel> <@U1>"]),
      },
    );

    if (refuseStream) {
      expect(
        gateway.payloads.findLast(
          (payload) => payload.kind === "slack.message.replace",
        ),
      ).toMatchObject({ text: "Hi ‹!channel> <@U1>" });
    } else {
      expect(gateway.shown()).toBe("Hi ‹!channel> <@U1>");
    }
  },
);

it("sends them unchanged with allowChannelMentions", async () => {
  const gateway = await run(
    async ({ thread }) => {
      await thread.post(card("Hi <!channel>"));
      await thread.stream(pieces("Hi <!chan", "nel>"));
    },
    { allowChannelMentions: true },
  );

  expect(gateway.payloads[0]).toMatchObject({ text: "Hi <!channel>" });
  expect(gateway.shown()).toBe("Hi <!channel>");
});
