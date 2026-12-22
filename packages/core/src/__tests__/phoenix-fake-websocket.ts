import { vi } from "vitest";

/**
 * A WebSocket stand-in for the real phoenix.js Socket, so tests run
 * phoenix.js's own reconnect logic. Each instance is one connection attempt.
 */
export class FakeWebSocket {
  static attempts: FakeWebSocket[] = [];
  /** When set, the next constructor call throws it (and clears it). */
  static throwOnNext: Error | null = null;
  /** When set, every constructor call throws it. */
  static throwAlways: Error | null = null;
  readyState = 0;
  binaryType = "arraybuffer";
  onopen: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onmessage: ((event: unknown) => void) | null = null;

  constructor(public url: string) {
    if (FakeWebSocket.throwAlways) throw FakeWebSocket.throwAlways;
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

  static reset(): void {
    FakeWebSocket.attempts = [];
    FakeWebSocket.throwOnNext = null;
    FakeWebSocket.throwAlways = null;
  }
}

/** The join token each connection attempt carried, in order. */
export const tokensSent = (): Array<string | null> =>
  FakeWebSocket.attempts.map((ws) => ws.joinToken);

/** The latest connection attempt. */
export const lastAttempt = (): FakeWebSocket =>
  FakeWebSocket.attempts[FakeWebSocket.attempts.length - 1]!;

/** A refresh whose calls the test settles one by one. */
export function controlledRefresh() {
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
