import { describe, it, expect, vi } from "vitest";
import { createChannel, FakeAdapter } from "@copilotkit/channels";
import { CopilotKitIntelligence } from "../../intelligence-platform";
import { ChannelManager } from "../channel-manager";
import type { ActivateChannelEngine, ChannelsHandle } from "../channel-manager";

function fakeIntelligence(): CopilotKitIntelligence {
  return new CopilotKitIntelligence({
    apiUrl: "https://runtime.example",
    wsUrl: "wss://runtime.example",
    apiKey: "cpk-42_short_long",
  });
}

function fakeHandle(): ChannelsHandle {
  return { metadata: {}, stop: vi.fn(async () => {}) };
}

describe("ChannelManager direct-only channels", () => {
  it("a managed:false channel starts its direct adapters with no gateway call", async () => {
    const direct = new FakeAdapter({ platform: "direct" });
    const channel = createChannel({
      identifyUser: "platform",
      name: "x",
      managed: false,
      adapters: [direct],
    });
    const engine = vi.fn<ActivateChannelEngine>(async () => fakeHandle());
    const mgr = new ChannelManager({
      intelligence: fakeIntelligence(),
      channels: [channel],
      activateChannel: engine,
    });

    await mgr.ready();

    expect(engine).toHaveBeenCalledTimes(0);
    expect(direct.started).toBe(true);
  });

  it("a managed:false channel reports online after its adapters start", async () => {
    const channel = createChannel({
      identifyUser: "platform",
      name: "x",
      managed: false,
      adapters: [new FakeAdapter({ platform: "direct" })],
    });
    const mgr = new ChannelManager({
      intelligence: fakeIntelligence(),
      channels: [channel],
      activateChannel: async () => fakeHandle(),
    });

    await mgr.ready();

    expect(mgr.status().channels.x).toBe("online");
  });

  it("a managed:false channel whose adapter fails reports error", async () => {
    const channel = createChannel({
      identifyUser: "platform",
      name: "x",
      managed: false,
      adapters: [new FakeAdapter({ platform: "direct", failStart: true })],
    });
    const mgr = new ChannelManager({
      intelligence: fakeIntelligence(),
      channels: [channel],
      activateChannel: async () => fakeHandle(),
      log: () => {},
    });

    await expect(mgr.ready()).rejects.toBeDefined();
    expect(mgr.status().channels.x).toBe("error");
  });

  it("a managed and a managed:false channel side by side: only the managed one activates", async () => {
    const managed = createChannel({ identifyUser: "platform", name: "m" });
    const direct = new FakeAdapter({ platform: "direct" });
    const directOnly = createChannel({
      identifyUser: "platform",
      name: "d",
      managed: false,
      adapters: [direct],
    });
    const engine = vi.fn<ActivateChannelEngine>(async () => fakeHandle());
    const mgr = new ChannelManager({
      intelligence: fakeIntelligence(),
      channels: [managed, directOnly],
      activateChannel: engine,
    });

    await mgr.ready();

    expect(engine).toHaveBeenCalledTimes(1);
    expect(engine.mock.calls[0]![1]).toBe(managed);
    expect(direct.started).toBe(true);
    expect(mgr.status().channels).toEqual({ m: "online", d: "online" });
  });
});

class CountingAdapter extends FakeAdapter {
  stopCalls = 0;
  private gate?: Promise<void>;
  releaseStart?: () => void;

  constructor(opts: { platform?: string; deferStart?: boolean } = {}) {
    super({ platform: opts.platform ?? "direct" });
    if (opts.deferStart) {
      this.gate = new Promise<void>((resolve) => {
        this.releaseStart = resolve;
      });
    }
  }

  override async start(
    sink: Parameters<FakeAdapter["start"]>[0],
  ): Promise<void> {
    await this.gate;
    await super.start(sink);
  }

  override async stop(): Promise<void> {
    this.stopCalls += 1;
    await super.stop();
  }
}

describe("ChannelManager direct-only teardown and memory", () => {
  it("stop() tears down a started managed:false channel's adapters and reports stopped", async () => {
    const direct = new CountingAdapter();
    const channel = createChannel({
      identifyUser: "platform",
      name: "x",
      managed: false,
      adapters: [direct],
    });
    const mgr = new ChannelManager({
      intelligence: fakeIntelligence(),
      channels: [channel],
      activateChannel: async () => fakeHandle(),
    });

    await mgr.ready();
    expect(mgr.status().channels.x).toBe("online");
    await mgr.stop();

    expect(direct.stopCalls).toBe(1);
    expect(mgr.status().channels.x).toBe("stopped");
  });

  it("stop() racing an in-flight direct start settles ready(), stops the adapter once, and stays stopped", async () => {
    const direct = new CountingAdapter({ deferStart: true });
    const channel = createChannel({
      identifyUser: "platform",
      name: "x",
      managed: false,
      adapters: [direct],
    });
    const mgr = new ChannelManager({
      intelligence: fakeIntelligence(),
      channels: [channel],
      activateChannel: async () => fakeHandle(),
    });

    const ready = mgr.ready();
    await mgr.stop();
    direct.releaseStart!();
    await ready;
    await mgr.stop();

    expect(mgr.status().channels.x).toBe("stopped");
    expect(direct.stopCalls).toBe(1);
  });

  it("enables Intelligence memory for a managed channel but not a managed:false one", async () => {
    const managed = createChannel({ identifyUser: "platform", name: "m" });
    const directOnly = createChannel({
      identifyUser: "platform",
      name: "d",
      managed: false,
      adapters: [new FakeAdapter({ platform: "direct" })],
    });
    const managedSpy = vi.spyOn(managed.ɵruntime, "enableIntelligenceMemory");
    const directSpy = vi.spyOn(directOnly.ɵruntime, "enableIntelligenceMemory");
    const mgr = new ChannelManager({
      intelligence: fakeIntelligence(),
      channels: [managed, directOnly],
      activateChannel: async () => fakeHandle(),
    });

    await mgr.ready();

    expect(managedSpy).toHaveBeenCalledTimes(1);
    expect(directSpy).not.toHaveBeenCalled();
  });
});
