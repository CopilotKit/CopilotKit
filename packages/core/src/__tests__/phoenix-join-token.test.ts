import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Subscription } from "rxjs";
import {
  ɵobservePhoenixSocketHealth$,
  ɵobservePhoenixSocketSignals$,
  ɵphoenixSocket$,
} from "../utils/phoenix-observable";
import type {
  ɵPhoenixSocketLike,
  ɵPhoenixSocketSignal,
} from "../utils/phoenix-observable";

/**
 * A WebSocket stand-in for the real phoenix.js Socket, so these tests run
 * phoenix.js's own reconnect logic. Each instance is one connection attempt.
 */
class FakeWebSocket {
  static attempts: FakeWebSocket[] = [];
  /** When set, the next constructor call throws it (and clears it). */
  static throwOnNext: Error | null = null;
  readyState = 0;
  binaryType = "arraybuffer";
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onmessage: ((event: unknown) => void) | null = null;

  constructor(public url: string) {
    const error = FakeWebSocket.throwOnNext;
    if (error) {
      FakeWebSocket.throwOnNext = null;
      throw error;
    }
    FakeWebSocket.attempts.push(this);
  }

  get joinToken(): string | null {
    return new URL(this.url).searchParams.get("join_token");
  }

  send(): void {}

  close(code = 1000): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, wasClean: true });
  }

  /** The gateway accepts the handshake. */
  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  /** The connection drops, or the gateway refuses the handshake. */
  drop(): void {
    this.readyState = 3;
    this.onerror?.({});
    this.onclose?.({ code: 1006, wasClean: false });
  }
}

const tokensSent = () => FakeWebSocket.attempts.map((ws) => ws.joinToken);
const last = () => FakeWebSocket.attempts[FakeWebSocket.attempts.length - 1]!;

/** How long refreshes may fail before the socket gives up (5 minutes). */
const REFRESH_GIVE_UP_MS = 5 * 60_000;

/** A refresh whose calls the test settles one by one. */
function controlledRefresh() {
  const pending: Array<{
    resolve: (token: string) => void;
    reject: (error: Error) => void;
  }> = [];
  const refresh = vi.fn(
    () =>
      new Promise<string>((resolve, reject) => {
        pending.push({ resolve, reject });
      }),
  );
  return { refresh, pending };
}

describe("one-use join tokens on a real phoenix.js socket", () => {
  let subscription: Subscription | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.attempts = [];
    FakeWebSocket.throwOnNext = null;
  });

  afterEach(() => {
    subscription?.unsubscribe();
    subscription = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const socket$For = (
    refreshJoinToken?: () => Promise<string>,
    reconnectAfterMs: (tries: number) => number = () => 100,
  ) =>
    ɵphoenixSocket$({
      url: "ws://gateway.test/client",
      options: {
        transport: FakeWebSocket,
        params: { join_token: "jt-1", copilotkit_version: "test" },
        reconnectAfterMs,
      },
      refreshJoinToken,
    });

  /** Subscribes and records signals and the socket. */
  const connect = (
    refreshJoinToken?: () => Promise<string>,
    reconnectAfterMs?: (tries: number) => number,
  ) => {
    const signals: ɵPhoenixSocketSignal[] = [];
    let socket: ɵPhoenixSocketLike | undefined;
    subscription = socket$For(refreshJoinToken, reconnectAfterMs).subscribe(
      (session) => {
        socket = session.socket;
        session.signals$.subscribe((signal) => signals.push(signal));
      },
    );
    return { signals, socket: () => socket! };
  };

  it("never reconnects with a token the gateway already consumed", async () => {
    let minted = 1;
    connect(async () => `jt-${++minted}`);
    last().open();

    // The connection drops; phoenix.js reconnects on its own.
    last().drop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(tokensSent()).toEqual(["jt-1", "jt-2"]);

    // The gateway refuses the next handshake too; the retry needs yet another
    // fresh token, never jt-2 again.
    last().drop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(tokensSent()).toEqual(["jt-1", "jt-2", "jt-3"]);

    // Other params are kept on every attempt.
    expect(new URL(last().url).searchParams.get("copilotkit_version")).toBe(
      "test",
    );
  });

  it("does not reconnect at all when it cannot mint a token, and says so", async () => {
    const { signals } = connect();
    last().open();
    last().drop();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(tokensSent()).toEqual(["jt-1"]);
    expect(signals.map((s) => s.type)).toEqual(["open", "error", "error"]);
    // Nothing will ever retry, so the second error is fatal.
    expect(signals[2]).toMatchObject({ type: "error", fatal: true });
  });

  it("retries a failed refresh without counting it as a failed connection", async () => {
    const { refresh, pending } = controlledRefresh();
    const { signals } = connect(refresh);
    last().open();
    last().drop();
    await vi.advanceTimersByTimeAsync(200);
    expect(refresh).toHaveBeenCalledTimes(1);

    pending[0]!.reject(new Error("runtime down"));
    await vi.advanceTimersByTimeAsync(1_000);
    // Only the drop is a connection error; the refresh failure is not.
    expect(signals.map((s) => s.type)).toEqual(["open", "error"]);
    expect(refresh).toHaveBeenCalledTimes(2);

    pending[1]!.resolve("jt-2");
    await vi.advanceTimersByTimeAsync(0);
    expect(tokensSent()).toEqual(["jt-1", "jt-2"]);
  });

  it("backs off failed refreshes exponentially, capped at 30s", async () => {
    // Jitter at its top: the delay is the full backoff.
    vi.spyOn(Math, "random").mockReturnValue(1 - Number.EPSILON);
    const { refresh, pending } = controlledRefresh();
    connect(refresh);
    last().open();
    last().drop();
    await vi.advanceTimersByTimeAsync(100);
    expect(refresh).toHaveBeenCalledTimes(1);

    const gaps: number[] = [];
    for (let failure = 1; failure <= 7; failure += 1) {
      pending[failure - 1]!.reject(new Error("runtime down"));
      const before = Date.now();
      while (refresh.mock.calls.length === failure) {
        await vi.advanceTimersByTimeAsync(100);
      }
      gaps.push(Date.now() - before);
    }

    expect(gaps).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
  });

  it("jitters both reconnect and refresh delays", async () => {
    // Jitter at its bottom: every delay is halved.
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { refresh, pending } = controlledRefresh();
    connect(refresh, () => 1_000);
    last().open();
    last().drop();

    await vi.advanceTimersByTimeAsync(499);
    expect(refresh).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(refresh).toHaveBeenCalledTimes(1);

    pending[0]!.reject(new Error("runtime down"));
    await vi.advanceTimersByTimeAsync(499);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("gives up with the refresh error once refreshes failed for minutes", async () => {
    const refresh = vi.fn(() =>
      Promise.reject(new Error("401 MEMORY_CREDENTIALS_FAILED")),
    );
    const socket$ = socket$For(refresh);
    let gaveUp: Error | undefined;
    subscription = ɵobservePhoenixSocketHealth$(
      ɵobservePhoenixSocketSignals$(socket$),
      5,
    ).subscribe({ error: (error: Error) => (gaveUp = error) });
    last().open();
    last().drop();

    await vi.advanceTimersByTimeAsync(REFRESH_GIVE_UP_MS - 60_000);
    expect(gaveUp).toBeUndefined();

    await vi.advanceTimersByTimeAsync(120_000);
    expect(gaveUp?.message).toContain("401 MEMORY_CREDENTIALS_FAILED");
    expect(gaveUp?.message).toMatch(/^WebSocket connection failed after/);
    // The original refresh error is kept, not only its message.
    expect(gaveUp?.cause).toMatchObject({
      cause: expect.objectContaining({
        message: "401 MEMORY_CREDENTIALS_FAILED",
      }),
    });

    // It stops trying.
    const calls = refresh.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(refresh.mock.calls.length).toBe(calls);
  });

  it("rides out a short gateway outage, and gives up on a long one", async () => {
    let minted = 1;
    const socket$ = socket$For(async () => `jt-${++minted}`);
    const health = { gaveUp: false };
    subscription = ɵobservePhoenixSocketHealth$(
      ɵobservePhoenixSocketSignals$(socket$),
      5,
      { minOutageMs: 5 * 60_000 },
    ).subscribe({ error: () => (health.gaveUp = true) });
    last().open();

    // A 30s deploy: every handshake fails, far more than 5 times.
    for (let i = 0; i < 30; i += 1) {
      last().drop();
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(health.gaveUp).toBe(false);
    last().open();

    // A long outage (more than 5 minutes) still ends.
    for (let i = 0; i < 400; i += 1) {
      if (health.gaveUp) break;
      last().drop();
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(health.gaveUp).toBe(true);
    expect(new Set(tokensSent()).size).toBe(FakeWebSocket.attempts.length);
  });

  it("reports a connect that throws after a refresh instead of losing it", async () => {
    const { refresh, pending } = controlledRefresh();
    const { signals } = connect(refresh);
    last().open();
    last().drop();
    await vi.advanceTimersByTimeAsync(200);

    FakeWebSocket.throwOnNext = new Error("bad url");
    pending[0]!.resolve("jt-2");
    await vi.advanceTimersByTimeAsync(0);

    expect(signals.at(-1)).toMatchObject({ type: "error" });
    expect((signals.at(-1) as { error: Error }).error.message).toBe("bad url");
  });

  describe("after teardown", () => {
    it("does not connect when a refresh in flight succeeds", async () => {
      const { refresh, pending } = controlledRefresh();
      connect(refresh);
      last().open();
      last().drop();
      await vi.advanceTimersByTimeAsync(200);
      expect(refresh).toHaveBeenCalledTimes(1);

      subscription!.unsubscribe();
      pending[0]!.resolve("jt-2");
      await vi.advanceTimersByTimeAsync(60_000);

      expect(tokensSent()).toEqual(["jt-1"]);
    });

    it("schedules nothing when a refresh in flight fails", async () => {
      const { refresh, pending } = controlledRefresh();
      connect(refresh);
      last().open();
      last().drop();
      await vi.advanceTimersByTimeAsync(200);

      subscription!.unsubscribe();
      pending[0]!.reject(new Error("runtime down"));
      await vi.advanceTimersByTimeAsync(0);

      expect(vi.getTimerCount()).toBe(0);
    });

    it("cancels a pending refresh retry", async () => {
      const { refresh, pending } = controlledRefresh();
      connect(refresh);
      last().open();
      last().drop();
      await vi.advanceTimersByTimeAsync(200);
      pending[0]!.reject(new Error("runtime down"));
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      subscription!.unsubscribe();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(refresh).toHaveBeenCalledTimes(1);
    });

    it("ignores connect() calls", async () => {
      let minted = 1;
      const { socket } = connect(async () => `jt-${++minted}`);
      last().open();
      subscription!.unsubscribe();

      socket().connect();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(tokensSent()).toEqual(["jt-1"]);
    });
  });

  it("does not reconnect a page hidden while a refresh is in flight", async () => {
    const { refresh, pending } = controlledRefresh();
    const { socket } = connect(refresh);
    last().open();
    last().drop();
    await vi.advanceTimersByTimeAsync(200);

    // phoenix.js disconnects on pagehide.
    socket().disconnect();
    pending[0]!.resolve("jt-2");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(tokensSent()).toEqual(["jt-1"]);

    // pageshow connects again, with a fresh token.
    socket().connect();
    await vi.advanceTimersByTimeAsync(0);
    pending[1]!.resolve("jt-3");
    await vi.advanceTimersByTimeAsync(0);
    expect(tokensSent()).toEqual(["jt-1", "jt-3"]);
  });
});
