import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Subscription } from "rxjs";
import {
  ɵobservePhoenixSocketHealth$,
  ɵobservePhoenixSocketSignals$,
  ɵphoenixSocket$,
} from "../utils/phoenix-observable";

/**
 * A WebSocket stand-in for the real phoenix.js Socket, so these tests run
 * phoenix.js's own reconnect logic. Each instance is one connection attempt.
 */
class FakeWebSocket {
  static attempts: FakeWebSocket[] = [];
  readyState = 0;
  binaryType = "arraybuffer";
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onmessage: ((event: unknown) => void) | null = null;

  constructor(public url: string) {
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

describe("one-use join tokens on a real phoenix.js socket", () => {
  let subscription: Subscription | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.attempts = [];
  });

  afterEach(() => {
    subscription?.unsubscribe();
    subscription = undefined;
    vi.useRealTimers();
  });

  const connect = (refreshJoinToken?: () => Promise<string>) => {
    const socket$ = ɵphoenixSocket$({
      url: "ws://gateway.test/client",
      options: {
        transport: FakeWebSocket,
        params: { join_token: "jt-1", copilotkit_version: "test" },
        reconnectAfterMs: () => 100,
      },
      refreshJoinToken,
    });
    const signals: string[] = [];
    subscription = ɵobservePhoenixSocketSignals$(socket$).subscribe((signal) =>
      signals.push(signal.type),
    );
    return signals;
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

  it("does not reconnect at all when it cannot mint a token", async () => {
    const signals = connect();
    last().open();
    last().drop();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(tokensSent()).toEqual(["jt-1"]);
    // An error signal per stopped attempt lets the caller's health check act.
    expect(signals).toEqual(["open", "error", "error"]);
  });

  it("reports a failed refresh and retries it with backoff", async () => {
    const refresh = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("runtime down"))
      .mockResolvedValueOnce("jt-2");
    const signals = connect(refresh);
    last().open();
    last().drop();

    await vi.advanceTimersByTimeAsync(200);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(tokensSent()).toEqual(["jt-1"]);
    expect(signals).toEqual(["open", "error", "error"]);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(tokensSent()).toEqual(["jt-1", "jt-2"]);
  });

  it("lets the health check give up on endless refused handshakes", async () => {
    let minted = 1;
    const socket$ = ɵphoenixSocket$({
      url: "ws://gateway.test/client",
      options: {
        transport: FakeWebSocket,
        params: { join_token: "jt-1" },
        reconnectAfterMs: () => 100,
      },
      refreshJoinToken: async () => `jt-${++minted}`,
    });
    const outcome = { gaveUp: false };
    subscription = ɵobservePhoenixSocketHealth$(
      ɵobservePhoenixSocketSignals$(socket$),
      5,
    ).subscribe({ error: () => (outcome.gaveUp = true) });

    // Every handshake is refused.
    for (let i = 0; i < 5; i += 1) {
      last().drop();
      await vi.advanceTimersByTimeAsync(1_000);
    }

    expect(outcome.gaveUp).toBe(true);
    expect(new Set(tokensSent()).size).toBe(FakeWebSocket.attempts.length);
    const attemptsAtGiveUp = FakeWebSocket.attempts.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeWebSocket.attempts.length).toBe(attemptsAtGiveUp);
  });
});
