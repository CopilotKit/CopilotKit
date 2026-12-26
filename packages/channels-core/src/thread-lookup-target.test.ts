import { describe, it, expect } from "vitest";
import { Thread } from "./thread.js";
import type { ThreadDeps } from "./thread.js";
import type { ProviderActor } from "@copilotkit/channels-ui";
import type { UserQuery } from "./platform-adapter.js";
import { MemoryStore } from "./state/memory-store.js";
import { FakeAdapter } from "./testing/fake-adapter.js";
import { ActionRegistry } from "./action-registry.js";
import { InMemoryActionStore } from "./action-store.js";

class RecordingAdapter extends FakeAdapter {
  queries: UserQuery[] = [];
  override async lookupUser(q: UserQuery): Promise<ProviderActor | undefined> {
    this.queries.push(q);
    return undefined;
  }
}

describe("Thread.lookupUser", () => {
  it("lookupUser hands the adapter the thread's reply target", async () => {
    const adapter = new RecordingAdapter();
    const replyTarget = { workspace: "w1" };
    const deps: ThreadDeps = {
      adapter,
      replyTarget,
      conversationKey: "c1",
      channelName: "test",
      threadId: "c1",
      registry: new ActionRegistry({ store: new InMemoryActionStore() }),
      agentFactory: (id) => {
        throw new Error(`agentFactory not needed in this test: ${id}`);
      },
      tools: new Map(),
      toolDescriptors: [],
      context: [],
      registerWaiter: () => () => {},
      reserveChoiceControls: () => () => {},
      interruptHandlers: new Map(),
      state: new MemoryStore(),
      user: null,
      actor: { id: "actor", kind: "unknown" },
    };
    await new Thread(deps).lookupUser("alice");
    expect(adapter.queries).toHaveLength(1);
    expect(adapter.queries[0]?.query).toBe("alice");
    expect(adapter.queries[0]?.target).toBe(replyTarget);
  });
});
