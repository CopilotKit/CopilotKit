import { describe, it, expect, vi } from "vitest";
import { createChannel } from "./create-channel.js";
import { FakeAdapter } from "./testing/fake-adapter.js";
import type {
  ReplyTarget,
  SlackConversationAddress,
} from "./platform-adapter.js";

const address: SlackConversationAddress = {
  platform: "slack",
  teamId: "T1",
  channel: "C1",
  threadTs: "1.1",
};

class AddressingAdapter extends FakeAdapter {
  constructor() {
    super({ platform: "slack" });
  }
  addressOf(_target: ReplyTarget): SlackConversationAddress {
    return address;
  }
}

describe("thread.address", () => {
  it("a turn's thread exposes its address", async () => {
    const fake = new AddressingAdapter();
    const channel = createChannel({
      identifyUser: "platform",
      adapters: [fake],
    });
    const handler = vi.fn();
    channel.onMessage(handler);

    await channel.ɵruntime.start();
    await fake.getSink().onTurn({
      conversationKey: "c1",
      replyTarget: {},
      userText: "hello",
      platform: "slack",
    });

    expect(handler).toHaveBeenCalledOnce();
    expect(handler.mock.calls[0]![0].thread.address).toEqual(address);
  });
});
