import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockSocket } from "./test-utils";
import type { AbstractAgent } from "@ag-ui/client";
import type { RunHistoryStore } from "../intelligence-run-history";
import { ɵInterruptState, ɵgetAgentInterruptState } from "../interrupt-state";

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
const { ProxiedCopilotRuntimeAgent } = await import("../agent");
const { CopilotKitCore } = await import("../core");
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
const projectedSnapshot = (
  id: string,
  mode: "replace" | "append" = "replace",
) => ({
  ...snapshot(id),
  metadata: { cpki_run_history_page: mode },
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
function setup(paged = true) {
  const fetch = vi
    .fn()
    .mockImplementation(async (_url: unknown, _init: RequestInit) =>
      Response.json(credentials),
    );
  const agent = new IntelligenceAgent({
    ...(paged ? { intelligenceRunHistory: "paged" as const } : {}),
    agentId: "a",
    url: "ws://example/client",
    runtimeUrl: "https://example",
    fetch,
  });
  agent.threadId = "t";
  return { agent, fetch };
}
async function joinedChannel(index: number) {
  await vi.waitFor(() =>
    expect(sockets[index]?.channels[0]?.joinCount, "join socket " + index).toBe(
      1,
    ),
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
    vi.unstubAllGlobals();
  });
  it("reads older messages on an isolated authenticated channel without changing live state or the reconnect cursor", async () => {
    const { agent, fetch } = setup();
    const store = getIntelligenceRunHistory(agent)!;
    const connect = agent.connectAgent();
    const live = await joinedChannel(0);
    expect(live.params.run_history).toEqual({ version: 1 });
    live.serverPush("ag_ui_event", {
      ...snapshot("new"),
      metadata: { cpki_run_history_page: "replace" },
    });
    live.serverPush("replay_complete", history("cursor-2", "cursor-3"));
    live.serverPush("stream_idle", {});
    await connect;
    expect(store.getSnapshot().hasOlder).toBe(true);
    // Hermes and older web engines can fill random bytes without crypto.randomUUID.
    vi.stubGlobal("crypto", {
      getRandomValues: crypto.getRandomValues.bind(crypto),
    });
    const older = store.loadOlder();
    const concurrent = store.loadOlder();
    const previous = await joinedChannel(1);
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
    const next = await joinedChannel(2);
    expect(next.params.run_history).toEqual({ version: 1, after: "cursor-3" });
    next.serverPush("replay_complete", history(null, "cursor-3"));
    next.serverPush("stream_idle", {});
    await cached;
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it.each(["replace", "append"] as const)(
    "reopens a clone captured before AG-UI publishes a %s checkpoint",
    async (mode) => {
      const { agent, fetch } = setup();
      const first = agent.connectAgent();
      const initial = await joinedChannel(0);
      initial.serverPush("ag_ui_event", projectedSnapshot("one"));
      initial.serverPush("replay_complete", history("r0", "r1"));
      initial.serverPush("stream_idle", {});
      await first;

      let resume!: () => void;
      const pause = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const seen = vi.fn();
      const next = agent.connectAgent(
        {},
        {
          onMessagesSnapshotEvent: async () => {
            seen();
            await pause;
          },
        },
      );
      const channel = await joinedChannel(1);
      channel.serverPush("ag_ui_event", projectedSnapshot("two", mode));
      channel.serverPush("replay_complete", {
        runHistory: {
          ...history("older", "r2").runHistory,
          resetView: mode === "replace",
        },
      });
      await vi.waitFor(() => expect(seen).toHaveBeenCalled());
      const copy = agent.clone();
      expect(copy.messages.map((m) => m.id)).toEqual(["one"]);
      channel.serverPush("stream_idle", {});
      resume();
      await next;

      // The copy still has the old rows. Its next run must first restore them.
      const sent = fetch.mock.calls.length;
      fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
      await expect(copy.runAgent()).rejects.toThrow("Reopen the thread");
      expect(fetch).toHaveBeenCalledTimes(sent);
      fetch
        .mockReset()
        .mockImplementation(async () => Response.json(credentials));
      const restore = copy.connectAgent();
      const restored = await joinedChannel(2);
      expect(restored.sentJoinParams?.run_history).toEqual({ version: 1 });
      expect(restored.sentJoinParams?.last_seen_event_id).toBeNull();
      restored.serverPush("ag_ui_event", projectedSnapshot("two"));
      restored.serverPush("replay_complete", history("older", "r2"));
      restored.serverPush("stream_idle", {});
      await restore;
      expect(copy.messages.map((m) => m.id)).toEqual(["two"]);
    },
  );
  it("restores a clone made by the history observer before a checkpoint publishes its state", async () => {
    const { agent } = setup();
    agent.setMessages(snapshot("prior").messages as never);
    let copy: ReturnType<typeof agent.clone> | undefined;
    const unsubscribe = agent.intelligenceRunHistory.subscribe(() => {
      if (agent.intelligenceRunHistory.getSnapshot().negotiated)
        copy ??= agent.clone();
    });
    const open = agent.connectAgent();
    const ch = await joinedChannel(0);
    ch.serverPush("ag_ui_event", projectedSnapshot("accepted"));
    ch.serverPush("ag_ui_event", {
      type: "STATE_SNAPSHOT",
      snapshot: { page: 2 },
    });
    ch.serverPush("replay_complete", history("older", "r2"));
    ch.serverPush("stream_idle", {});
    await open;
    unsubscribe();
    expect(agent.state).toEqual({ page: 2 });
    expect(copy?.state).toEqual({});
    expect(copy?.messages.map((m) => m.id)).toEqual(["prior"]);
    const retry = copy!.connectAgent();
    const next = await joinedChannel(1);
    expect(next.sentJoinParams?.run_history).toEqual({ version: 1 });
    next.serverPush("ag_ui_event", projectedSnapshot("accepted"));
    next.serverPush("ag_ui_event", {
      type: "STATE_SNAPSHOT",
      snapshot: { page: 2 },
    });
    next.serverPush("replay_complete", history("older", "r2"));
    next.serverPush("stream_idle", {});
    await retry;
    expect(copy?.messages.map((m) => m.id)).toEqual(["accepted"]);
    expect(copy?.state).toEqual({ page: 2 });
    const stored = agent.clone();
    const cached = stored.connectAgent();
    const latest = await joinedChannel(2);
    expect(latest.sentJoinParams?.run_history).toEqual({
      version: 1,
      after: "r2",
    });
    latest.serverPush("replay_complete", history(null, "r2"));
    latest.serverPush("stream_idle", {});
    await cached;
  });
  it("keeps clones taken before the first checkpoint from inheriting its raw cursor", async () => {
    const { agent } = setup();
    const open = agent.connectAgent();
    const initial = await joinedChannel(0);
    const copy = agent.clone();
    copy.threadId = agent.threadId;
    initial.serverPush("ag_ui_event", {
      ...snapshot("one"),
      metadata: { cpki_run_history_page: "replace", cpki_event_id: "raw-last" },
    });
    initial.serverPush("replay_complete", {
      ...history("older", "r1"),
      latestEventId: "raw-last",
    });
    initial.serverPush("stream_idle", { latestEventId: "raw-last" });
    await open;
    const restore = copy.connectAgent();
    const ch = await joinedChannel(1);
    expect(ch.sentJoinParams?.last_seen_event_id).toBeNull();
    expect(ch.sentJoinParams?.run_history).toEqual({ version: 1 });
    ch.serverPush("ag_ui_event", projectedSnapshot("one"));
    ch.serverPush("replay_complete", history("older", "r1"));
    ch.serverPush("stream_idle", {});
    await restore;
    expect(copy.messages.map((m) => m.id)).toEqual(["one"]);
  });

  it("restores a detached proxy whose delegate finishes reducing after mirroring stopped", async () => {
    const { fetch } = setup();
    const agent = new ProxiedCopilotRuntimeAgent({
      runtimeUrl: "https://example",
      agentId: "a",
      runtimeMode: "intelligence",
      transport: "rest",
      intelligence: { wsUrl: "ws://example" },
      fetch: fetch as typeof globalThis.fetch,
    });
    agent.threadId = "t";
    const paged = { intelligenceRunHistory: "paged" as const };
    const start = agent.connectAgent(paged);
    const cold = await joinedChannel(0);
    cold.serverPush("ag_ui_event", projectedSnapshot("current"));
    cold.serverPush("replay_complete", history("old", "r1"));
    cold.serverPush("stream_idle", {});
    await start;

    let release!: () => void;
    const wait = new Promise<void>((r) => {
      release = r;
    });
    const entered = vi.fn();
    const update = agent.connectAgent(paged, {
      onMessagesSnapshotEvent: async () => {
        entered();
        await wait;
      },
    });
    const next = await joinedChannel(1);
    next.serverPush("ag_ui_event", projectedSnapshot("queued", "append"));
    next.serverPush("replay_complete", history("old", "r2"));
    await vi.waitFor(() => expect(entered).toHaveBeenCalled());
    const detach = agent.detachActiveRun();
    release();
    await Promise.all([update, detach]);
    expect(agent.messages.map((m) => m.id)).toEqual(["current"]);
    const copy = agent.clone();
    const fromCopy = copy.connectAgent(paged);
    const ch = await joinedChannel(2);
    expect(ch.sentJoinParams?.run_history).toEqual({ version: 1 });
    expect(ch.sentJoinParams?.last_seen_event_id).toBeNull();
    ch.serverPush("ag_ui_event", projectedSnapshot("restored"));
    ch.serverPush("replay_complete", history("old", "r2"));
    ch.serverPush("stream_idle", {});
    await fromCopy;
    expect(copy.messages.map((m) => m.id)).toEqual(["restored"]);
  });
  it("keeps an applied interrupt when a proxy detaches and reuses its checkpoint", async () => {
    const { fetch } = setup();
    const proxy = new ProxiedCopilotRuntimeAgent({
      runtimeUrl: "https://example",
      agentId: "a",
      runtimeMode: "intelligence",
      transport: "rest",
      intelligence: { wsUrl: "ws://example" },
      fetch: fetch as typeof globalThis.fetch,
    });
    proxy.threadId = "t";
    const paged = { intelligenceRunHistory: "paged" as const };
    let delegate: AbstractAgent | undefined;
    const open = proxy.connectAgent(paged, {
      onRunFinishedEvent: ({ agent }) => {
        delegate = agent;
      },
    });
    const cold = await joinedChannel(0);
    const run = { threadId: "t", runId: "r1" };
    const interrupt = { id: "decision", reason: "review" };
    cold.serverPush("ag_ui_event", { type: "RUN_STARTED", ...run });
    cold.serverPush("ag_ui_event", projectedSnapshot("visible"));
    cold.serverPush("ag_ui_event", {
      type: "RUN_FINISHED",
      ...run,
      outcome: { type: "interrupt", interrupts: [interrupt] },
    });
    cold.serverPush("replay_complete", history("older", "r1"));
    await vi.waitFor(() =>
      expect(delegate?.pendingInterrupts.map((i) => i.id)).toEqual([
        "decision",
      ]),
    );
    await proxy.detachActiveRun();
    await open;
    const restore = proxy.connectAgent(paged);
    const ch = await joinedChannel(1);
    expect(ch.sentJoinParams?.run_history).toEqual({ version: 1, after: "r1" });
    ch.serverPush("replay_complete", history("older", "r1"));
    ch.serverPush("stream_idle", {});
    await restore;
    expect(proxy.pendingInterrupts.map((i) => i.id)).toEqual(["decision"]);
  });

  it("finishes applying a confirmed page after a legacy connection refreshes into paged history", async () => {
    const { agent, fetch } = setup();
    fetch.mockResolvedValueOnce(
      Response.json({ ...credentials, runHistoryVersion: undefined }),
    );
    let release!: () => void;
    const pause = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = vi.fn();
    const open = agent.connectAgent(
      {},
      {
        onMessagesSnapshotEvent: async () => {
          entered();
          await pause;
        },
      },
    );
    const failure = vi.fn();
    const done = open.catch(failure);
    const legacy = await joinedChannel(0);
    expect(legacy.sentJoinParams?.run_history).toBeUndefined();
    for (let i = 0; i < 5; i++)
      sockets[0]!.triggerError(new Error("reconnect"));
    const upgraded = await joinedChannel(1);
    expect(upgraded.sentJoinParams?.run_history).toEqual({ version: 1 });
    fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
    upgraded.serverPush("ag_ui_event", projectedSnapshot("accepted"));
    upgraded.serverPush("replay_complete", history("before", "r2", true));
    try {
      await vi.waitFor(() => expect(entered).toHaveBeenCalled());
      expect(failure).not.toHaveBeenCalled();
    } finally {
      release();
      await done;
    }
    expect(failure).toHaveBeenCalledOnce();
    expect(agent.messages.map((m) => m.id)).toEqual(["accepted"]);
  });

  it("requires a fresh baseline after an accepted page fails inside an AG-UI subscriber", async () => {
    const { agent } = setup();
    agent.setMessages(snapshot("prior").messages as never);
    const open = agent.connectAgent(
      {},
      {
        onMessagesChanged: () => {
          throw new Error("consumer failed");
        },
      },
    );
    const rejected = expect(open).rejects.toThrow("consumer failed");
    const ch = await joinedChannel(0);
    ch.serverPush("ag_ui_event", projectedSnapshot("replacement"));
    ch.serverPush("ag_ui_event", {
      type: "STATE_SNAPSHOT",
      snapshot: { newState: true },
    });
    ch.serverPush("replay_complete", history("older", "latest"));
    ch.serverPush("stream_idle", {});
    await rejected;
    expect(agent.messages.map((m) => m.id)).toEqual(["replacement"]);
    expect(agent.state).toEqual({});
    const copy = agent.clone();
    const restore = copy.connectAgent();
    const next = await joinedChannel(1);
    expect(next.sentJoinParams?.run_history).toEqual({ version: 1 });
    next.serverPush("ag_ui_event", projectedSnapshot("replacement"));
    next.serverPush("replay_complete", history("older", "latest"));
    next.serverPush("stream_idle", {});
    await restore;
    expect(copy.messages.map((m) => m.id)).toEqual(["replacement"]);
  });
  it.each([
    "silent",
    "progress",
    "rejoin",
    "confirmed",
    "clock rollback",
    "normal close",
  ] as const)(
    "bounds an unconfirmed join by replay inactivity (%s)",
    async (mode) => {
      const { agent } = setup();
      vi.useFakeTimers();
      try {
        const open = agent.connectAgent();
        const outcome = vi.fn();
        const completed = open.then(
          () => outcome("done"),
          (error: Error) => outcome(error.message),
        );
        await vi.advanceTimersByTimeAsync(0);
        const channel = sockets[0]!.channels[0]!;
        expect(channel.joinCount).toBe(1);
        channel.triggerJoin("ok");
        if (mode === "clock rollback") {
          vi.setSystemTime(Date.now() - 600_000);
        }
        if (mode === "normal close") {
          channel.serverPush("phx_error", {});
          sockets[0]!.triggerClose({ code: 1000 });
        }
        if (mode === "progress") {
          for (let frame = 0; frame < 3; frame++) {
            await vi.advanceTimersByTimeAsync(45_000);
            channel.serverPush(
              "ag_ui_event",
              projectedSnapshot("item-" + frame),
            );
          }
        }
        if (mode === "rejoin" || mode === "confirmed") {
          channel.serverPush("replay_complete", history(null, "r1"));
          await vi.advanceTimersByTimeAsync(120_000);
          expect(outcome).not.toHaveBeenCalled();
          if (mode === "confirmed") {
            channel.serverPush("stream_idle", {});
            await completed;
            expect(outcome).toHaveBeenCalledWith("done");
            return;
          }
          channel.serverPush("phx_error", {});
          channel.join().trigger("ok");
        }
        await vi.advanceTimersByTimeAsync(59_999);
        expect(outcome).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(outcome).toHaveBeenCalledWith(
          expect.stringContaining("checkpoint"),
        );
        await completed;
        expect(channel.left).toBe(true);
        expect(agent.messages).toEqual([]);
      } finally {
        await agent.detachActiveRun();
        vi.useRealTimers();
      }
    },
  );
  it("finishes an older page that sends frames for longer than one checkpoint interval", async () => {
    const { agent } = setup();
    const open = agent.connectAgent();
    const initial = await joinedChannel(0);
    initial.serverPush("ag_ui_event", projectedSnapshot("current"));
    initial.serverPush("replay_complete", history("before", "latest"));
    initial.serverPush("stream_idle", {});
    await open;

    vi.useFakeTimers();
    try {
      const older = agent.intelligenceRunHistory.loadOlder();
      const outcome = vi.fn();
      const done = older.then(
        () => outcome("passed"),
        (error) => outcome(error.message),
      );
      const ch = await joinedChannel(1);
      for (const id of ["old", "earliest"]) {
        await vi.advanceTimersByTimeAsync(45_000);
        ch.serverPush("ag_ui_event", snapshot(id));
      }
      expect(outcome).not.toHaveBeenCalled();
      ch.serverPush("replay_complete", history(null, "before"));
      await done;
      expect(outcome).toHaveBeenCalledWith("passed");
      expect(
        agent.intelligenceRunHistory
          .getSnapshot()
          .olderMessages.map((m) => m.id),
      ).toEqual(["earliest"]);
      expect(agent.messages.map((m) => m.id)).toEqual(["current"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fills a cached gap across multiple pages before following live events", async () => {
    const { agent } = setup();
    const first = agent.connectAgent();
    const initial = await joinedChannel(0);
    initial.serverPush("replay_complete", history(null, "r1"));
    initial.serverPush("stream_idle", {});
    await first;
    const catchup = agent.connectAgent();
    const second = await joinedChannel(1);
    second.serverPush("ag_ui_event", snapshot("middle"));
    second.serverPush("replay_complete", history(null, "r2", true));
    const third = await joinedChannel(2);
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
  it("stops a cached join when the server claims another page without advancing", async () => {
    const { agent, fetch } = setup();
    const first = agent.connectAgent();
    const cold = await joinedChannel(0);
    cold.serverPush("ag_ui_event", {
      ...snapshot("current"),
      metadata: { cpki_run_history_page: "replace" },
    });
    cold.serverPush("replay_complete", history(null, "8"));
    cold.serverPush("stream_idle", {});
    await first;
    const expected = expect(agent.connectAgent()).rejects.toThrow(
      "did not advance",
    );
    const cached = await joinedChannel(1);
    expect(cached.params.run_history).toEqual({ version: 1, after: "8" });
    cached.serverPush("replay_complete", history(null, "8", true));
    await expected;
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(sockets).toHaveLength(2);
    expect(agent.messages.map((message) => message.id)).toEqual(["current"]);
  });
  it("merges append pages, replaces a revised view, and resumes a live frame by run and sequence", async () => {
    const { agent } = setup();
    const store = getIntelligenceRunHistory(agent)!;
    const page = (id: string, mode: "replace" | "append") => ({
      ...snapshot(id),
      metadata: { cpki_run_history_page: mode },
    });
    const first = agent.connectAgent();
    const cold = await joinedChannel(0);
    cold.serverPush("ag_ui_event", page("m1", "replace"));
    cold.serverPush("replay_complete", {
      runHistory: { ...history("r0", "r1").runHistory, revision: "a" },
    });
    cold.serverPush("stream_idle", {});
    await first;

    const second = agent.connectAgent();
    const delta = await joinedChannel(1);
    expect(delta.params.run_history).toEqual({
      version: 1,
      after: "r1",
      revision: "a",
    });
    delta.serverPush("ag_ui_event", page("m2", "append"));
    delta.serverPush("replay_complete", {
      runHistory: { ...history("r1", "r2").runHistory, revision: "a" },
    });
    delta.serverPush("ag_ui_event", {
      type: "RUN_STARTED",
      runId: "r3",
      threadId: "t",
      metadata: { cpki_event_id: "ev3", cpki_event_seq: 1 },
    });
    expect(delta.params.run_history).toEqual({
      version: 1,
      watermark: { runId: "r3", eventId: "ev3", seq: 1 },
      revision: "a",
    });
    delta.serverPush("stream_idle", {});
    await second;
    expect(agent.messages.map((message) => message.id)).toEqual(["m1", "m2"]);

    const refreshed = agent.connectAgent();
    const changed = await joinedChannel(2);
    changed.serverPush("ag_ui_event", page("edited", "replace"));
    changed.serverPush("replay_complete", {
      runHistory: {
        ...history(null, "r3").runHistory,
        revision: "b",
        resetView: true,
      },
    });
    changed.serverPush("stream_idle", {});
    await refreshed;
    expect(agent.messages.map((message) => message.id)).toEqual(["edited"]);
    expect(store.getSnapshot().hasOlder).toBe(false);
  });

  it("requests a fresh baseline when an archived watermark no longer exists", async () => {
    const { agent, fetch } = setup();
    const cold = agent.connectAgent();
    const initial = await joinedChannel(0);
    initial.serverPush("ag_ui_event", snapshot("stale"));
    initial.serverPush("replay_complete", {
      runHistory: {
        ...history("r0", "r1").runHistory,
        watermark: { runId: "r2", eventId: "expired" },
      },
    });
    initial.serverPush("stream_idle", {});
    await cold;
    const retry = agent.connectAgent();
    const seen = await joinedChannel(1);
    expect(JSON.parse(String(fetch.mock.calls[1]![1].body)).messages).toEqual(
      [],
    );
    expect(seen.params.run_history.watermark.eventId).toBe("expired");
    seen.serverPush("replay_failed", {
      reason: "archive_watermark_unknown",
      retryable: false,
    });
    const fresh = await joinedChannel(2);
    expect(fresh.params.run_history).toEqual({ version: 1 });
    expect(fresh.params.last_seen_event_id).toBeNull();
    fresh.serverPush("ag_ui_event", {
      ...snapshot("fresh"),
      metadata: { cpki_run_history_page: "replace" },
    });
    fresh.serverPush("replay_complete", history(null, "r2"));
    fresh.serverPush("stream_idle", {});
    await retry;
    expect(agent.messages.map((message) => message.id)).toEqual(["fresh"]);
  });
  it.each(["503", "204", "invalid checkpoint", "failed replay"])(
    "keeps the last complete view when an unknown watermark refresh returns %s",
    async (failure) => {
      const { agent, fetch } = setup(),
        store = agent.intelligenceRunHistory;
      const initial = agent.connectAgent();
      const first = await joinedChannel(0);
      first.serverPush("ag_ui_event", {
        ...snapshot("m1"),
        metadata: {
          cpki_run_history_page: "replace",
          cpki_event_id: "old-durable",
        },
      });
      first.serverPush("replay_complete", {
        latestEventId: "old-durable",
        runHistory: {
          ...history("previous", "r1").runHistory,
          watermark: { runId: "r2", eventId: "expired" },
        },
      });
      first.serverPush("stream_idle", {});
      await initial;
      const prior = store.getSnapshot();
      const fails = expect(agent.connectAgent()).rejects.toThrow();
      const resumed = await joinedChannel(1);
      expect(resumed.params.run_history.watermark.eventId).toBe("expired");
      if (failure === "503" || failure === "204")
        fetch.mockResolvedValueOnce(
          new Response(null, { status: Number(failure) }),
        );
      resumed.serverPush("ag_ui_event", snapshot("unconfirmed"));
      resumed.serverPush("replay_failed", {
        reason: "archive_watermark_unknown",
        retryable: false,
      });
      let next = 2;
      if (failure === "invalid checkpoint" || failure === "failed replay") {
        const broken = await joinedChannel(next++);
        expect(broken.params.run_history).toEqual({ version: 1 });
        broken.serverPush("ag_ui_event", {
          ...snapshot("unconfirmed"),
          metadata: { cpki_run_history_page: "replace" },
        });
        if (failure === "failed replay")
          broken.serverPush("replay_failed", {
            reason: "unavailable",
            retryable: false,
          });
        else
          broken.serverPush("replay_complete", {
            runHistory: {
              ...history(null, "invalid", true).runHistory,
              newerCursor: null,
            },
          });
      }
      await fails;
      expect(store.getSnapshot()).toBe(prior);
      expect(agent.messages.map((m) => m.id)).toEqual(["m1"]);
      expect(
        JSON.parse(String(fetch.mock.calls[2]![1].body)).lastSeenEventId,
      ).toBeNull();
      const sent = fetch.mock.calls.length;
      await expect(agent.runAgent()).rejects.toThrow("Reopen the thread");
      expect(fetch).toHaveBeenCalledTimes(sent);
      const clone = agent.clone();
      await expect(clone.runAgent()).rejects.toThrow("Reopen the thread");
      expect(fetch).toHaveBeenCalledTimes(sent);
      const older = store.loadOlder();
      const old = await joinedChannel(next++);
      expect(old.params.run_history).toMatchObject({ before: "previous" });
      old.serverPush("ag_ui_event", snapshot("older"));
      old.serverPush("replay_complete", history(null, "previous"));
      await older;
      expect(store.getSnapshot().olderMessages[0]?.id).toBe("older");
      const reopened = agent.connectAgent();
      const replacement = await joinedChannel(next++);
      expect(replacement.params.run_history).toEqual({ version: 1 });
      replacement.serverPush("ag_ui_event", {
        ...snapshot("latest"),
        metadata: { cpki_run_history_page: "replace" },
      });
      replacement.serverPush(
        "replay_complete",
        history("new-previous", "new-latest"),
      );
      replacement.serverPush("stream_idle", {});
      await reopened;
      expect(store.getSnapshot().olderMessages).toEqual([]);
      expect(agent.messages.map((m) => m.id)).toEqual(["latest"]);
      fetch.mockResolvedValueOnce(
        Response.json({ ...credentials, runId: "safe-run" }),
      );
      const safeRun = agent.runAgent({ runId: "safe-run" });
      const runChannel = await joinedChannel(next++);
      runChannel.serverPush("ag_ui_event", {
        type: "RUN_STARTED",
        threadId: "t",
        runId: "safe-run",
      });
      runChannel.serverPush("ag_ui_event", {
        type: "RUN_FINISHED",
        threadId: "t",
        runId: "safe-run",
      });
      await safeRun;
      const input = JSON.parse(String(fetch.mock.calls.at(-1)![1].body));
      expect(input.forwardedProps.__copilotkitRunHistory).toEqual({
        version: 1,
        fromMessageId: "latest",
      });
      expect(input.messages.map((m: { id: string }) => m.id)).toEqual([
        "latest",
      ]);
    },
  );
  it.each(["empty page", "full replay", "full idle fallback"])(
    "commits the %s after an expired watermark",
    async (mode) => {
      const { agent, fetch } = setup();
      const opened = agent.connectAgent();
      const initial = await joinedChannel(0);
      initial.serverPush("ag_ui_event", {
        ...snapshot("partial"),
        metadata: { cpki_run_history_page: "replace" },
      });
      initial.serverPush("replay_complete", {
        runHistory: {
          ...history("old", "new").runHistory,
          watermark: { runId: "running", eventId: "expired" },
        },
      });
      initial.serverPush("stream_idle", {});
      await opened;
      const restore = agent.connectAgent(),
        expired = await joinedChannel(1);
      if (mode !== "empty page")
        fetch.mockResolvedValueOnce(
          Response.json({ ...credentials, runHistoryVersion: undefined }),
        );
      expired.serverPush("replay_failed", {
        reason: "archive_watermark_unknown",
        retryable: false,
      });
      const next = await joinedChannel(2);
      expect(next.params.last_seen_event_id).toBeNull();
      if (mode === "empty page") {
        expect(next.params.run_history).toEqual({ version: 1 });
        next.serverPush("ag_ui_event", {
          type: "MESSAGES_SNAPSHOT",
          messages: [],
          metadata: {
            cpki_run_history_page: "replace",
            cpki_run_history_model_tail: "known-prefix",
          },
        });
        next.serverPush(
          "replay_complete",
          history("before-empty", "state-run"),
        );
      } else {
        expect(next.params.run_history).toBeUndefined();
        next.serverPush("ag_ui_event", snapshot("entire"));
        if (mode === "full replay") next.serverPush("replay_complete", {});
      }
      next.serverPush("stream_idle", {});
      await restore;
      expect(agent.messages.map((m) => m.id)).toEqual(
        mode === "empty page" ? [] : ["entire"],
      );
      const runId = "safe-after-restore";
      fetch.mockResolvedValueOnce(Response.json({ ...credentials, runId }));
      const run = agent.runAgent({ runId });
      const ch = await joinedChannel(3);
      const body = JSON.parse(String(fetch.mock.calls.at(-1)![1].body));
      expect(body.forwardedProps.__copilotkitRunHistory).toEqual(
        mode === "empty page"
          ? {
              version: 1,
              fromMessageId: null,
              prefixThroughMessageId: "known-prefix",
              observedThroughMessageId: "known-prefix",
            }
          : undefined,
      );
      ch.serverPush("ag_ui_event", {
        type: "RUN_STARTED",
        threadId: "t",
        runId,
      });
      ch.serverPush("ag_ui_event", {
        type: "RUN_FINISHED",
        threadId: "t",
        runId,
      });
      await run;
    },
  );
  it.each(["downgrade", "older page", "explicit full", "no credentials"])(
    "blocks a truncated model input after an unsuccessful %s transition",
    async (mode) => {
      const { agent, fetch } = setup();
      const store = agent.intelligenceRunHistory;
      const prior = agent.connectAgent(),
        cold = await joinedChannel(0);
      cold.serverPush("ag_ui_event", {
        ...snapshot("partial"),
        metadata: { cpki_run_history_page: "replace" },
      });
      cold.serverPush("replay_complete", history("before", "latest"));
      cold.serverPush("stream_idle", {});
      await prior;
      const legacy = { ...credentials, runHistoryVersion: undefined };
      fetch.mockResolvedValueOnce(
        mode === "explicit full"
          ? new Response(null, { status: 503 })
          : mode === "no credentials"
            ? new Response(null, { status: 204 })
            : Response.json(legacy),
      );
      const failure = expect(
        mode === "older page"
          ? store.loadOlder()
          : agent.connectAgent({
              intelligenceRunHistory:
                mode === "explicit full" ? "full" : "paged",
            }),
      ).rejects.toThrow();
      if (mode === "downgrade") {
        const ch = await joinedChannel(1);
        expect(ch.params.run_history).toBeUndefined();
        ch.serverPush("replay_failed", {
          reason: "unavailable",
          retryable: false,
        });
      }
      await failure;
      expect(agent.messages.map((m) => m.id)).toEqual(["partial"]);
      expect(store.getSnapshot()).toMatchObject({
        negotiated: true,
        hasOlder: true,
      });
      const sent = fetch.mock.calls.length;
      await expect(agent.runAgent()).rejects.toThrow("Reopen the thread");
      expect(fetch).toHaveBeenCalledTimes(sent);
      fetch.mockResolvedValueOnce(Response.json(legacy));
      const restore = agent.connectAgent();
      const full = await joinedChannel(mode === "downgrade" ? 2 : 1);
      expect(full.params).toEqual({
        stream_mode: "connect",
        last_seen_event_id: null,
      });
      full.serverPush("ag_ui_event", snapshot("complete"));
      full.serverPush("replay_complete", {});
      full.serverPush("stream_idle", {});
      await restore;
      fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
      await expect(agent.runAgent()).rejects.toThrow("locked");
      const latest = JSON.parse(String(fetch.mock.calls.at(-1)![1].body));
      expect(latest.messages.map((m: { id: string }) => m.id)).toEqual([
        "complete",
      ]);
      expect(latest.forwardedProps.__copilotkitRunHistory).toBeUndefined();
    },
  );
  it("recovers a raw event ID used as a watermark on the first upgraded join", async () => {
    const { agent, fetch } = setup(false);
    fetch.mockResolvedValueOnce(
      Response.json({ ...credentials, runHistoryVersion: undefined }),
    );
    const prior = agent.connectAgent(),
      old = await joinedChannel(0);
    old.serverPush("ag_ui_event", snapshot("legacy"));
    old.serverPush("replay_complete", { latestEventId: "legacy-id" });
    old.serverPush("stream_idle", {});
    await prior;
    const failed = expect(
      agent.connectAgent({ intelligenceRunHistory: "paged" }),
    ).rejects.toThrow("503");
    const upgraded = await joinedChannel(1);
    expect(upgraded.params).toMatchObject({
      last_seen_event_id: "legacy-id",
      run_history: { version: 1 },
    });
    fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
    upgraded.serverPush("replay_failed", {
      reason: "archive_watermark_unknown",
      retryable: false,
    });
    await failed;
    expect(agent.messages.map((m) => m.id)).toEqual(["legacy"]);
    expect(
      JSON.parse(String(fetch.mock.calls[2]![1].body)).lastSeenEventId,
    ).toBeNull();
    const retry = agent.connectAgent({ intelligenceRunHistory: "paged" }),
      fresh = await joinedChannel(2);
    expect(fresh.params).toEqual({
      stream_mode: "connect",
      last_seen_event_id: null,
      run_history: { version: 1 },
    });
    fresh.serverPush("ag_ui_event", {
      ...snapshot("fresh"),
      metadata: { cpki_run_history_page: "replace" },
    });
    fresh.serverPush("replay_complete", history("before", "new"));
    fresh.serverPush("stream_idle", {});
    await retry;
    expect(agent.messages.map((m) => m.id)).toEqual(["fresh"]);
  });
  it("ends the active run when its resume watermark expires and guards the next model call", async () => {
    const { agent, fetch } = setup();
    const open = agent.connectAgent(),
      cold = await joinedChannel(0);
    cold.serverPush("ag_ui_event", {
      ...snapshot("recent"),
      metadata: { cpki_run_history_page: "replace" },
    });
    cold.serverPush("replay_complete", history("before", "latest"));
    cold.serverPush("stream_idle", {});
    await open;
    const runId = "live";
    fetch.mockResolvedValueOnce(Response.json({ ...credentials, runId }));
    const lost = expect(agent.runAgent({ runId })).rejects.toThrow(
      "could not be replayed",
    );
    const run = await joinedChannel(1);
    run.serverPush("ag_ui_event", {
      type: "RUN_STARTED",
      threadId: "t",
      runId,
      metadata: { cpki_event_id: "live-1", cpki_event_seq: 1 },
    });
    for (let i = 0; i < 5; i++)
      sockets[1]!.triggerError(new Error("test disconnect"));
    const resumed = await joinedChannel(2);
    expect(resumed.sentJoinParams).toMatchObject({
      stream_mode: "connect",
      run_history: { watermark: { eventId: "live-1" } },
    });
    resumed.serverPush("replay_failed", {
      reason: "archive_watermark_unknown",
      retryable: false,
    });
    await lost;
    await expect(agent.runAgent()).rejects.toThrow("Reopen the thread");
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(agent.intelligenceRunHistory.getSnapshot().hasOlder).toBe(true);
  });
  it.each(["503", "204", "detach"])(
    "resumes at the last committed page before running a model after %s during catch-up",
    async (mode) => {
      const { agent, fetch } = setup();
      const initial = agent.connectAgent(),
        cold = await joinedChannel(0);
      cold.serverPush("ag_ui_event", {
        ...snapshot("one"),
        metadata: { cpki_run_history_page: "replace" },
      });
      cold.serverPush("replay_complete", history("older", "r1"));
      cold.serverPush("stream_idle", {});
      await initial;
      const restore = agent.connectAgent(),
        result =
          mode === "detach" ? restore : expect(restore).rejects.toThrow();
      const first = await joinedChannel(1);
      expect(first.params.run_history.after).toBe("r1");
      if (mode !== "detach")
        fetch.mockResolvedValueOnce(
          new Response(null, { status: Number(mode) }),
        );
      first.serverPush("ag_ui_event", {
        ...snapshot("two"),
        metadata: { cpki_run_history_page: "append" },
      });
      first.serverPush("replay_complete", history(null, "r2", true));
      if (mode === "detach") {
        await joinedChannel(2);
        await agent.detachActiveRun();
      }
      await result;
      expect(agent.messages.map((m) => m.id)).toEqual(["one", "two"]);
      const sent = fetch.mock.calls.length;
      fetch.mockImplementation(async () => new Response(null, { status: 409 }));
      await expect(agent.runAgent()).rejects.toThrow("Reopen the thread");
      const resumed = agent.clone();
      await expect(resumed.runAgent()).rejects.toThrow("Reopen the thread");
      expect(fetch).toHaveBeenCalledTimes(sent);
      fetch.mockImplementation(async () => Response.json(credentials));
      const next = resumed.connectAgent();
      const c = await joinedChannel(mode === "detach" ? 3 : 2);
      expect(c.params.run_history).toEqual({ version: 1, after: "r2" });
      c.serverPush("ag_ui_event", {
        ...snapshot("three"),
        metadata: { cpki_run_history_page: "append" },
      });
      c.serverPush("replay_complete", history(null, "r3"));
      c.serverPush("stream_idle", {});
      await next;
      fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
      await expect(resumed.runAgent()).rejects.toThrow("locked");
      const input = JSON.parse(String(fetch.mock.calls.at(-1)![1].body));
      expect(input.messages.map((m: { id: string }) => m.id)).toEqual([
        "one",
        "two",
        "three",
      ]);
      expect(input.forwardedProps.__copilotkitRunHistory).toMatchObject({
        fromMessageId: "one",
      });
    },
  );
  it("clears only the requested raw cursor and retains a displayed prefix marker across explicit reset failures", async () => {
    const { agent, fetch } = setup();
    const opening = agent.connectAgent(),
      cold = await joinedChannel(0);
    cold.serverPush("ag_ui_event", {
      ...snapshot("partial"),
      metadata: { cpki_run_history_page: "replace" },
    });
    cold.serverPush("replay_complete", history("before", "today"));
    cold.serverPush("stream_idle", {});
    await opening;
    const view = agent.intelligenceRunHistory.getSnapshot();
    agent.clearReconnectCursor("another");
    expect(agent.intelligenceRunHistory.getSnapshot()).toBe(view);
    fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
    await expect(agent.runAgent()).rejects.toThrow("locked");
    expect(
      JSON.parse(String(fetch.mock.calls.at(-1)![1].body)).forwardedProps
        .__copilotkitRunHistory,
    ).toMatchObject({ fromMessageId: "partial" });
    agent.clearReconnectCursor("t");
    fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(agent.connectAgent()).rejects.toThrow("503");
    expect(agent.intelligenceRunHistory.getSnapshot()).toBe(view);
    await expect(agent.runAgent()).rejects.toThrow("Reopen the thread");
  });
  it("finishes an admitted run when its reconnect credentials lose paging but blocks the next partial run", async () => {
    const { agent, fetch } = setup();
    const open = agent.connectAgent(),
      cold = await joinedChannel(0);
    cold.serverPush("ag_ui_event", {
      ...snapshot("partial"),
      metadata: { cpki_run_history_page: "replace" },
    });
    cold.serverPush("replay_complete", history("before", "latest"));
    cold.serverPush("stream_idle", {});
    await open;
    const runId = "admitted";
    fetch.mockResolvedValueOnce(Response.json({ ...credentials, runId }));
    const run = agent.runAgent({ runId });
    const active = await joinedChannel(1);
    active.serverPush("ag_ui_event", {
      type: "RUN_STARTED",
      threadId: "t",
      runId,
      metadata: { cpki_event_id: "one", cpki_event_seq: 1 },
    });
    fetch.mockResolvedValueOnce(
      Response.json({ ...credentials, runHistoryVersion: undefined }),
    );
    for (let i = 0; i < 5; i++)
      sockets[1]!.triggerError(new Error("test disconnect"));
    const resumed = await joinedChannel(2);
    expect(resumed.params).toEqual({
      stream_mode: "connect",
      last_seen_event_id: "one",
    });
    resumed.serverPush("ag_ui_event", {
      type: "RUN_FINISHED",
      threadId: "t",
      runId,
    });
    await run;
    expect(agent.intelligenceRunHistory.getSnapshot().hasOlder).toBe(true);
    await expect(agent.runAgent()).rejects.toThrow("Reopen the thread");
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it("keeps a rejected malformed archive checkpoint from unblocking a partial model run", async () => {
    const { agent, fetch } = setup();
    const open = agent.connectAgent(),
      cold = await joinedChannel(0);
    cold.serverPush("ag_ui_event", {
      ...snapshot("partial"),
      metadata: { cpki_run_history_page: "replace" },
    });
    cold.serverPush("replay_complete", history("before", "latest"));
    cold.serverPush("stream_idle", {});
    await open;
    const prior = agent.intelligenceRunHistory.getSnapshot();
    const rejected = expect(agent.connectAgent()).rejects.toThrow(
        "Invalid run history checkpoint",
      ),
      bad = await joinedChannel(1);
    bad.serverPush("ag_ui_event", {
      ...snapshot("bad"),
      metadata: { cpki_run_history_page: "replace" },
    });
    bad.serverPush("replay_complete", {
      runHistory: { version: 1, resetView: true },
    });
    await rejected;
    expect(agent.intelligenceRunHistory.getSnapshot()).toBe(prior);
    expect(agent.messages.map((m) => m.id)).toEqual(["partial"]);
    fetch.mockImplementation(async () => new Response(null, { status: 409 }));
    await expect(agent.runAgent()).rejects.toThrow("Reopen the thread");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("holds a legacy view through an early idle and a rejected replacement checkpoint", async () => {
    const { agent, fetch } = setup(false);
    fetch.mockResolvedValueOnce(
      Response.json({ ...credentials, runHistoryVersion: undefined }),
    );
    const initial = agent.connectAgent(),
      prior = await joinedChannel(0);
    prior.serverPush("ag_ui_event", snapshot("legacy"));
    prior.serverPush("replay_complete", { latestEventId: "v0" });
    prior.serverPush("stream_idle", {});
    await initial;
    const failed = expect(
      agent.connectAgent({ intelligenceRunHistory: "paged" }),
    ).rejects.toThrow("Invalid run history checkpoint");
    const expired = await joinedChannel(1);
    expect(expired.params.last_seen_event_id).toBe("v0");
    expired.serverPush("replay_failed", {
      reason: "archive_watermark_unknown",
      retryable: false,
    });
    const replacing = await joinedChannel(2);
    replacing.serverPush("ag_ui_event", {
      ...snapshot("unconfirmed"),
      metadata: { cpki_run_history_page: "replace" },
    });
    replacing.serverPush("stream_idle", {});
    await new Promise((resolve) => setTimeout(resolve, 15));
    const duringIdle = agent.messages.map((m) => m.id);
    replacing.serverPush("replay_complete", {
      runHistory: { version: 1, resetView: true },
    });
    await failed;
    expect(duringIdle).toEqual(["legacy"]);
    expect(agent.messages.map((m) => m.id)).toEqual(["legacy"]);
  });
  it("does not resume past a page detached after an unconfirmed idle", async () => {
    const { agent } = setup();
    const first = agent.connectAgent(),
      ch = await joinedChannel(0);
    ch.serverPush("ag_ui_event", {
      ...snapshot("held"),
      metadata: {
        cpki_run_history_page: "replace",
        cpki_event_id: "unconfirmed",
      },
    });
    ch.serverPush("stream_idle", { latestEventId: "unconfirmed" });
    await agent.detachActiveRun();
    await first;
    expect(agent.messages).toEqual([]);
    const reopened = agent.connectAgent(),
      fresh = await joinedChannel(1);
    expect(fresh.sentJoinParams).toEqual({
      stream_mode: "connect",
      last_seen_event_id: null,
      run_history: { version: 1 },
    });
    fresh.serverPush("ag_ui_event", {
      ...snapshot("confirmed"),
      metadata: { cpki_run_history_page: "replace" },
    });
    fresh.serverPush("replay_complete", history("older", "latest"));
    fresh.serverPush("stream_idle", {});
    await reopened;
    expect(agent.messages.map((m) => m.id)).toEqual(["confirmed"]);
  });
  it("accepts a paged checkpoint that follows idle after the legacy grace period", async () => {
    const { agent } = setup();
    const open = agent.connectAgent(),
      ch = await joinedChannel(0);
    ch.serverPush("ag_ui_event", {
      ...snapshot("confirmed"),
      metadata: { cpki_run_history_page: "replace" },
    });
    vi.useFakeTimers();
    try {
      ch.serverPush("stream_idle", { latestEventId: "idle-id" });
      await vi.advanceTimersByTimeAsync(200);
      expect(agent.messages).toEqual([]);
      ch.serverPush("replay_complete", history("older", "latest"));
      await vi.advanceTimersByTimeAsync(0);
      await open;
      expect(agent.messages.map((m) => m.id)).toEqual(["confirmed"]);
      expect(agent.intelligenceRunHistory.getSnapshot().hasOlder).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
  it("rejects an unconfirmed append after idle without treating it as a full legacy replay", async () => {
    const { agent, fetch } = setup();
    const opened = agent.connectAgent(),
      cold = await joinedChannel(0);
    cold.serverPush("ag_ui_event", {
      ...snapshot("one"),
      metadata: { cpki_run_history_page: "replace" },
    });
    cold.serverPush("replay_complete", history("r0", "r1"));
    cold.serverPush("stream_idle", {});
    await opened;
    vi.useFakeTimers();
    const view = agent.intelligenceRunHistory.getSnapshot(),
      result = expect(agent.connectAgent()).rejects.toThrow(
        /confirm|checkpoint/,
      );
    const next = await joinedChannel(1);
    next.serverPush("ag_ui_event", {
      ...snapshot("unconfirmed"),
      metadata: { cpki_run_history_page: "append" },
    });
    try {
      next.serverPush("stream_idle", {});
      await vi.advanceTimersByTimeAsync(60_000);
      await result;
    } finally {
      vi.useRealTimers();
    }
    expect(agent.messages.map((m) => m.id)).toEqual(["one"]);
    expect(agent.intelligenceRunHistory.getSnapshot()).toBe(view);
    fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
    await expect(agent.runAgent()).rejects.toThrow("Reopen the thread");
    expect(fetch).toHaveBeenCalledTimes(2);
    fetch
      .mockReset()
      .mockImplementation(async () => Response.json(credentials));
    const retry = agent.connectAgent(),
      restored = await joinedChannel(2);
    expect(restored.sentJoinParams?.run_history).toEqual({
      version: 1,
      after: "r1",
    });
    restored.serverPush("ag_ui_event", {
      ...snapshot("two"),
      metadata: { cpki_run_history_page: "append" },
    });
    restored.serverPush("replay_complete", history(null, "r2"));
    restored.serverPush("stream_idle", {});
    await retry;
    expect(agent.messages.map((m) => m.id)).toEqual(["one", "two"]);
  });
  it("keeps a newer thread's guard when a detached older run returns 412", async () => {
    const { agent, fetch } = setup();
    let settle!: () => void;
    const creds = (threadId: string) => ({
      ...credentials,
      threadId,
      realtime: { ...credentials.realtime, topic: "thread:" + threadId },
    });
    for (const [index, threadId] of ["a", "b"].entries()) {
      agent.threadId = threadId;
      fetch.mockResolvedValueOnce(Response.json(creds(threadId)));
      const open = agent.connectAgent(),
        ch = await joinedChannel(index);
      ch.serverPush("ag_ui_event", {
        ...snapshot(threadId),
        metadata: { cpki_run_history_page: "replace" },
      });
      ch.serverPush(
        "replay_complete",
        history("old-" + threadId, "new-" + threadId),
      );
      ch.serverPush("stream_idle", {});
      await open;
      if (threadId === "a") {
        let finish!: (response: Response) => void;
        fetch.mockImplementationOnce(
          () =>
            new Promise<Response>((resolve) => {
              finish = resolve;
            }),
        );
        const detached = agent.runAgent();
        await vi.waitFor(() => expect(finish).toBeDefined());
        await agent.detachActiveRun();
        await detached;
        settle = () => finish(new Response(null, { status: 412 }));
      } else {
        fetch.mockResolvedValueOnce(new Response(null, { status: 412 }));
        await expect(agent.runAgent()).rejects.toThrow("Reopen the thread");
      }
    }
    settle();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const sent = fetch.mock.calls.length;
    fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
    await expect(agent.runAgent()).rejects.toThrow("Reopen the thread");
    expect(fetch).toHaveBeenCalledTimes(sent);
    fetch.mockReset().mockImplementation(async () => Response.json(creds("b")));
    const restore = agent.connectAgent(),
      confirmed = await joinedChannel(2);
    expect(confirmed.sentJoinParams?.run_history).toEqual({ version: 1 });
    confirmed.serverPush("ag_ui_event", {
      ...snapshot("b2"),
      metadata: { cpki_run_history_page: "replace" },
    });
    confirmed.serverPush("replay_complete", history("b-old", "b2"));
    confirmed.serverPush("stream_idle", {});
    await restore;
    fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
    await expect(agent.runAgent()).rejects.toThrow("locked");
    agent.threadId = "a";
    await expect(agent.runAgent()).rejects.toThrow("Reopen the thread");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("subscribes to an empty Intelligence proxy before runtime discovery and hides the previous thread immediately", async () => {
    const fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
      if (String(url).endsWith("/info"))
        return Response.json({
          mode: "intelligence",
          intelligence: { wsUrl: "ws://example" },
        });
      const { threadId } = JSON.parse(String(init?.body));
      return Response.json({
        ...credentials,
        threadId,
        realtime: { ...credentials.realtime, topic: "thread:" + threadId },
      });
    });
    vi.stubGlobal("fetch", fetch);
    const agent = new ProxiedCopilotRuntimeAgent({
      runtimeUrl: "https://example",
      agentId: "a",
      runtimeMode: "pending",
      transport: "rest",
      fetch: fetch as typeof globalThis.fetch,
    });
    agent.threadId = "t";
    const core = new CopilotKitCore({});
    const store = getIntelligenceRunHistory(agent);
    expect(store).toBeDefined();
    const observed: boolean[] = [];
    const unsubscribe = store!.subscribe(() =>
      observed.push(store!.getSnapshot().hasOlder),
    );
    const open = core.connectAgent({ agent, intelligenceRunHistory: "paged" });
    const live = await joinedChannel(0);
    live.serverPush("ag_ui_event", {
      type: "MESSAGES_SNAPSHOT",
      messages: [],
      metadata: {
        cpki_run_history_page: "replace",
        cpki_run_history_model_tail: null,
      },
    });
    live.serverPush("replay_complete", history("earlier", "state-only"));
    await vi.waitFor(() => expect(observed).toContain(true));
    expect(getIntelligenceRunHistory(agent)).toBe(store);
    live.serverPush("stream_idle", {});
    await open;
    agent.threadId = "another";
    expect(store!.getSnapshot()).toMatchObject({
      negotiated: false,
      hasOlder: false,
    });
    await store!.loadOlder();
    expect(fetch.mock.calls).toHaveLength(2);
    unsubscribe();
  });
  it("keeps an archived proxy clone's populated view on a switch back and restores an empty view cold", async () => {
    const fetch = vi.fn(async (_url: unknown, init: RequestInit) => {
      const { threadId } = JSON.parse(String(init.body));
      return Response.json({
        ...credentials,
        threadId,
        realtime: { ...credentials.realtime, topic: "thread:" + threadId },
      });
    });
    vi.stubGlobal("fetch", fetch);
    const agent = new ProxiedCopilotRuntimeAgent({
      runtimeUrl: "https://example",
      agentId: "a",
      transport: "rest",
      runtimeMode: "intelligence",
      intelligence: { wsUrl: "ws://example" },
      fetch: fetch as typeof globalThis.fetch,
    });
    agent.threadId = "t";
    const core = new CopilotKitCore({});
    const first = core.connectAgent({ agent, intelligenceRunHistory: "paged" });
    const cold = await joinedChannel(0);
    cold.serverPush("ag_ui_event", {
      ...snapshot("a1"),
      metadata: { cpki_run_history_page: "replace" },
    });
    cold.serverPush("replay_complete", history("earlier", "a1-run"));
    cold.serverPush("stream_idle", {});
    await first;
    const copy = agent.clone();
    const other = agent.clone();
    other.threadId = "other";
    const switchAway = core.connectAgent({
      agent: other,
      intelligenceRunHistory: "paged",
    });
    const elsewhere = await joinedChannel(1);
    expect(elsewhere.params.run_history).toEqual({ version: 1 });
    elsewhere.serverPush("replay_complete", history(null, "other-run"));
    elsewhere.serverPush("stream_idle", {});
    await switchAway;
    const back = core.connectAgent({
      agent: copy,
      intelligenceRunHistory: "paged",
    });
    const cached = await joinedChannel(2);
    expect(cached.params.run_history).toEqual({ version: 1, after: "a1-run" });
    expect(copy.messages[0]?.id).toBe("a1");
    cached.serverPush("replay_complete", history(null, "a1-run"));
    cached.serverPush("stream_idle", {});
    await back;
    expect(getIntelligenceRunHistory(copy)?.getSnapshot().hasOlder).toBe(true);
    const empty = copy.clone();
    empty.setMessages([]);
    const again = core.connectAgent({
      agent: empty,
      intelligenceRunHistory: "paged",
    });
    const baseline = await joinedChannel(3);
    expect(baseline.params.run_history).toEqual({ version: 1 });
    baseline.serverPush("replay_complete", history(null, "a1-run"));
    baseline.serverPush("stream_idle", {});
    await again;
  });
  it("sends just the live page and retains the refresh requirement after a stale model boundary", async () => {
    const { agent, fetch } = setup();
    const start = agent.connectAgent();
    const head = await joinedChannel(0);
    head.serverPush("ag_ui_event", {
      ...snapshot("visible"),
      metadata: { cpki_run_history_page: "replace" },
    });
    head.serverPush("replay_complete", history("earlier", "r2"));
    head.serverPush("stream_idle", {});
    await start;
    const page = agent.intelligenceRunHistory.loadOlder();
    const older = await joinedChannel(1);
    older.serverPush("ag_ui_event", snapshot("read-only"));
    older.serverPush("replay_complete", history(null, "r1"));
    await page;
    agent.addMessage({ id: "question", role: "user", content: "hi" });
    fetch.mockResolvedValueOnce(new Response(null, { status: 412 }));
    await expect(agent.runAgent()).rejects.toThrow("Reopen the thread");
    const request = JSON.parse(String(fetch.mock.calls[2]?.[1]?.body));
    expect(
      request.messages.map((message: { id: string }) => message.id),
    ).toEqual(["visible", "question"]);
    expect(request.forwardedProps.__copilotkitRunHistory).toEqual({
      version: 1,
      fromMessageId: "visible",
    });
    fetch.mockResolvedValueOnce(new Response(null, { status: 412 }));
    await expect(agent.runAgent()).rejects.toThrow("Reopen the thread");
    expect(fetch).toHaveBeenCalledTimes(3);
    fetch.mockReset().mockResolvedValue(Response.json(credentials));
    const refresh = agent.connectAgent();
    const fresh = await joinedChannel(2);
    expect(fresh.params.run_history).toEqual({ version: 1 });
    fresh.serverPush("ag_ui_event", {
      ...snapshot("replaced"),
      metadata: { cpki_run_history_page: "replace" },
    });
    fresh.serverPush("replay_complete", history(null, "r3"));
    fresh.serverPush("stream_idle", {});
    await refresh;
    fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
    await expect(agent.runAgent()).rejects.toThrow("locked");
  });
  it.each(["standard", "legacy"] as const)(
    "restores and resumes a %s interrupt under its archived logical run",
    async (kind) => {
      const { agent, fetch } = setup();
      const core = new CopilotKitCore({});
      core.addAgent__unsafe_dev_only({ id: "a", agent });
      const legacy = new ɵInterruptState();
      agent.subscribe({
        onCustomEvent: ({ event }) => {
          if (event.name === "on_interrupt")
            legacy.setLegacy({ name: event.name, value: event.value });
        },
      });
      const archived = { runId: "archived", threadId: "t" };
      const interrupt = { id: "question-1", reason: "human_approval" };
      const opening = core.connectAgent({
        agent,
        intelligenceRunHistory: "paged",
      });
      const cold = await joinedChannel(0);
      cold.serverPush("ag_ui_event", { type: "RUN_STARTED", ...archived });
      cold.serverPush("ag_ui_event", {
        ...snapshot("visible"),
        metadata: { cpki_run_history_page: "replace" },
      });
      cold.serverPush("ag_ui_event", {
        type: "STATE_SNAPSHOT",
        snapshot: { phase: "pending" },
      });
      if (kind === "legacy")
        cold.serverPush("ag_ui_event", {
          type: "CUSTOM",
          name: "on_interrupt",
          value: { requestId: interrupt.id },
        });
      cold.serverPush("ag_ui_event", {
        type: "RUN_FINISHED",
        ...archived,
        outcome:
          kind === "standard"
            ? { type: "interrupt", interrupts: [interrupt] }
            : { type: "success" },
      });
      cold.serverPush("replay_complete", history("earlier", archived.runId));
      cold.serverPush("stream_idle", {});
      await opening;
      expect(core.getStateByRun("a", "t", archived.runId)).toEqual({
        phase: "pending",
      });
      const state =
        kind === "standard" ? ɵgetAgentInterruptState(agent) : legacy;
      const decision = state.resolve("approved");
      if (decision.kind !== "resume" && decision.kind !== "legacy-resume")
        throw new Error("Missing archived interrupt");
      const next = core.runAgent(
        decision.kind === "resume"
          ? { agent, resume: decision.resume }
          : {
              agent,
              forwardedProps: {
                command: {
                  resume: decision.payload,
                  interruptEvent: decision.interruptValue,
                },
              },
            },
      );
      const running = await joinedChannel(1);
      const input = JSON.parse(String(fetch.mock.calls[1]![1].body));
      if (kind === "standard")
        expect(input.resume).toEqual([
          {
            interruptId: interrupt.id,
            status: "resolved",
            payload: "approved",
          },
        ]);
      else
        expect(input.forwardedProps.command).toEqual({
          resume: "approved",
          interruptEvent: { requestId: interrupt.id },
        });
      expect(input.runId).not.toBe(archived.runId);
      const current = { runId: input.runId, threadId: "t" };
      running.serverPush("ag_ui_event", { type: "RUN_STARTED", ...current });
      running.serverPush("ag_ui_event", {
        type: "STATE_SNAPSHOT",
        snapshot: { phase: "answered" },
      });
      running.serverPush("ag_ui_event", {
        type: "RUN_FINISHED",
        ...current,
        outcome: { type: "success" },
      });
      await next;
      expect(core.getStateByRun("a", "t", archived.runId)).toEqual({
        phase: "answered",
      });
      expect(core.getRunIdsForThread("a", "t")).toEqual([archived.runId]);
    },
  );
  it("sends the server-proven model boundary after a state-only projected page", async () => {
    const { agent, fetch } = setup();
    const opening = agent.connectAgent();
    const cold = await joinedChannel(0);
    cold.serverPush("ag_ui_event", {
      type: "MESSAGES_SNAPSHOT",
      metadata: {
        cpki_run_history_page: "replace",
        cpki_run_history_model_tail: "previous-answer",
      },
      messages: [],
    });
    cold.serverPush("ag_ui_event", {
      type: "STATE_SNAPSHOT",
      snapshot: { control: "waiting" },
    });
    cold.serverPush("replay_complete", history("older-run", "state-only-run"));
    cold.serverPush("stream_idle", {});
    await opening;
    const restored = agent.clone();
    restored.addMessage({ id: "request", role: "user", content: "continue" });
    fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
    await expect(restored.runAgent()).rejects.toThrow("locked");
    const body = JSON.parse(String(fetch.mock.calls[1]![1].body));
    expect(body.messages.map((m: { id: string }) => m.id)).toEqual(["request"]);
    expect(body.state).toEqual({ control: "waiting" });
    expect(body.forwardedProps.__copilotkitRunHistory).toEqual({
      version: 1,
      fromMessageId: null,
      prefixThroughMessageId: "previous-answer",
      observedThroughMessageId: "previous-answer",
    });
  });
  it("keeps archive observers and watermark allocation off an old server's replay", async () => {
    const { agent, fetch } = setup(false);
    fetch.mockResolvedValue(
      Response.json({ ...credentials, runHistoryVersion: undefined }),
    );
    const store = agent.intelligenceRunHistory as RunHistoryStore;
    const watermark = vi.spyOn(store, "delivered");
    const onSnapshot = vi.spyOn(store, "authoritativeMessages");
    const opened = agent.connectAgent({ intelligenceRunHistory: "paged" });
    const channel = await joinedChannel(0);
    channel.serverPush("ag_ui_event", {
      ...snapshot("full"),
      runId: "legacy-run",
      metadata: { cpki_event_id: "old-frame" },
    });
    channel.serverPush("replay_complete", { latestEventId: "old-frame" });
    channel.serverPush("stream_idle", {});
    await opened;
    expect(agent.messages.map((message) => message.id)).toEqual(["full"]);
    expect(onSnapshot).not.toHaveBeenCalled();
    expect(watermark).not.toHaveBeenCalled();
    fetch.mockImplementation(async () => Response.json(credentials));
    const negotiated = agent.connectAgent({ intelligenceRunHistory: "paged" });
    const current = await joinedChannel(1);
    current.serverPush("replay_complete", history(null, "new"));
    current.serverPush("ag_ui_event", {
      ...snapshot("new"),
      runId: "new",
      metadata: { cpki_event_id: "new-frame" },
    });
    current.serverPush("stream_idle", {});
    await negotiated;
    expect(onSnapshot).toHaveBeenCalledOnce();
    expect(watermark).toHaveBeenCalledOnce();
  });
  it("keeps the default direct and core connection on the full compact stream", async () => {
    const { agent } = setup(false);
    const core = new CopilotKitCore({});
    for (const [index, open] of [
      () => agent.connectAgent(),
      () => core.connectAgent({ agent }),
    ].entries()) {
      const result = open();
      const channel = await joinedChannel(index);
      expect(channel.params.run_history).toBeUndefined();
      channel.serverPush("replay_complete", {});
      channel.serverPush("stream_idle", {});
      await result;
      expect(agent.intelligenceRunHistory.getSnapshot().negotiated).toBe(false);
    }
  });
  it("uses the durable order after a raw snapshot when local edits removed the previous tail", async () => {
    const { agent, fetch } = setup();
    const open = agent.connectAgent();
    const live = await joinedChannel(0);
    live.serverPush("ag_ui_event", {
      type: "MESSAGES_SNAPSHOT",
      metadata: {
        cpki_run_history_page: "replace",
        cpki_run_history_model_tail: "thought",
      },
      messages: [
        ...snapshot("answer").messages,
        { id: "thought", role: "reasoning", content: "reason" },
      ],
    });
    live.serverPush("replay_complete", history("before", "now"));
    await vi.waitFor(() => expect(agent.messages).toHaveLength(2));
    agent.setMessages(
      agent.messages.filter((message) => message.id !== "thought"),
    );
    live.serverPush("ag_ui_event", snapshot("answer"));
    live.serverPush("stream_idle", {});
    await open;
    fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
    await expect(agent.runAgent()).rejects.toThrow("locked");
    expect(
      JSON.parse(String(fetch.mock.calls.at(-1)?.[1]?.body)).forwardedProps
        .__copilotkitRunHistory.observedThroughMessageId,
    ).toBe("thought");
  });
  it.each(["last", undefined])(
    "keeps the last proved append tail when an existing earlier message changes (%s)",
    async (tail) => {
      const { agent, fetch } = setup();
      const open = agent.connectAgent();
      const live = await joinedChannel(0);
      live.serverPush("ag_ui_event", {
        ...snapshot("first"),
        metadata: {
          cpki_run_history_page: "replace",
          cpki_run_history_model_tail: "first",
        },
      });
      live.serverPush("replay_complete", history("older", "now"));
      live.serverPush("stream_idle", {});
      await open;
      const refresh = agent.connectAgent();
      const resumed = await joinedChannel(1);
      resumed.serverPush("ag_ui_event", {
        ...snapshot("first"),
        metadata: {
          cpki_run_history_page: "append",
          ...(tail !== undefined && { cpki_run_history_model_tail: tail }),
        },
      });
      resumed.serverPush("replay_complete", history("older", "later"));
      resumed.serverPush("stream_idle", {});
      await refresh;
      fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
      await expect(agent.runAgent()).rejects.toThrow("locked");
      expect(
        JSON.parse(String(fetch.mock.calls.at(-1)?.[1]?.body)).forwardedProps
          .__copilotkitRunHistory.observedThroughMessageId,
      ).toBe(tail ?? "first");
    },
  );
  it("preserves earlier activity/reasoning when a live snapshot omits their roles just as AG-UI does", async () => {
    const firstPage = [
      { id: "old-thought", role: "reasoning", content: "retained thought" },
      {
        id: "old-progress",
        role: "activity",
        activityType: "progress",
        content: { pct: 75 },
      },
      { id: "old-human", role: "user", content: "should be removed" },
    ];
    const full = snapshot("current");
    const { agent } = setup(),
      store = getIntelligenceRunHistory(agent)!;
    const first = agent.connectAgent();
    const live = await joinedChannel(0);
    live.serverPush("ag_ui_event", {
      ...full,
      metadata: { cpki_run_history_page: "replace" },
    });
    live.serverPush("replay_complete", history("older", "new"));
    await vi.waitFor(() => expect(store.getSnapshot().hasOlder).toBe(true));
    const loaded = store.loadOlder();
    const old = await joinedChannel(1);
    old.serverPush("ag_ui_event", {
      type: "MESSAGES_SNAPSHOT",
      messages: firstPage,
    });
    old.serverPush("replay_complete", history(null, "older"));
    await loaded;
    expect(store.getSnapshot().olderMessages.map((m) => m.id)).toEqual(
      firstPage.map((m) => m.id),
    );
    live.serverPush("ag_ui_event", snapshot("updated"));
    await vi.waitFor(() =>
      expect(agent.messages.map((m) => m.id)).toEqual(["updated"]),
    );
    const shown = [...store.getSnapshot().olderMessages, ...agent.messages].map(
      (m) => m.id,
    );
    live.serverPush("stream_idle", {});
    await first;

    const { agent: baseline } = setup();
    baseline.setMessages([...firstPage, ...full.messages] as never);
    const run = baseline.connectAgent();
    const raw = await joinedChannel(2);
    raw.serverPush("ag_ui_event", snapshot("updated"));
    raw.serverPush("replay_complete", { latestEventId: "x" });
    raw.serverPush("stream_idle", {});
    await run;
    expect(baseline.messages.map((m) => m.id)).toEqual([
      "old-thought",
      "old-progress",
      "updated",
    ]);
    expect(shown).toEqual(baseline.messages.map((m) => m.id));
  });
  it("patches a loaded historical activity like the full AG-UI reducer without adding it to live input", async () => {
    const { agent, fetch } = setup();
    const store = agent.intelligenceRunHistory;
    const original = {
      id: "progress",
      role: "activity" as const,
      activityType: "progress",
      content: { task: { completed: 1 } },
      metadata: { trace: "original" },
    };
    const delta = {
      type: "ACTIVITY_DELTA",
      messageId: original.id,
      activityType: "progress",
      patch: [{ op: "replace", path: "/task/completed", value: 2 }],
      metadata: { updated: "live" },
    };
    const recent = snapshot("today");
    const connected = agent.connectAgent();
    const live = await joinedChannel(0);
    live.serverPush("ag_ui_event", {
      ...recent,
      metadata: { cpki_run_history_page: "replace" },
    });
    live.serverPush("replay_complete", history("old", "new"));
    await vi.waitFor(() => expect(store.getSnapshot().hasOlder).toBe(true));
    const load = store.loadOlder();
    const older = await joinedChannel(1);
    older.serverPush("ag_ui_event", {
      type: "MESSAGES_SNAPSHOT",
      messages: [original],
      metadata: { cpki_run_history_page: "replace" },
    });
    older.serverPush("replay_complete", history(null, "old"));
    await load;
    live.serverPush("ag_ui_event", delta);
    live.serverPush("stream_idle", {});
    await connected;
    const full = setup(false).agent;
    full.addMessage(original);
    const restored = full.connectAgent();
    const baseline = await joinedChannel(2);
    baseline.serverPush("ag_ui_event", delta);
    baseline.serverPush("replay_complete", {});
    baseline.serverPush("stream_idle", {});
    await restored;
    expect(full.messages[0]?.content).toEqual({ task: { completed: 2 } });
    expect(store.getSnapshot().olderMessages).toEqual(full.messages);
    expect(agent.messages.map((m) => m.id)).toEqual(["today"]);
    fetch.mockResolvedValueOnce(
      Response.json({ ...credentials, runId: "next-run" }),
    );
    const next = agent.runAgent({ runId: "next-run" });
    const nextChannel = await joinedChannel(3);
    nextChannel.serverPush("ag_ui_event", {
      type: "RUN_STARTED",
      threadId: "t",
      runId: "next-run",
    });
    nextChannel.serverPush("ag_ui_event", {
      ...delta,
      patch: [{ op: "replace", path: "/task/completed", value: 3 }],
    });
    nextChannel.serverPush("ag_ui_event", {
      type: "RUN_FINISHED",
      threadId: "t",
      runId: "next-run",
    });
    await next;
    expect(store.getSnapshot().olderMessages[0]?.content).toEqual({
      task: { completed: 3 },
    });
    expect(
      agent.subscribers.filter((observer) => observer.onEvent),
    ).toHaveLength(0);

    fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
    await expect(agent.runAgent()).rejects.toThrow("locked");
    expect(
      JSON.parse(String(fetch.mock.calls[2]?.[1]?.body)).messages.map(
        (m: { id: string }) => m.id,
      ),
    ).toEqual(["today"]);
  });
  it.each([503, 204])(
    "retains a stale view and its retry when the replacement returns HTTP %i",
    async (status) => {
      const { agent, fetch } = setup();
      const store = agent.intelligenceRunHistory;
      const connect = agent.connectAgent();
      const live = await joinedChannel(0);
      live.serverPush("ag_ui_event", {
        ...snapshot("prior"),
        metadata: { cpki_run_history_page: "replace" },
      });
      live.serverPush("replay_complete", history("before-prior", "prior-run"));
      live.serverPush("stream_idle", {});
      await connect;

      const failed = expect(store.loadOlder()).rejects.toThrow();
      const page = await joinedChannel(1);
      fetch.mockResolvedValueOnce(new Response(null, { status }));
      page.serverPush("replay_complete", {
        runHistory: { ...history(null, "new-run").runHistory, resetView: true },
      });
      await failed;
      expect(store.getSnapshot()).toMatchObject({
        negotiated: true,
        hasOlder: true,
        loadingOlder: false,
        olderError: expect.any(Error),
      });
      expect(agent.messages.map((m) => m.id)).toEqual(["prior"]);
      await expect(agent.runAgent()).rejects.toThrow("Reopen the thread");
      expect(fetch).toHaveBeenCalledTimes(3);

      const retry = store.loadOlder();
      const samePage = await joinedChannel(2);
      expect(samePage.params.run_history).toMatchObject({
        before: "before-prior",
      });
      samePage.serverPush("replay_complete", {
        runHistory: { ...history(null, "new-run").runHistory, resetView: true },
      });
      const fresh = await joinedChannel(3);
      expect(fresh.params.run_history).toEqual({ version: 1 });
      fresh.serverPush("ag_ui_event", {
        ...snapshot("new"),
        metadata: { cpki_run_history_page: "replace" },
      });
      fresh.serverPush("replay_complete", history("before-new", "new-run"));
      fresh.serverPush("stream_idle", {});
      await retry;
      expect(agent.messages.map((m) => m.id)).toEqual(["new"]);
      expect(store.getSnapshot()).toMatchObject({
        olderError: null,
        hasOlder: true,
        loadingOlder: false,
      });
      fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
      await expect(agent.runAgent()).rejects.toThrow("locked");
      expect(
        JSON.parse(String(fetch.mock.calls.at(-1)?.[1].body)).forwardedProps
          .__copilotkitRunHistory,
      ).toMatchObject({ fromMessageId: "new" });
    },
  );
  it("restores a cleared view after a state-only page acquires messages", async () => {
    const { agent } = setup();
    const open = agent.connectAgent();
    const stateOnly = await joinedChannel(0);
    stateOnly.serverPush("ag_ui_event", {
      type: "MESSAGES_SNAPSHOT",
      messages: [],
      metadata: {
        cpki_run_history_page: "replace",
        cpki_run_history_model_tail: "prior",
      },
    });
    stateOnly.serverPush("replay_complete", history("before", "state-run"));
    stateOnly.serverPush("stream_idle", {});
    await open;
    const resume = agent.connectAgent();
    const append = await joinedChannel(1);
    expect(append.params.run_history).toEqual({
      version: 1,
      after: "state-run",
    });
    append.serverPush("ag_ui_event", {
      ...snapshot("m1"),
      metadata: { cpki_run_history_page: "append" },
    });
    append.serverPush("replay_complete", history(null, "m1-run"));
    append.serverPush("stream_idle", {});
    await resume;
    expect(agent.messages.map((m) => m.id)).toEqual(["m1"]);
    agent.setMessages([]);
    const restore = agent.connectAgent();
    const restored = await joinedChannel(2);
    expect(restored.params.run_history).toEqual({ version: 1 });
    restored.serverPush("ag_ui_event", {
      ...snapshot("m1"),
      metadata: { cpki_run_history_page: "replace" },
    });
    restored.serverPush("replay_complete", history("before", "m1-run"));
    restored.serverPush("stream_idle", {});
    await restore;
    expect(agent.messages.map((m) => m.id)).toEqual(["m1"]);
  });
  it.each([false, true])(
    "applies live activity snapshots with replace=%s to older rows and new IDs to live input",
    async (replace) => {
      const { agent } = setup();
      const store = agent.intelligenceRunHistory;
      const original = {
        id: "progress",
        role: "activity" as const,
        activityType: "progress",
        content: { pct: 75 },
        metadata: { origin: "old" },
      };
      const existing = {
        type: "ACTIVITY_SNAPSHOT",
        messageId: "progress",
        activityType: "progress",
        content: { pct: 0 },
        replace,
        metadata: { source: "refresh" },
      };
      const upcoming = {
        ...existing,
        messageId: "other",
        content: { pct: 11 },
      };
      const connection = agent.connectAgent();
      const live = await joinedChannel(0);
      live.serverPush("ag_ui_event", {
        ...snapshot("current"),
        metadata: { cpki_run_history_page: "replace" },
      });
      live.serverPush("replay_complete", history("old", "new"));
      await vi.waitFor(() => expect(store.getSnapshot().hasOlder).toBe(true));
      const loading = store.loadOlder();
      const earlier = await joinedChannel(1);
      earlier.serverPush("ag_ui_event", {
        type: "MESSAGES_SNAPSHOT",
        messages: [original],
      });
      earlier.serverPush("replay_complete", history(null, "old"));
      await loading;
      live.serverPush("ag_ui_event", existing);
      live.serverPush("ag_ui_event", upcoming);
      live.serverPush("stream_idle", {});
      await connection;
      const baseline = setup(false).agent;
      baseline.setMessages([
        original,
        ...agent.messages.filter((m) => m.id === "current"),
      ]);
      const full = baseline.connectAgent();
      const raw = await joinedChannel(2);
      raw.serverPush("ag_ui_event", existing);
      raw.serverPush("ag_ui_event", upcoming);
      raw.serverPush("replay_complete", {});
      raw.serverPush("stream_idle", {});
      await full;
      expect(agent.messages.map((m) => m.id)).toEqual(["current", "other"]);
      expect([...store.getSnapshot().olderMessages, ...agent.messages]).toEqual(
        baseline.messages,
      );
      expect(baseline.messages[0]?.content).toEqual({ pct: replace ? 0 : 75 });
    },
  );
  it("publishes a page failure and retries the same older cursor", async () => {
    const { agent } = setup();
    const store = agent.intelligenceRunHistory;
    const open = agent.connectAgent();
    const first = await joinedChannel(0);
    first.serverPush("replay_complete", history("old", "new"));
    first.serverPush("stream_idle", {});
    await open;
    const attempt = store.loadOlder();
    expect(store.getSnapshot()).toMatchObject({
      loadingOlder: true,
      olderError: null,
    });
    const broken = await joinedChannel(1);
    broken.serverPush("replay_failed", { reason: "temporary" });
    await expect(attempt).rejects.toThrow("temporary");
    expect(store.getSnapshot()).toMatchObject({
      loadingOlder: false,
      hasOlder: true,
      olderError: expect.any(Error),
    });
    const retry = store.loadOlder();
    expect(store.getSnapshot().olderError).toBeNull();
    const next = await joinedChannel(2);
    expect(next.params).toEqual(broken.params);
    next.serverPush("replay_complete", history(null, "old"));
    await retry;
    expect(store.getSnapshot()).toMatchObject({
      loadingOlder: false,
      hasOlder: false,
      olderError: null,
    });
  });

  it("merges overlapping rows in their original position and returns the current object", async () => {
    const { mergeIntelligenceRunHistoryMessages } = await import("../index");
    const historical = [
      { id: "r", role: "reasoning", content: "prior" },
      { id: "b", role: "assistant", content: "stale" },
      { id: "a", role: "activity", activityType: "progress", content: {} },
    ] as const;
    const current = [
      { id: "b", role: "assistant", content: "edited" },
      { id: "fresh", role: "user", content: "go" },
    ] as const;
    expect(mergeIntelligenceRunHistoryMessages([], current)).toBe(current);
    const merged = mergeIntelligenceRunHistoryMessages(historical, current);
    expect(merged).toEqual([
      historical[0],
      current[0],
      historical[2],
      current[1],
    ]);
    expect(merged[1]).toBe(current[0]);
  });

  it("keeps unseen rows under AG-UI's explicit activity authority and marks only deleted visible reasoning", async () => {
    const { agent, fetch } = setup();
    const store = agent.intelligenceRunHistory;
    const open = agent.connectAgent();
    const live = await joinedChannel(0);
    live.serverPush("ag_ui_event", {
      type: "MESSAGES_SNAPSHOT",
      metadata: { cpki_run_history_page: "replace" },
      messages: [
        { id: "visible-thought", role: "reasoning", content: "local deletion" },
        ...snapshot("answer").messages,
      ],
    });
    live.serverPush("replay_complete", history("r2", "r3"));
    await vi.waitFor(() => expect(store.getSnapshot().hasOlder).toBe(true));
    live.serverPush("ag_ui_event", {
      ...snapshot("answer"),
      metadata: {
        "@ag-ui/client": { authoritativeActivityTypes: ["removed"] },
      },
    });
    live.serverPush("stream_idle", {});
    await open;
    const loading = store.loadOlder();
    const older = await joinedChannel(1);
    older.serverPush("ag_ui_event", {
      type: "MESSAGES_SNAPSHOT",
      messages: [
        { id: "h1", role: "reasoning", content: "invisible" },
        { id: "a1", role: "activity", activityType: "removed", content: {} },
        { id: "a2", role: "activity", activityType: "other", content: {} },
        { id: "omitted", role: "user", content: "delete" },
      ],
    });
    older.serverPush("replay_complete", history(null, "r2"));
    await loading;
    expect(store.getSnapshot().olderMessages.map((m) => m.id)).toEqual([
      "h1",
      "a2",
    ]);
    expect(agent.messages.map((m) => m.id)).toEqual([
      "visible-thought",
      "answer",
    ]);
    agent.setMessages(agent.messages.filter((m) => m.id !== "visible-thought"));
    agent.addMessage({ id: "fresh", role: "user", content: "go" });
    fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
    await expect(agent.runAgent()).rejects.toThrow("locked");
    const body = JSON.parse(String(fetch.mock.calls[2]?.[1]?.body));
    expect(body.messages.map((m: { id: string }) => m.id)).toEqual([
      "answer",
      "fresh",
    ]);
    expect(body.forwardedProps.__copilotkitRunHistory).toEqual({
      version: 1,
      fromMessageId: "answer",
      deletedReasoningIds: ["visible-thought"],
    });
  });

  it("removes previously paged rows after a live authoritative message snapshot", async () => {
    const { agent } = setup();
    const connect = agent.connectAgent();
    const live = await joinedChannel(0);
    live.serverPush("ag_ui_event", {
      ...snapshot("live-message"),
      metadata: { cpki_run_history_page: "replace" },
    });
    live.serverPush("replay_complete", history("r2", "r3"));
    await vi.waitFor(() =>
      expect(agent.intelligenceRunHistory.getSnapshot().negotiated).toBe(true),
    );
    const loading = agent.intelligenceRunHistory.loadOlder();
    const previous = await joinedChannel(1);
    previous.serverPush("ag_ui_event", snapshot("removed"));
    previous.serverPush("replay_complete", history("r0", "r1"));
    await loading;
    expect(
      agent.intelligenceRunHistory.getSnapshot().olderMessages,
    ).toHaveLength(1);
    live.serverPush("ag_ui_event", snapshot("replacement"));
    live.serverPush("stream_idle", {});
    await connect;
    expect(agent.messages.map((m) => m.id)).toEqual(["replacement"]);
    expect(agent.intelligenceRunHistory.getSnapshot()).toMatchObject({
      hasOlder: true,
      olderMessages: [],
    });
  });
  it.each(["runtime", "gateway"])(
    "rebuilds the full legacy view in the same connection when the %s rolls back",
    async (component) => {
      const { agent, fetch } = setup();
      const first = agent.connectAgent();
      const cold = await joinedChannel(0);
      cold.serverPush("ag_ui_event", {
        ...snapshot("archived"),
        metadata: { cpki_run_history_page: "replace" },
      });
      cold.serverPush("ag_ui_event", {
        type: "STATE_SNAPSHOT",
        snapshot: { obsolete: true },
      });
      cold.serverPush("replay_complete", {
        ...history("earlier", "latest"),
        latestEventId: "legacy-cursor",
      });
      cold.serverPush("stream_idle", {});
      await first;
      if (component === "runtime") {
        fetch.mockResolvedValueOnce(
          Response.json({ ...credentials, runHistoryVersion: undefined }),
        );
      }
      const rollback = agent.connectAgent();
      const full = await joinedChannel(1);
      expect(full.params.last_seen_event_id).toBeNull();
      expect(
        JSON.parse(String(fetch.mock.calls[1]![1].body)).lastSeenEventId,
      ).toBeNull();
      expect(full.params.run_history).toEqual(
        component === "runtime" ? undefined : { version: 1, after: "latest" },
      );
      full.serverPush("ag_ui_event", {
        type: "RUN_STARTED",
        threadId: "t",
        runId: "earliest",
        input: {
          messages: [{ id: "legacy-first", role: "user", content: "restored" }],
        },
      });
      full.serverPush("replay_complete", { latestEventId: "legacy-baseline" });
      full.serverPush("stream_idle", {});
      await rollback;
      expect(agent.intelligenceRunHistory.getSnapshot().negotiated).toBe(false);
      expect(agent.messages.map((m) => m.id)).toEqual(["legacy-first"]);
      expect(agent.state).toEqual({});
      expect(fetch).toHaveBeenCalledTimes(2);
      fetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
      await expect(agent.runAgent()).rejects.toThrow("locked");
      expect(
        JSON.parse(String(fetch.mock.calls[2]![1].body)).forwardedProps,
      ).not.toHaveProperty("__copilotkitRunHistory");
    },
  );
  it("keeps the old gateway connection to one request, without exposing a page action", async () => {
    const { agent, fetch } = setup();
    const done = agent.connectAgent();
    const initial = await joinedChannel(0);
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
