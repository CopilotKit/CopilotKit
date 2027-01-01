import { EventType } from "@ag-ui/client";
import type { AbstractAgent, RunAgentInput } from "@ag-ui/client";
import Database from "better-sqlite3";
import fs from "fs";
import os from "os";
import path from "path";
import { firstValueFrom } from "rxjs";
import { toArray } from "rxjs/operators";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SqliteAgentRunner } from "..";

const input = (runId: string): RunAgentInput => ({
  threadId: "t1",
  runId,
  messages: [],
  tools: [],
  context: [],
  state: {},
  forwardedProps: {},
});

/** An agent whose run never settles, like one cut off by a process kill. */
const hangingAgent = () =>
  ({
    runAgent: () => new Promise<void>(() => {}),
    abortRun: () => {},
  }) as unknown as AbstractAgent;

const finishingAgent = () =>
  ({
    runAgent: async (
      run: RunAgentInput,
      { onEvent }: { onEvent: (args: { event: unknown }) => void },
    ) => {
      const ids = { threadId: run.threadId, runId: run.runId };
      onEvent({ event: { type: EventType.RUN_STARTED, ...ids } });
      onEvent({ event: { type: EventType.RUN_FINISHED, ...ids } });
    },
    abortRun: () => {},
  }) as unknown as AbstractAgent;

describe("SqliteAgentRunner stale run lock", () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    vi.useFakeTimers();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-stale-run-"));
    dbPath = path.join(dir, "threads.db");
  });

  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Leaves the database as a process killed mid-run would. */
  function killMidRun() {
    const dead = new SqliteAgentRunner({ dbPath });
    dead.run({ threadId: "t1", input: input("r1"), agent: hangingAgent() });
    // A dead process stops heartbeating.
    vi.clearAllTimers();
    dead.close();
  }

  it("accepts a new run once a dead process's run has gone stale", async () => {
    killMidRun();
    vi.advanceTimersByTime(31_000);

    const restarted = new SqliteAgentRunner({ dbPath });
    expect(await restarted.isRunning({ threadId: "t1" })).toBe(false);

    const events = await firstValueFrom(
      restarted
        .run({ threadId: "t1", input: input("r2"), agent: finishingAgent() })
        .pipe(toArray()),
    );
    expect(events.map((event) => event.type)).toEqual([
      EventType.RUN_STARTED,
      EventType.RUN_FINISHED,
    ]);
    restarted.close();
  });

  it("keeps the lock while the owning runner is still heartbeating", async () => {
    const owner = new SqliteAgentRunner({ dbPath });
    owner.run({ threadId: "t1", input: input("r1"), agent: hangingAgent() });
    vi.advanceTimersByTime(120_000);

    const other = new SqliteAgentRunner({ dbPath });
    expect(await other.isRunning({ threadId: "t1" })).toBe(true);
    expect(() =>
      other.run({
        threadId: "t1",
        input: input("r2"),
        agent: finishingAgent(),
      }),
    ).toThrow("Thread already running");

    const db = new Database(dbPath);
    const row = db
      .prepare("SELECT updated_at FROM run_state WHERE thread_id = 't1'")
      .get() as { updated_at: number };
    expect(Date.now() - row.updated_at).toBeLessThanOrEqual(5_000);
    db.close();

    vi.clearAllTimers();
    owner.close();
    other.close();
  });
});
