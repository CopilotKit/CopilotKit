import { describe, it, expect, afterEach } from "vitest";
import { createChannel } from "./create-channel.js";
import { FakeAdapter } from "./testing/fake-adapter.js";
import type { Channel } from "./create-channel.js";

/**
 * `IncomingTurn.onAccepted` runs once per accepted turn: after ingress dedup
 * and the concurrency gate, before handlers. Duplicates and dropped turns
 * never call it; a failing hook gives the delivery back for a retry.
 */

const active: Channel[] = [];

afterEach(async () => {
  while (active.length > 0) await active.pop()!.ɵruntime.stop();
});

async function start(concurrency?: "drop") {
  const fake = new FakeAdapter({ platform: "fake" });
  const channel = createChannel({
    identifyUser: "platform",
    adapters: [fake],
    ...(concurrency ? { store: { concurrency } } : {}),
  });
  const handled: string[] = [];
  let gate: Promise<void> | undefined;
  channel.onMessage(async ({ message }) => {
    handled.push(message.text);
    if (gate) await gate;
  });
  channel.onMention(async ({ message }) => {
    handled.push(message.text);
    if (gate) await gate;
  });
  await channel.ɵruntime.start();
  active.push(channel);
  return {
    fake,
    handled,
    hold(p: Promise<void>) {
      gate = p;
    },
  };
}

const op = (id: string) => ({
  kind: "created" as const,
  logicalMessageId: id,
  revisionId: id,
  mentioned: false,
});

describe("IncomingTurn.onAccepted", () => {
  it("the channel sink advertises it", async () => {
    const { fake } = await start();
    const sink = fake.getSink() as { callsOnAccepted?: boolean };
    expect(sink.callsOnAccepted).toBe(true);
  });

  it("runs before handlers, and not for a duplicate delivery", async () => {
    const { fake, handled } = await start();
    const order: string[] = [];
    const turn = () => ({
      conversationKey: "c",
      replyTarget: {},
      userText: "hi",
      platform: "fake",
      operation: op("m-1"),
      onAccepted: () => {
        order.push(`accepted:${handled.length}`);
      },
    });
    await fake.getSink().onTurn(turn());
    await fake.getSink().onTurn(turn());
    expect(order).toEqual(["accepted:0"]);
    expect(handled).toEqual(["hi"]);
  });

  it('is not called for a turn dropped under concurrency:"drop"', async () => {
    const { fake, handled, hold } = await start("drop");
    let release!: () => void;
    hold(new Promise<void>((r) => (release = r)));
    const accepted: string[] = [];
    const turn = (id: string) => ({
      conversationKey: "c",
      replyTarget: {},
      userText: id,
      platform: "fake",
      operation: op(id),
      onAccepted: () => {
        accepted.push(id);
      },
    });
    const first = fake.getSink().onTurn(turn("m-1"));
    await new Promise((r) => setTimeout(r, 0));
    await fake.getSink().onTurn(turn("m-2"));
    release();
    await first;
    expect(accepted).toEqual(["m-1"]);
    expect(handled).toEqual(["m-1"]);
  });

  it("a failing hook skips handlers and lets a redelivery run", async () => {
    const { fake, handled } = await start();
    let fail = true;
    const turn = () => ({
      conversationKey: "c",
      replyTarget: {},
      userText: "hi",
      platform: "fake",
      operation: op("m-1"),
      onAccepted: () => {
        if (fail) throw new Error("store down");
      },
    });
    await expect(fake.getSink().onTurn(turn())).rejects.toThrow("store down");
    expect(handled).toEqual([]);
    fail = false;
    await fake.getSink().onTurn(turn());
    expect(handled).toEqual(["hi"]);
  });
});
