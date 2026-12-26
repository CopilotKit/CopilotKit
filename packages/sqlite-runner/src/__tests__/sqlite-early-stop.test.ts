import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AbstractAgent,
  EventType,
  HttpAgent,
  enforceEvents,
  verifyEvents,
} from "@ag-ui/client";
import type { RunAgentInput, RunAgentResult } from "@ag-ui/client";
import { EMPTY, firstValueFrom, from, toArray } from "rxjs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThreadAlreadyRunningError } from "@copilotkit/runtime/v2";
import { SqliteAgentRunner } from "../sqlite-runner";

class DeferredAbortAgent extends AbstractAgent {
  public finishAbort: (() => void) | undefined;

  run() {
    return EMPTY;
  }

  override runAgent(): Promise<RunAgentResult> {
    return new Promise((_resolve, reject) => {
      this.finishAbort = () =>
        reject(new DOMException("Aborted", "AbortError"));
    });
  }

  override abortRun(): void {
    // Abort settles asynchronously when finishAbort() is called.
  }
}

class ResolvingAbortAgent extends AbstractAgent {
  private finish: (() => void) | undefined;

  run() {
    return EMPTY;
  }

  override runAgent(): Promise<RunAgentResult> {
    return new Promise((resolve) => {
      this.finish = () => resolve({ result: undefined, newMessages: [] });
    });
  }

  override abortRun(): void {
    this.finish?.();
  }
}

describe("SqliteAgentRunner stop before the first event", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ["1.0", "http"],
    [undefined, "http"],
    ["1.0", "resolving"],
    [undefined, "resolving"],
  ] as const)(
    "keeps valid live and replay events for %s / %s",
    async (protocolVersion, transport) => {
      const runner = new SqliteAgentRunner();
      const threadId = crypto.randomUUID();
      const runId = crypto.randomUUID();
      const input: RunAgentInput = {
        threadId,
        runId,
        messages: [
          { id: "user-prompt", role: "user", content: "Start a task" },
        ],
        tools: [],
        context: [],
        state: {},
        forwardedProps: {},
        ...(protocolVersion ? { protocolVersion } : {}),
      };
      let requestStarted: (() => void) | undefined;
      const started = new Promise<void>((resolve) => {
        requestStarted = resolve;
      });
      vi.stubGlobal(
        "fetch",
        vi.fn((_url: string | URL | Request, init?: RequestInit) => {
          requestStarted?.();
          return new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            if (!signal) throw new Error("Missing request signal");
            const abort = () =>
              reject(new DOMException("Aborted", "AbortError"));
            if (signal.aborted) abort();
            else signal.addEventListener("abort", abort, { once: true });
          });
        }),
      );
      const agent =
        transport === "http"
          ? new HttpAgent({ url: "http://agent.test", threadId })
          : new ResolvingAbortAgent();
      try {
        const result = firstValueFrom(
          runner.run({ threadId, input, agent }).pipe(toArray()),
        );
        if (transport === "http") await started;
        const live = firstValueFrom(
          runner.connect({ threadId }).pipe(toArray()),
        );
        expect(await runner.stop({ threadId })).toBe(true);
        const events = await result;
        expect(events.map((event) => event.type)).toEqual([
          EventType.RUN_STARTED,
          EventType.RUN_FINISHED,
        ]);
        expect(events[0]).toMatchObject({ threadId, runId, input });
        expect(events[1]).toEqual({
          type: EventType.RUN_FINISHED,
          threadId,
          runId,
          ...(protocolVersion ? { outcome: { type: "cancelled" } } : {}),
        });
        expect(
          await firstValueFrom(
            from(events).pipe(enforceEvents(), verifyEvents(), toArray()),
          ),
        ).toEqual(events);
        expect(await live).toEqual(events);
        expect(
          await firstValueFrom(
            runner
              .connect({ threadId })
              .pipe(enforceEvents(), verifyEvents(), toArray()),
          ),
        ).toEqual(events);
        expect(await runner.isRunning({ threadId })).toBe(false);
      } finally {
        runner.close();
      }
    },
  );

  it("rejects a concurrent run while a stopped run is still finalizing, then allows a new run once teardown finishes", async () => {
    const runner = new SqliteAgentRunner();
    const threadId = crypto.randomUUID();
    const agent1 = new DeferredAbortAgent();
    const agent2 = new ResolvingAbortAgent();
    const makeInput = (runId: string): RunAgentInput => ({
      threadId,
      runId,
      messages: [],
      tools: [],
      context: [],
      state: {},
      forwardedProps: {},
    });

    try {
      const run1Done = firstValueFrom(
        runner
          .run({ threadId, input: makeInput("run-1"), agent: agent1 })
          .pipe(toArray()),
      );

      expect(await runner.stop({ threadId })).toBe(true);

      // Run 1 has been asked to stop, but its async teardown has not finished yet.
      expect(() =>
        runner.run({ threadId, input: makeInput("run-2"), agent: agent2 }),
      ).toThrow(ThreadAlreadyRunningError);

      agent1.finishAbort?.();
      const run1Events = await run1Done;
      expect(run1Events.map((event) => event.type)).toEqual([
        EventType.RUN_STARTED,
        EventType.RUN_FINISHED,
      ]);

      // Once run 1 finishes finalizing, a new run on the same thread succeeds cleanly.
      const run2Done = firstValueFrom(
        runner
          .run({ threadId, input: makeInput("run-2"), agent: agent2 })
          .pipe(toArray()),
      );
      expect(await runner.isRunning({ threadId })).toBe(true);
      expect(await runner.stop({ threadId })).toBe(true);
      const run2Events = await run2Done;
      expect(run2Events.map((event) => event.type)).toEqual([
        EventType.RUN_STARTED,
        EventType.RUN_FINISHED,
      ]);
      expect(await runner.isRunning({ threadId })).toBe(false);
    } finally {
      agent1.finishAbort?.();
      agent2.abortRun();
      runner.close();
    }
  });

  it("preserves a successor run started synchronously from a completion callback", async () => {
    const runner = new SqliteAgentRunner();
    const threadId = crypto.randomUUID();
    const agent1 = new DeferredAbortAgent();
    const agent2 = new ResolvingAbortAgent();
    const makeInput = (runId: string): RunAgentInput => ({
      threadId,
      runId,
      messages: [],
      tools: [],
      context: [],
      state: {},
      forwardedProps: {},
    });

    let run2Done: Promise<unknown[]> | undefined;
    try {
      const run1Done = new Promise<void>((resolve) => {
        runner
          .run({ threadId, input: makeInput("run-1"), agent: agent1 })
          .subscribe({
            complete: () => {
              run2Done = firstValueFrom(
                runner
                  .run({ threadId, input: makeInput("run-2"), agent: agent2 })
                  .pipe(toArray()),
              );
              resolve();
            },
          });
      });

      expect(await runner.stop({ threadId })).toBe(true);
      agent1.finishAbort?.();
      await run1Done;

      expect(run2Done).toBeDefined();
      expect(await runner.isRunning({ threadId })).toBe(true);
      expect(await runner.stop({ threadId })).toBe(true);
      await run2Done;
      expect(await runner.isRunning({ threadId })).toBe(false);
    } finally {
      agent1.finishAbort?.();
      agent2.abortRun();
      runner.close();
    }
  });

  it("does not clear another runner instance's active run_state when a stopped run settles", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-runner-cross-"));
    const dbPath = path.join(dir, "runner.db");
    const runnerA = new SqliteAgentRunner({ dbPath });
    const runnerB = new SqliteAgentRunner({ dbPath });
    const threadId = crypto.randomUUID();
    const agent1 = new DeferredAbortAgent();
    const agent2 = new ResolvingAbortAgent();
    const makeInput = (runId: string): RunAgentInput => ({
      threadId,
      runId,
      messages: [],
      tools: [],
      context: [],
      state: {},
      forwardedProps: {},
    });

    try {
      const run1Done = firstValueFrom(
        runnerA
          .run({ threadId, input: makeInput("run-1"), agent: agent1 })
          .pipe(toArray()),
      );

      expect(await runnerA.stop({ threadId })).toBe(true);

      // Instance B starts a new run on the same DB file before instance A's run-1 settles.
      const run2Done = firstValueFrom(
        runnerB
          .run({ threadId, input: makeInput("run-2"), agent: agent2 })
          .pipe(toArray()),
      );

      // Now instance A's run-1 finishes unwinding; it must not clear run-2's DB run_state.
      agent1.finishAbort?.();
      await run1Done;

      expect(await runnerB.isRunning({ threadId })).toBe(true);
      expect(await runnerB.stop({ threadId })).toBe(true);
      await run2Done;
      expect(await runnerB.isRunning({ threadId })).toBe(false);
    } finally {
      agent1.finishAbort?.();
      agent2.abortRun();
      runnerA.close();
      runnerB.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
