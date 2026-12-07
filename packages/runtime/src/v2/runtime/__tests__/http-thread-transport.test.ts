import { AbstractAgent, EventType } from "@ag-ui/client";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import { of, Observable } from "rxjs";
import { afterEach, expect, it, vi } from "vitest";
import { createCopilotRuntimeHandler } from "../core/fetch-handler";
import { CopilotRuntime } from "../core/runtime";
import { CopilotKitIntelligence } from "../intelligence-platform/client";

const threadId = "c014021e-bd71-4886-9a61-0dd58a3d6ee9";
const input = {
  threadId,
  runId: "run",
  messages: [],
  context: [],
  tools: [],
  state: {},
  forwardedProps: {},
  threadTransport: "http",
};
class RegisteredAgent extends AbstractAgent {
  run() {
    return of(
      { type: EventType.RUN_STARTED, threadId, runId: "run" },
      { type: EventType.RUN_FINISHED, threadId, runId: "run" },
    );
  }
}
function runtime(
  agent: AbstractAgent = new RegisteredAgent(),
  user = "identified",
) {
  return createCopilotRuntimeHandler({
    runtime: new CopilotRuntime({
      agents: { test: agent },
      intelligence: new CopilotKitIntelligence({
        apiKey: "project-key",
        apiUrl: "http://platform.test",
      }),
      threadTransport: "http",
      identifyUser: () => ({ id: user, name: "Test" }),
      generateThreadNames: false,
    }),
    basePath: "/runtime",
  });
}
function call(path: string, payload?: unknown) {
  return new Request(
    "http://host/runtime/" + path,
    payload === undefined
      ? {}
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
  );
}
afterEach(() => vi.restoreAllMocks());
it("advertises HTTP and reads a bounded page with server-owned identity", async () => {
  const page = {
    events: [],
    nextCursor: null,
    activeRunId: null,
    lockFree: true,
    latestEventId: null,
    historyWindow: null,
  };
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => Response.json(page));
  const handle = runtime();
  const info = await (await handle(call("info"))).json();
  expect(info.intelligence).toEqual({ threadTransport: "http" });
  const response = await handle(
    call("agent/test/connect", {
      ...input,
      threadReplay: {
        streamMode: "connect",
        runHistory: { version: 1, before: "22" },
      },
    }),
  );
  expect(await response.json()).toEqual(page);
  const [url, options] = fetch.mock.calls.find(([requestUrl]) =>
    String(requestUrl).endsWith("/replay-pages"),
  )!;
  expect(String(url)).toContain(
    "/api/v2/runtime/threads/" + threadId + "/replay-pages",
  );
  expect(JSON.parse(String(options?.body))).toEqual({
    endUserId: "identified",
    agentId: "test",
    streamMode: "connect",
    runHistory: { version: 1, before: "22" },
  });
});
it("reports a missing platform route as unavailable", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response("Cannot POST this route", { status: 404 }),
  );
  const response = await runtime()(
    call("agent/test/connect", {
      ...input,
      threadReplay: { streamMode: "connect", runHistory: { version: 1 } },
    }),
  );
  expect(response.status).toBe(502);
});

it("recovers a lost admission ACK, restores model input, and never reexecutes a replayed run", async () => {
  const model = vi.spyOn(RegisteredAgent.prototype, "run");
  const old = { id: "old", role: "user", content: "private prefix" };
  const visible = {
    id: "visible",
    role: "assistant",
    content: "visible last turn",
  };
  const fresh = { id: "new", role: "user", content: "continue" };
  let attempt: string | undefined;
  const attempts: string[] = [];
  const keys: string[] = [];
  const frames: Array<{
    raw: { type: string; input?: { messages: Array<{ id: string }> } };
  }> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, options) => {
    const path = new URL(String(url)).pathname;
    const body = JSON.parse(String(options?.body ?? "{}"));
    const headers = new Headers(options?.headers);
    if (path.endsWith("/agent-runs")) {
      const nonce = headers.get("X-CPKI-Run-Attempt")!;
      attempts.push(nonce);
      keys.push(headers.get("Idempotency-Key")!);
      if (!attempt) {
        attempt = nonce;
        throw new TypeError("lost response after commit");
      }
      if (attempts.length === 2) {
        return Response.json(
          { code: "IDEMPOTENCY_IN_PROGRESS" },
          {
            status: 409,
            headers: { "Retry-After": "0" },
          },
        );
      }
      return Response.json(
        {
          run: { runId: "run", threadId },
          runnerWrite: {
            proof: "test-proof",
            renewalSecret: "renew",
            proofExpiresAt: new Date(Date.now() + 30_000).toISOString(),
            leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
          },
        },
        {
          headers: {
            "Idempotency-Replayed": "true",
            "X-CPKI-Run-Attempt": attempt,
          },
        },
      );
    }
    if (path.endsWith("/messages"))
      return Response.json({ format: "agui", messages: [old, visible] });
    if (path.endsWith("/events")) {
      expect(headers.get("X-CPKI-Runner-Write-Proof")).toBe("test-proof");
      const first = frames.length + 1;
      frames.push(...body.events);
      return Response.json({
        firstEventSeq: first,
        lastEventSeq: frames.length,
      });
    }
    if (path === "/api/threads/" + threadId)
      return Response.json({
        thread: { id: threadId, name: "Existing", agentId: "test" },
      });
    return Response.json({});
  });
  const payload = {
    ...input,
    messages: [visible, fresh],
    forwardedProps: {
      __copilotkitRunHistory: { version: 1, fromMessageId: "visible" },
    },
  };
  const response = await runtime()(call("agent/test/run", payload));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    threadId,
    runId: "run",
    transport: "http",
    runHistoryVersion: 1,
  });
  await vi.waitFor(() => expect(frames.at(-1)?.raw.type).toBe("RUN_FINISHED"));
  expect(model).toHaveBeenCalledTimes(1);
  expect(
    (
      model.mock.calls[0] as unknown as [{ messages: Array<{ id: string }> }]
    )[0].messages.map((m) => m.id),
  ).toEqual(["old", "visible", "new"]);
  expect(frames[0]?.raw.input?.messages.map((m) => m.id)).toEqual(["new"]);
  expect((await runtime()(call("agent/test/run", payload))).status).toBe(200);
  expect(model).toHaveBeenCalledTimes(1);
  expect(new Set(keys).size).toBe(1);
  expect(attempts[0]).toBe(attempts[1]);
  expect(attempts[2]).toBe(attempts[0]);
  expect(attempts[3]).not.toBe(attempts[0]);
});

it("stops a quiet registered agent from a second runtime after the stop is recorded", async () => {
  const aborted = vi.fn();
  class QuietAgent extends AbstractAgent {
    run(): Observable<BaseEvent> {
      return new Observable((observer) => {
        observer.next({ type: EventType.RUN_STARTED, runId: "run", threadId });
        return aborted;
      });
    }
  }
  const frames: Array<{ raw: { type: string } }> = [];
  let stop = false;
  const checks: Array<[string, string]> = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, opts) => {
    const { pathname, searchParams } = new URL(String(url));
    const body = JSON.parse(String(opts?.body ?? "{}"));
    if (pathname.endsWith("/stop-request")) {
      const scope =
        opts?.method === "PUT"
          ? body
          : Object.fromEntries(searchParams.entries());
      checks.push([opts?.method ?? "", scope.endUserId]);
      if (scope.agentId !== "test" || scope.endUserId !== "identified")
        return Response.json({ code: "THREAD_NOT_FOUND" }, { status: 404 });
      if (opts?.method === "PUT") stop = true;
      return Response.json({ stopRequested: stop });
    }
    if (pathname.endsWith("/agent-runs"))
      return Response.json(
        {
          run: { runId: "run", threadId },
          runnerWrite: {
            proof: "test-proof",
            renewalSecret: "renew",
            proofExpiresAt: new Date(Date.now() + 30_000).toISOString(),
            leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
          },
        },
        {
          headers: {
            "X-CPKI-Run-Attempt": new Headers(opts?.headers).get(
              "X-CPKI-Run-Attempt",
            )!,
          },
        },
      );
    if (pathname.endsWith("/events")) {
      const first = frames.length + 1;
      frames.push(...body.events);
      return Response.json({
        firstEventSeq: first,
        lastEventSeq: frames.length,
      });
    }
    if (pathname.endsWith("/messages")) return Response.json({ messages: [] });
    return Response.json({
      thread: { id: threadId, name: "test", agentId: "test" },
    });
  });
  expect(
    (await runtime(new QuietAgent())(call("agent/test/run", input))).status,
  ).toBe(200);
  expect(
    (
      await runtime(
        new QuietAgent(),
        "other",
      )(
        call("agent/test/stop/" + threadId, {
          runId: "run",
          threadTransport: "http",
        }),
      )
    ).status,
  ).toBe(404);
  expect(stop).toBe(false);
  const stopped = await runtime()(
    call("agent/test/stop/" + threadId, {
      runId: "run",
      threadTransport: "http",
    }),
  );
  expect(await stopped.json()).toMatchObject({ stopped: true });
  await vi.waitFor(() => expect(frames.at(-1)?.raw.type).toBe("RUN_FINISHED"), {
    timeout: 4000,
  });
  expect(checks).toContainEqual(["GET", "identified"]);
  expect(aborted).toHaveBeenCalled();
});

it("keeps ordered event batches and their identities on an ambiguous commit", async () => {
  class TokenAgent extends AbstractAgent {
    run(modelInput: RunAgentInput): Observable<BaseEvent> {
      return new Observable((observer) => {
        observer.next({
          type: EventType.RUN_STARTED,
          threadId,
          runId: modelInput.runId,
        });
        observer.next({
          type: EventType.TEXT_MESSAGE_START,
          messageId: "m",
          role: "assistant",
        });
        for (let i = 0; i < 80; i++)
          observer.next({
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId: "m",
            delta: "a",
          });
        observer.next({ type: EventType.TEXT_MESSAGE_END, messageId: "m" });
        observer.next({
          type: EventType.RUN_FINISHED,
          threadId,
          runId: modelInput.runId,
        });
        observer.complete();
      });
    }
  }
  const attempts: Array<{ key: string | null; ids: string[] }> = [];
  const ack = new Map<
    string,
    { firstEventSeq: number; lastEventSeq: number }
  >();
  let latest = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, opts) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/agent-runs"))
      return Response.json(
        {
          run: { runId: "run", threadId },
          runnerWrite: {
            proof: "test-proof",
            renewalSecret: "renew",
            proofExpiresAt: new Date(Date.now() + 30_000).toISOString(),
            leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
          },
        },
        {
          headers: {
            "X-CPKI-Run-Attempt": new Headers(opts?.headers).get(
              "X-CPKI-Run-Attempt",
            )!,
          },
        },
      );
    if (path.endsWith("/messages")) return Response.json({ messages: [] });
    if (path.endsWith("/events")) {
      const { events } = JSON.parse(String(opts?.body));
      const key = new Headers(opts?.headers).get("Idempotency-Key")!;
      attempts.push({
        key,
        ids: events.map((e: { eventId: string }) => e.eventId),
      });
      if (!ack.has(key)) {
        ack.set(key, {
          firstEventSeq: latest + 1,
          lastEventSeq: latest + events.length,
        });
        latest += events.length;
        if (ack.size === 1) throw new TypeError("response was lost");
      }
      return Response.json(ack.get(key));
    }
    return Response.json({
      thread: { id: threadId, name: "T", agentId: "test" },
    });
  });
  expect(
    (await runtime(new TokenAgent())(call("agent/test/run", input))).status,
  ).toBe(200);
  await vi.waitFor(() => expect(latest).toBe(84));
  expect(attempts[0]).toEqual(attempts[1]);
  expect(ack.size).toBeLessThanOrEqual(4);
  expect(
    new Set(attempts.filter((a, i) => i !== 1).flatMap((a) => a.ids)).size,
  ).toBe(84);
});

it("splits large valid frames and commits a visible terminal for a rejected singleton", async () => {
  const payload = "x".repeat(4.5 * 1024 * 1024);
  class LargeAgent extends AbstractAgent {
    run(): Observable<BaseEvent> {
      return of(
        { type: EventType.RUN_STARTED, threadId, runId: "run" },
        { type: EventType.CUSTOM, name: "large-a", value: payload },
        { type: EventType.CUSTOM, name: "large-b", value: payload },
        { type: EventType.CUSTOM, name: "server-oversize", value: payload },
        { type: EventType.RUN_FINISHED, threadId, runId: "run" },
      );
    }
  }
  const committed: Array<{
    type: string;
    name?: string;
    code?: string;
    metadata: { cpki_event_seq: number };
  }> = [];
  let largest = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, opts) => {
    const path = new URL(String(url)).pathname,
      headers = new Headers(opts?.headers);
    if (path.endsWith("/agent-runs"))
      return Response.json(
        {
          run: { threadId, runId: "run" },
          runnerWrite: {
            proof: "proof",
            renewalSecret: "renew",
            proofExpiresAt: new Date(Date.now() + 30000).toISOString(),
            leaseExpiresAt: new Date(Date.now() + 120000).toISOString(),
          },
        },
        {
          headers: { "X-CPKI-Run-Attempt": headers.get("X-CPKI-Run-Attempt")! },
        },
      );
    if (path.endsWith("/events")) {
      const wire = String(opts?.body);
      largest = Math.max(largest, Buffer.byteLength(wire));
      const { events } = JSON.parse(wire);
      if (
        Buffer.byteLength(wire) > 8 * 1024 * 1024 ||
        events.some(
          (e: { raw: { name?: string } }) => e.raw.name === "server-oversize",
        )
      )
        return Response.json(
          { code: "RUN_EVENT_BATCH_TOO_LARGE" },
          { status: 413 },
        );
      const first = committed.length + 1;
      for (const e of events) committed.push(e.raw);
      return Response.json({
        firstEventSeq: first,
        lastEventSeq: committed.length,
      });
    }
    if (path.endsWith("/messages")) return Response.json({ messages: [] });
    return Response.json({
      thread: { id: threadId, name: "existing", agentId: "test" },
    });
  });
  expect(
    (await runtime(new LargeAgent())(call("agent/test/run", input))).status,
  ).toBe(200);
  await vi.waitFor(() => expect(committed.at(-1)?.type).toBe("RUN_ERROR"), {
    timeout: 1800,
  });
  expect(largest).toBeLessThanOrEqual(8 * 1024 * 1024);
  expect(committed.map((e) => e.name ?? e.type)).toEqual([
    "RUN_STARTED",
    "large-a",
    "large-b",
    "RUN_ERROR",
  ]);
  expect(committed.map((e) => e.metadata.cpki_event_seq)).toEqual([1, 2, 3, 4]);
  expect(committed.at(-1)?.code).toBe("RUN_EVENT_TOO_LARGE");
});
