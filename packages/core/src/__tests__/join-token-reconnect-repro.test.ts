import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Subscription } from "rxjs";
import { ɵphoenixSocket$ } from "../utils/phoenix-observable";

/**
 * A stand-in WebSocket so the real phoenix.js Socket runs its own reconnect
 * logic. Each instance is one handshake; it records the URL it was given.
 */
class RecordingWebSocket {
  static handshakes: RecordingWebSocket[] = [];
  readyState = 0;
  binaryType = "arraybuffer";
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onmessage: ((event: unknown) => void) | null = null;

  constructor(public url: string) {
    RecordingWebSocket.handshakes.push(this);
  }

  send(): void {}

  close(code = 1000): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, wasClean: true });
  }

  accept(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  /** The connection drops (or the gateway refuses the handshake). */
  drop(): void {
    this.readyState = 3;
    this.onerror?.({});
    this.onclose?.({ code: 1006, wasClean: false });
  }
}

const tokensSent = () =>
  RecordingWebSocket.handshakes.map((ws) =>
    new URL(ws.url).searchParams.get("join_token"),
  );
const latest = () =>
  RecordingWebSocket.handshakes[RecordingWebSocket.handshakes.length - 1]!;

// The gateway consumes a join token on the first handshake. A reconnect that
// sends the same token again is refused with join_token_spent_or_expired.
describe("realtime reconnect and one-use join tokens", () => {
  let subscription: Subscription | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    RecordingWebSocket.handshakes = [];
  });

  afterEach(() => {
    subscription?.unsubscribe();
    vi.useRealTimers();
  });

  it("never sends a spent join token on a reconnect", async () => {
    let minted = 1;
    const socketOptions = {
      url: "ws://gateway.test/client",
      options: {
        transport: RecordingWebSocket,
        params: { join_token: "jt-1" },
        reconnectAfterMs: () => 100,
      },
      refreshJoinToken: async () => `jt-${++minted}`,
    };
    subscription = ɵphoenixSocket$(socketOptions).subscribe();
    latest().accept();

    latest().drop();
    await vi.advanceTimersByTimeAsync(2_000);
    latest().drop();
    await vi.advanceTimersByTimeAsync(2_000);

    const tokens = tokensSent();
    expect(tokens.length).toBeGreaterThanOrEqual(3);
    // Every handshake carries a token the gateway has not seen.
    expect(tokens).toEqual([...new Set(tokens)]);
  });
});
