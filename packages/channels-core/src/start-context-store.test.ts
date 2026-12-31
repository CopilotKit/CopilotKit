import { describe, it, expect } from "vitest";
import { createChannel } from "./create-channel.js";
import { FakeAdapter } from "./testing/fake-adapter.js";
import { MemoryStore } from "./state/memory-store.js";
import type { AdapterStartContext, IngressSink } from "./platform-adapter.js";

class RecordingAdapter extends FakeAdapter {
  startCtx: AdapterStartContext | undefined;
  override async start(
    sink: IngressSink,
    ctx?: AdapterStartContext,
  ): Promise<void> {
    this.startCtx = ctx;
    return super.start(sink);
  }
}

describe("adapter start context", () => {
  it("adapters receive the resolved stateStore in start context", async () => {
    const adapter = new MemoryStore();
    const platform = new RecordingAdapter();
    const channel = createChannel({
      name: "ctx-channel",
      identifyUser: "platform",
      adapters: [platform],
      store: { adapter },
    });
    await channel.ɵruntime.start();
    expect(platform.startCtx?.stateStore).toBe(adapter);
    expect(platform.startCtx?.channelName).toBe("ctx-channel");
  });
});
