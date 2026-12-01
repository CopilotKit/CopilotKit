import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockSocket } from "./test-utils";

const sockets: MockSocket[] = [];
vi.mock("phoenix", () => ({
  Socket: class extends MockSocket {
    constructor(url: string, opts: Record<string, unknown>) {
      super(url, opts);
      sockets.push(this);
    }
  },
}));

const { IntelligenceAgent } = await import("../intelligence-agent");
const { getIntelligenceRunHistory } =
  await import("../intelligence-run-history");

const credentials = {
  threadId: "t",
  runId: null,
  joinToken: "token",
  runHistoryVersion: 1,
  realtime: { clientUrl: "ws://example/client", topic: "thread:t" },
};
const snapshot = (id: string) => ({
  type: "MESSAGES_SNAPSHOT",
  messages: [{ id, role: "assistant", content: id }],
});
const history = (older: string | null, newer: string, hasNewer = false) => ({
  runHistory: {
    version: 1,
    olderCursor: older,
    newerCursor: newer,
    watermark: null,
    hasNewer,
  },
});
function setup() {
  const fetch = vi
    .fn()
    .mockImplementation(async () => Response.json(credentials));
  const agent = new IntelligenceAgent({
    agentId: "a",
    url: "ws://example/client",
    runtimeUrl: "https://example",
    fetch,
  });
  agent.threadId = "t";
  return { agent, fetch };
}
async function channel(index: number) {
  await vi.waitFor(() =>
    expect(sockets[index]?.channels[0]?.joinCount).toBe(1),
  );
  const channel = sockets[index]!.channels[0]!;
  channel.triggerJoin("ok");
  return channel;
}
describe("Intelligence run history", () => {
  beforeEach(() => {
    sockets.length = 0;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it("reads older messages on an isolated authenticated channel without changing live state or the reconnect cursor", async () => {
    const { agent, fetch } = setup();
    const store = getIntelligenceRunHistory(agent)!;
    const connect = agent.connectAgent();
    const live = await channel(0);
    expect(live.params.run_history).toEqual({ version: 1 });
    live.serverPush("ag_ui_event", snapshot("new"));
    live.serverPush("replay_complete", history("cursor-2", "cursor-3"));
    live.serverPush("stream_idle", {});
    await connect;
    expect(store.getSnapshot().hasOlder).toBe(true);
    const older = store.loadOlder();
    const concurrent = store.loadOlder();
    const previous = await channel(1);
    expect(previous.params.run_history).toEqual({
      version: 1,
      before: "cursor-2",
    });
    previous.serverPush("ag_ui_event", snapshot("old"));
    previous.serverPush("ag_ui_event", {
      type: "STATE_SNAPSHOT",
      snapshot: { stale: true },
    });
    previous.serverPush("replay_complete", history(null, "cursor-1"));
    await Promise.all([older, concurrent]);
    expect(agent.messages.map((m) => m.id)).toEqual(["new"]);
    expect(store.getSnapshot().olderMessages.map((m) => m.id)).toEqual(["old"]);
    expect(store.getSnapshot().hasOlder).toBe(false);
    expect(agent.state).toEqual({});
    const cached = agent.connectAgent();
    const next = await channel(2);
    expect(next.params.run_history).toEqual({ version: 1, after: "cursor-3" });
    next.serverPush("replay_complete", history(null, "cursor-3"));
    next.serverPush("stream_idle", {});
    await cached;
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it("fills a cached gap across multiple pages before following live events", async () => {
    const { agent } = setup();
    const first = agent.connectAgent();
    const initial = await channel(0);
    initial.serverPush("replay_complete", history(null, "r1"));
    initial.serverPush("stream_idle", {});
    await first;
    const catchup = agent.connectAgent();
    const second = await channel(1);
    second.serverPush("ag_ui_event", snapshot("middle"));
    second.serverPush("replay_complete", history(null, "r2", true));
    const third = await channel(2);
    expect(third.params.run_history).toEqual({ version: 1, after: "r2" });
    third.serverPush("ag_ui_event", {
      type: "RUN_STARTED",
      runId: "r3",
      threadId: "t",
      input: { messages: [{ id: "last", role: "user", content: "last" }] },
    });
    third.serverPush("replay_complete", history(null, "r3"));
    third.serverPush("stream_idle", {});
    await catchup;
    expect(agent.messages.map((m) => m.id)).toEqual(["middle", "last"]);
  });
  it("keeps the old gateway connection to one request, without exposing a page action", async () => {
    const { agent, fetch } = setup();
    const done = agent.connectAgent();
    const initial = await channel(0);
    initial.serverPush("ag_ui_event", snapshot("old-server"));
    initial.serverPush("replay_complete", { latestEventId: "legacy" });
    initial.serverPush("stream_idle", {});
    await done;
    expect(agent.messages[0]?.id).toBe("old-server");
    const store = getIntelligenceRunHistory(agent)!;
    expect(store.getSnapshot().negotiated).toBe(false);
    await store.loadOlder();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
