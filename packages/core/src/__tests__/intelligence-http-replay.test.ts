import { describe, expect, it, vi } from "vitest";
import { IntelligenceAgent } from "../intelligence-agent";
import { CopilotKitCore } from "../core";
import { ProxiedCopilotRuntimeAgent } from "../agent";

const page = (events: unknown[], patch: Record<string, unknown> = {}) => ({
  events,
  nextCursor: null,
  latestEventId: null,
  activeRunId: null,
  lockFree: true,
  historyWindow: null,
  ...patch,
});
const checkpoint = (olderCursor: string | null, newerCursor: string) => ({
  version: 1,
  olderCursor,
  newerCursor,
  hasNewer: false,
  watermark: null,
  revision: "rev",
});
const rows = (id: string, mode = "replace") => ({
  type: "MESSAGES_SNAPSHOT",
  metadata: { cpki_run_history_page: mode },
  messages: [{ id, role: "assistant", content: id }],
});
const raw = (type: string, id: string, fields: Record<string, unknown>) => ({
  type,
  ...fields,
  metadata: { cpki_event_id: id },
});
function fixture(
  responses: Array<
    | Response
    | ((
        body: Record<string, any>,
        signal: AbortSignal,
      ) => Response | Promise<Response>)
  >,
) {
  const calls: Array<{
    url: string;
    body: Record<string, any>;
    init: RequestInit;
  }> = [];
  const fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    calls.push({ url: String(url), body, init: init ?? {} });
    const next = responses.shift();
    if (!next) throw new Error("unexpected request: " + String(url));
    return typeof next === "function" ? next(body, init!.signal!) : next;
  });
  return { fetch, calls };
}
describe("Intelligence HTTP thread replay", () => {
  it("discovers the runtime transport, follows frozen cursors, pages backward, and resumes after the committed run", async () => {
    const { fetch, calls } = fixture([
      Response.json({
        mode: "intelligence",
        intelligence: { threadTransport: "http" },
      }),
      Response.json(page([rows("one")], { nextCursor: "frozen" })),
      Response.json(
        page([{ type: "STATE_SNAPSHOT", snapshot: { done: true } }], {
          runHistory: checkpoint("r0", "r1"),
        }),
      ),
      new Response("temporary", { status: 503 }),
      Response.json(
        page([rows("old")], { runHistory: checkpoint(null, "r0") }),
      ),
      Response.json(
        page([rows("two", "append")], { runHistory: checkpoint(null, "r2") }),
      ),
    ]);
    const agent = new ProxiedCopilotRuntimeAgent({
      runtimeUrl: "https://runtime.test/api",
      agentId: "default",
      transport: "rest",
      runtimeMode: "pending",
      fetch,
    });
    agent.threadId = "t";
    const params = { intelligenceRunHistory: "paged" as const };
    await agent.connectAgent(params);
    expect(agent.messages.map((x) => x.id)).toEqual(["one"]);
    expect(agent.state).toEqual({ done: true });
    expect(calls.slice(1).map((c) => c.body.threadReplay)).toEqual([
      { streamMode: "connect", runHistory: { version: 1 } },
      { streamMode: "connect", runHistory: { version: 1 }, cursor: "frozen" },
    ]);
    const history = agent.intelligenceRunHistory!;
    await expect(history.loadOlder()).rejects.toThrow("temporary");
    expect(history.getSnapshot().hasOlder).toBe(true);
    await history.loadOlder();
    expect(history.getSnapshot().olderMessages.map((x) => x.id)).toEqual([
      "old",
    ]);
    expect(history.getSnapshot().hasOlder).toBe(false);
    expect(calls[3]!.body.threadReplay).toEqual({
      streamMode: "connect",
      runHistory: { version: 1, before: "r0", revision: "rev" },
    });
    expect(calls[4]!.body.threadReplay).toEqual(calls[3]!.body.threadReplay);
    await agent.connectAgent(params);
    expect(calls[5]!.body.threadReplay).toEqual({
      streamMode: "connect",
      runHistory: { version: 1, after: "r1", revision: "rev" },
    });
    expect(agent.messages.map((x) => x.id)).toEqual(["one", "two"]);
    expect(
      calls
        .slice(1)
        .every(
          (c) =>
            c.url === "https://runtime.test/api/agent/default/connect" &&
            c.body.threadTransport === "http",
        ),
    ).toBe(true);
  });
  it("uses canonical run admission, streams only the exclusive suffix, and keeps bounded model input", async () => {
    const { fetch, calls } = fixture([
      Response.json(
        page(
          [
            {
              ...rows("latest"),
              metadata: {
                cpki_run_history_page: "replace",
                cpki_run_history_model_tail: "latest",
              },
            },
          ],
          { runHistory: checkpoint("previous", "r1") },
        ),
      ),
      Response.json({
        threadId: "t",
        runId: "canonical",
        runHistoryVersion: 1,
        transport: "http",
      }),
      Response.json(
        page(
          [
            raw("RUN_STARTED", "e1", { threadId: "t", runId: "canonical" }),
            raw("TEXT_MESSAGE_START", "e2", {
              messageId: "answer",
              role: "assistant",
            }),
            raw("TEXT_MESSAGE_CONTENT", "e3", {
              messageId: "answer",
              delta: "hello",
            }),
          ],
          { latestEventId: "e3", activeRunId: "canonical", lockFree: false },
        ),
      ),
      Response.json(
        page(
          [
            raw("TEXT_MESSAGE_CONTENT", "e4", {
              messageId: "answer",
              delta: " world",
            }),
            raw("TEXT_MESSAGE_END", "e5", { messageId: "answer" }),
            raw("RUN_FINISHED", "e6", { threadId: "t", runId: "canonical" }),
          ],
          { latestEventId: "e6" },
        ),
      ),
      new Response(null, { status: 409 }),
    ]);
    const agent = new IntelligenceAgent({
      runtimeUrl: "https://runtime.test/api",
      agentId: "a",
      threadTransport: "http",
      intelligenceRunHistory: "paged",
      fetch,
    });
    agent.threadId = "t";
    await agent.connectAgent();
    agent.addMessage({ id: "ask", role: "user", content: "continue" });
    await agent.runAgent({ runId: "client" });
    expect(agent.messages.map((m) => [m.id, m.content])).toEqual([
      ["latest", "latest"],
      ["ask", "continue"],
      ["answer", "hello world"],
    ]);
    expect(
      calls[1]!.body.forwardedProps.__copilotkitRunHistory.fromMessageId,
    ).toBe("latest");
    expect(calls[1]!.body.messages.map((m: { id: string }) => m.id)).toEqual([
      "latest",
      "ask",
    ]);
    expect(calls.slice(2).map((c) => c.body.threadReplay)).toEqual([
      { streamMode: "run", runId: "canonical" },
      { streamMode: "run", runId: "canonical", lastSeenEventId: "e3" },
    ]);
    agent.setMessages(
      agent.messages.filter((message) => message.id !== "answer"),
    );
    await expect(agent.runAgent()).rejects.toThrow();
    expect(
      calls.at(-1)!.body.forwardedProps.__copilotkitRunHistory
        .observedThroughMessageId,
    ).toBe("answer");
  });
  it.each(["rest", "single"] as const)(
    "stops the canonical HTTP run and aborts its pending read (%s)",
    async (transport) => {
      let reading!: AbortSignal;
      const { fetch, calls } = fixture([
        Response.json({
          threadId: "thread/a",
          runId: "server-run",
          runHistoryVersion: 1,
          transport: "http",
        }),
        (_body, signal) => {
          reading = signal;
          return new Promise((_ok, reject) =>
            signal.addEventListener(
              "abort",
              () => reject(new Error("cancelled")),
              { once: true },
            ),
          );
        },
        Response.json({ stopped: true }),
      ]);
      const agent = new IntelligenceAgent({
        runtimeUrl: "https://runtime.test/api",
        agentId: "a",
        threadTransport: "http",
        transport,
        fetch,
      });
      agent.threadId = "thread/a";
      const run = agent.runAgent({ runId: "local" });
      await vi.waitFor(() => expect(reading).toBeDefined());
      agent.abortRun();
      await run;
      expect(reading.aborted).toBe(true);
      expect(calls).toHaveLength(3);
      expect(calls[2]!.url).toBe(
        transport === "rest"
          ? "https://runtime.test/api/agent/a/stop/thread%2Fa"
          : "https://runtime.test/api",
      );
      expect(calls[2]!.body).toEqual(
        transport === "rest"
          ? { runId: "server-run" }
          : {
              method: "agent/stop",
              params: { agentId: "a", threadId: "thread/a" },
              body: { runId: "server-run" },
            },
      );
    },
  );
  it("detaches a read on switching threads without stopping the admitted run or leaking delayed events", async () => {
    let signal!: AbortSignal, finish!: (r: Response) => void;
    const { fetch, calls } = fixture([
      (_body, s) => {
        signal = s;
        return new Promise((r) => {
          finish = r;
        });
      },
      Response.json(
        page([rows("second")], { runHistory: checkpoint(null, "r2") }),
      ),
    ]);
    const agent = new ProxiedCopilotRuntimeAgent({
      runtimeUrl: "https://runtime.test/api",
      agentId: "a",
      transport: "rest",
      runtimeMode: "intelligence",
      intelligence: { threadTransport: "http" },
      fetch,
    });
    agent.threadId = "first";
    const old = agent.connectAgent({ intelligenceRunHistory: "paged" });
    await vi.waitFor(() => expect(signal).toBeDefined());
    agent.threadId = "second";
    const second = agent.connectAgent({ intelligenceRunHistory: "paged" });
    await Promise.all([old, second]);
    expect(signal.aborted).toBe(true);
    finish(
      Response.json(
        page([rows("stale")], { runHistory: checkpoint(null, "r1") }),
      ),
    );
    await Promise.resolve();
    expect(agent.messages.map((m) => m.id)).toEqual(["second"]);
    expect(calls.map((c) => c.body.threadId)).toEqual(["first", "second"]);
  });
  it("uses full replay for headless clients and honors legacy SQL snapshots on an HTTP runtime", async () => {
    const { fetch, calls } = fixture([
      Response.json(
        page([{ type: "MESSAGES_SNAPSHOT", messages: rows("all").messages }]),
      ),
      Response.json(
        page([{ type: "MESSAGES_SNAPSHOT", messages: rows("sql").messages }]),
      ),
    ]);
    const agent = new IntelligenceAgent({
      runtimeUrl: "https://runtime.test",
      agentId: "a",
      threadTransport: "http",
      fetch,
    });
    agent.threadId = "t";
    await agent.connectAgent();
    expect(calls[0]!.body.threadReplay).toEqual({ streamMode: "connect" });
    expect(agent.messages[0]?.id).toBe("all");
    agent.threadId = "sql";
    await agent.connectAgent({ intelligenceRunHistory: "paged" });
    expect(calls[1]!.body.threadReplay.runHistory).toEqual({ version: 1 });
    expect(agent.intelligenceRunHistory.getSnapshot().negotiated).toBe(false);
    expect(agent.messages[0]?.id).toBe("sql");
  });
  it("holds a later multi-response projection until its frozen read completes", async () => {
    let finish!: (r: Response) => void;
    const { fetch, calls } = fixture([
      Response.json(
        page([rows("present")], {
          activeRunId: "live",
          lockFree: false,
          runHistory: checkpoint("old", "r1"),
        }),
      ),
      Response.json(
        page([rows("unconfirmed", "append")], {
          activeRunId: "live",
          lockFree: false,
          nextCursor: "frozen",
        }),
      ),
      (_b, signal) =>
        new Promise((r) => {
          finish = r;
          signal.addEventListener("abort", () => r(Response.json(page([]))), {
            once: true,
          });
        }),
    ]);
    const agent = new IntelligenceAgent({
      runtimeUrl: "https://runtime.test",
      agentId: "a",
      threadTransport: "http",
      intelligenceRunHistory: "paged",
      fetch,
    });
    agent.threadId = "t";
    const open = agent.connectAgent();
    await vi.waitFor(() => expect(finish).toBeDefined());
    expect(agent.messages.map((m) => m.id)).toEqual(["present"]);
    expect(calls[2]!.body.threadReplay).toEqual({
      ...calls[1]!.body.threadReplay,
      cursor: "frozen",
    });
    await agent.detachActiveRun();
    await open;
    expect(agent.messages.map((m) => m.id)).toEqual(["present"]);
  });
  it.each(["older", null])(
    "keeps the observed durable tail after local edits, then refreshes it after a stale-send rejection (%s)",
    async (older) => {
      const view = (id: string) => ({
        ...rows(id),
        metadata: {
          cpki_run_history_page: "replace",
          cpki_run_history_model_tail: id,
        },
      });
      const { fetch, calls } = fixture([
        Response.json(
          page([view("observed")], { runHistory: checkpoint(older, "r1") }),
        ),
        new Response(null, { status: 412 }),
        Response.json(
          page([view("other-answer")], { runHistory: checkpoint(older, "r2") }),
        ),
        new Response(null, { status: 409 }),
      ]);
      const agent = new IntelligenceAgent({
        runtimeUrl: "https://runtime.test",
        agentId: "a",
        threadTransport: "http",
        intelligenceRunHistory: "paged",
        fetch,
      });
      agent.threadId = "t";
      await agent.connectAgent();
      agent.setMessages([
        { id: "new", role: "user", content: "my next question" },
      ]);
      const core = new CopilotKitCore({});
      const errors = vi.fn();
      core.subscribe({ onError: errors });
      await expect(core.runAgent({ agent })).rejects.toMatchObject({
        name: "IntelligenceThreadHistoryChangedError",
        threadId: "t",
      });
      expect(errors).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.objectContaining({
            name: "IntelligenceThreadHistoryChangedError",
          }),
        }),
      );
      expect(
        calls[1]!.body.forwardedProps.__copilotkitRunHistory
          ?.observedThroughMessageId,
      ).toBe("observed");
      await agent.connectAgent();
      await expect(agent.runAgent()).rejects.toThrow();
      expect(
        calls[3]!.body.forwardedProps.__copilotkitRunHistory
          .observedThroughMessageId,
      ).toBe("other-answer");
    },
  );

  it("advances a known empty model tail only when the server replays accepted input on a state-only run", async () => {
    const persisted = {
      id: "saved-input",
      role: "user" as const,
      content: "change state",
    };
    const { fetch, calls } = fixture([
      Response.json(
        page(
          [
            {
              type: "MESSAGES_SNAPSHOT",
              messages: [],
              metadata: {
                cpki_run_history_page: "replace",
                cpki_run_history_model_tail: null,
              },
            },
          ],
          { runHistory: checkpoint(null, "r1") },
        ),
      ),
      Response.json({
        threadId: "t",
        runId: "canonical",
        runHistoryVersion: 1,
        transport: "http",
      }),
      Response.json(
        page(
          [
            raw("RUN_STARTED", "e1", {
              threadId: "t",
              runId: "canonical",
              input: {
                threadId: "t",
                runId: "canonical",
                messages: [persisted],
              },
            }),
            raw("STATE_SNAPSHOT", "e2", { snapshot: { saved: true } }),
            raw("RUN_FINISHED", "e3", { threadId: "t", runId: "canonical" }),
          ],
          { latestEventId: "e3" },
        ),
      ),
      new Response(null, { status: 409 }),
    ]);
    const agent = new IntelligenceAgent({
      agentId: "a",
      runtimeUrl: "https://runtime.test",
      threadTransport: "http",
      intelligenceRunHistory: "paged",
      fetch,
    });
    agent.threadId = "t";
    await agent.connectAgent();
    agent.addMessage(persisted);
    await agent.runAgent();
    expect(
      calls[1]?.body.forwardedProps.__copilotkitRunHistory
        .observedThroughMessageId,
    ).toBeNull();
    agent.setMessages([]);
    await expect(agent.runAgent()).rejects.toThrow("locked");
    expect(
      calls[3]?.body.forwardedProps.__copilotkitRunHistory
        .observedThroughMessageId,
    ).toBe("saved-input");
  });
  it("keeps a malformed HTTP replacement from unlocking partial model input", async () => {
    const { fetch, calls } = fixture([
      Response.json(
        page([rows("prior")], { runHistory: checkpoint("before", "r1") }),
      ),
      Response.json(
        page([rows("rejected")], {
          runHistory: { version: 1, resetView: true },
        }),
      ),
      Response.json(
        page([rows("fresh")], { runHistory: checkpoint(null, "r2") }),
      ),
    ]);
    const agent = new IntelligenceAgent({
      runtimeUrl: "https://runtime.test",
      agentId: "a",
      threadTransport: "http",
      intelligenceRunHistory: "paged",
      fetch,
    });
    agent.threadId = "t";
    await agent.connectAgent();
    await expect(agent.connectAgent()).rejects.toThrow(
      "Invalid run history checkpoint",
    );
    expect(agent.messages.map((m) => m.id)).toEqual(["prior"]);
    await expect(agent.runAgent()).rejects.toThrow("Reopen the thread");
    expect(calls).toHaveLength(2);
    await agent.connectAgent();
    expect(calls[2]!.body.threadReplay.runHistory).toEqual({ version: 1 });
    expect(agent.messages.map((m) => m.id)).toEqual(["fresh"]);
  });
  it("checks the exclusive suffix once after the lock clears during a read", async () => {
    const pos = { runId: "active", eventId: "e0", seq: 0 };
    const cp = { ...checkpoint("old", "r1"), watermark: pos };
    const { fetch, calls } = fixture([
      Response.json(
        page([rows("initial")], {
          runHistory: cp,
          activeRunId: "active",
          lockFree: false,
        }),
      ),
      Response.json(page([], { latestEventId: "e0", runHistory: cp })),
      Response.json(
        page(
          [
            { type: "RUN_FINISHED", threadId: "t", runId: "active" },
            rows("final", "append"),
          ],
          { latestEventId: "e9", runHistory: checkpoint("old", "r2") },
        ),
      ),
    ]);
    const agent = new IntelligenceAgent({
      runtimeUrl: "https://runtime.test",
      agentId: "a",
      threadTransport: "http",
      intelligenceRunHistory: "paged",
      fetch,
    });
    agent.threadId = "t";
    await agent.connectAgent();
    expect(agent.messages.map((m) => m.id)).toEqual(["initial", "final"]);
    expect(calls).toHaveLength(3);
    expect(calls[1]!.body.threadReplay.runHistory.watermark).toEqual(pos);
    expect(calls[2]!.body.threadReplay).toEqual(calls[1]!.body.threadReplay);
  });
});
