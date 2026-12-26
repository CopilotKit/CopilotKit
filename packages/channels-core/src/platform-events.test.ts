import { expect, test, vi } from "vitest";
import { createChannel } from "./create-channel.js";
import type { PlatformEvent } from "./platform-adapter.js";
import { FakeAdapter } from "./testing/fake-adapter.js";
import { FakeAgent } from "./testing/fake-agent.js";

function emitPlatformEvent(adapter: FakeAdapter, event: PlatformEvent) {
  const sink = adapter.getSink() as unknown as {
    onPlatformEvent(evt: PlatformEvent): Promise<void>;
  };
  return sink.onPlatformEvent(event);
}

function evt(platform: string, eventId?: string): PlatformEvent {
  return {
    platform,
    workspace: { id: "W1" },
    eventId,
    type: "member_joined_channel",
    payload: {},
  };
}

test("platform events reach handlers for their platform only", async () => {
  const adapter = new FakeAdapter();
  const channel = createChannel({
    identifyUser: "platform",
    adapters: [adapter],
    agent: new FakeAgent(),
  });
  const fake = vi.fn();
  const fake2 = vi.fn();
  const other = vi.fn();
  channel.onPlatformEvent("fake", fake);
  channel.onPlatformEvent("fake", fake2);
  channel.onPlatformEvent("slack", other);
  await channel.ɵruntime.start();
  try {
    const e = evt("fake", "E1");
    await emitPlatformEvent(adapter, e);
    expect(fake).toHaveBeenCalledWith(e);
    expect(fake2).toHaveBeenCalledWith(e);
    expect(other).not.toHaveBeenCalled();

    await emitPlatformEvent(adapter, e);
    expect(fake).toHaveBeenCalledTimes(1);
  } finally {
    await channel.ɵruntime.stop();
  }
});

test("platform events route by the event's own platform label, not the emitting adapter", async () => {
  // A managed adapter (e.g. "intelligence") forwards events for several
  // providers, so routing keys on `evt.platform`, never `adapter.platform`.
  const adapter = new FakeAdapter();
  const channel = createChannel({
    identifyUser: "platform",
    adapters: [adapter],
    agent: new FakeAgent(),
  });
  const fake = vi.fn();
  const slack = vi.fn();
  const teams = vi.fn();
  channel.onPlatformEvent("fake", fake);
  channel.onPlatformEvent("slack", slack);
  channel.onPlatformEvent("teams", teams);
  await channel.ɵruntime.start();
  try {
    const e = evt("teams", "E2");
    await emitPlatformEvent(adapter, e);
    expect(teams).toHaveBeenCalledTimes(1);
    expect(teams).toHaveBeenCalledWith(e);
    expect(fake).not.toHaveBeenCalled();
    expect(slack).not.toHaveBeenCalled();
  } finally {
    await channel.ɵruntime.stop();
  }
});

test("a throwing platform-event handler does not stop the turn for the same event", async () => {
  const adapter = new FakeAdapter();
  const channel = createChannel({
    identifyUser: "platform",
    adapters: [adapter],
    agent: new FakeAgent(),
  });
  const onMessage = vi.fn();
  const second = vi.fn();
  channel.onPlatformEvent("fake", () => {
    throw new Error("boom");
  });
  channel.onPlatformEvent("fake", second);
  channel.onMessage(onMessage);
  const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  await channel.ɵruntime.start();
  try {
    await expect(
      emitPlatformEvent(adapter, evt("fake", "same")),
    ).resolves.toBeUndefined();
    expect(second).toHaveBeenCalledTimes(1);
    expect(errSpy).toHaveBeenCalledWith(
      '[channel] platform-event handler for "fake" failed:',
      expect.any(Error),
    );

    await adapter.getSink().onTurn({
      conversationKey: "c",
      replyTarget: {},
      userText: "hi",
      platform: "fake",
      eventId: "same",
    });
    expect(onMessage).toHaveBeenCalledTimes(1);
  } finally {
    errSpy.mockRestore();
    await channel.ɵruntime.stop();
  }
});
