// @vitest-environment jsdom
//
// phoenix.js registers its pagehide/pageshow listeners on `window` when its
// module loads, so this file runs in jsdom to drive the real events.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Subscription } from "rxjs";
import { ɵphoenixSocket$ } from "../utils/phoenix-observable";
import type { ɵPhoenixSocketSession } from "../utils/phoenix-observable";
import {
  FakeWebSocket,
  controlledRefresh,
  lastAttempt,
  tokensSent,
} from "./phoenix-fake-websocket";

describe("one-use join tokens across pagehide (real phoenix.js, jsdom)", () => {
  let subscription: Subscription | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.reset();
  });

  afterEach(() => {
    subscription?.unsubscribe();
    subscription = undefined;
    vi.useRealTimers();
  });

  const connect = (refreshJoinToken: () => Promise<string>) => {
    subscription = ɵphoenixSocket$({
      url: "ws://gateway.test/client",
      options: {
        transport: FakeWebSocket,
        params: { join_token: "jt-1" },
        reconnectAfterMs: () => 100,
      },
      refreshJoinToken,
    }).subscribe();
  };

  it("does not open a socket on a hidden page when a refresh in flight resolves", async () => {
    const { refresh, pending } = controlledRefresh();
    connect(refresh);
    lastAttempt().open();

    // The connection drops; phoenix.js tears it down and calls connect(),
    // which starts a refresh. phoenix.js has no connection now.
    lastAttempt().drop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(refresh).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new Event("pagehide"));
    pending[0]!.resolve("jt-2");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(tokensSent()).toEqual(["jt-1"]);

    // pageshow reconnects, with a token minted now.
    window.dispatchEvent(new Event("pageshow"));
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledTimes(2);
    pending[1]!.resolve("jt-3");
    await vi.advanceTimersByTimeAsync(0);
    expect(tokensSent()).toEqual(["jt-1", "jt-3"]);
  });

  it("does not retry a failed refresh while the page is hidden", async () => {
    const { refresh, pending } = controlledRefresh();
    connect(refresh);
    lastAttempt().open();
    lastAttempt().drop();
    await vi.advanceTimersByTimeAsync(1_000);
    pending[0]!.reject(new Error("runtime down"));
    await vi.advanceTimersByTimeAsync(0);

    window.dispatchEvent(new Event("pagehide"));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  // pageshow resumes only a refresh that pagehide interrupted. A socket the
  // app closed must stay closed.
  it("does not reopen a socket the app disconnected when the page comes back", async () => {
    const { refresh } = controlledRefresh();
    const session = await new Promise<ɵPhoenixSocketSession>((resolve) => {
      subscription = ɵphoenixSocket$({
        url: "ws://gateway.test/client",
        options: {
          transport: FakeWebSocket,
          params: { join_token: "jt-1" },
          reconnectAfterMs: () => 100,
        },
        refreshJoinToken: refresh,
      }).subscribe((s) => resolve(s));
    });
    lastAttempt().open();
    session.socket.disconnect();

    window.dispatchEvent(new Event("pagehide"));
    window.dispatchEvent(new Event("pageshow"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refresh).not.toHaveBeenCalled();
    expect(tokensSent()).toEqual(["jt-1"]);
  });

  it("stops listening once the socket is torn down", async () => {
    const removed = vi.spyOn(window, "removeEventListener");
    const { refresh } = controlledRefresh();
    connect(refresh);
    lastAttempt().open();
    lastAttempt().drop();
    await vi.advanceTimersByTimeAsync(1_000);
    window.dispatchEvent(new Event("pagehide"));
    subscription!.unsubscribe();

    window.dispatchEvent(new Event("pageshow"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    const events = removed.mock.calls.map(([type]) => type);
    expect(events).toEqual(expect.arrayContaining(["pagehide", "pageshow"]));
    removed.mockRestore();
  });
});
