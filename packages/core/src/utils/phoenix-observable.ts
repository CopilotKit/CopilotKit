import { Socket } from "phoenix";
import {
  EMPTY,
  NEVER,
  Observable,
  Subject,
  concat,
  defer,
  merge,
  of,
  throwError,
} from "rxjs";
import {
  filter,
  finalize,
  mergeMap,
  scan,
  shareReplay,
  switchMap,
  take,
} from "rxjs/operators";

/**
 * Minimal Phoenix push contract used by the observable adapters.
 */
export interface ɵPhoenixPushLike {
  receive(
    status: string,
    callback: (payload?: unknown) => unknown,
  ): ɵPhoenixPushLike;
}

/**
 * Minimal Phoenix channel contract used by the observable adapters.
 */
export interface ɵPhoenixChannelLike {
  on(event: string, callback: (payload: unknown) => void): number;
  off(event: string, ref?: number): void;
  onError?(callback: (reason?: unknown) => void): unknown;
  join(params?: Record<string, unknown>): ɵPhoenixPushLike;
  push?(event: string, payload: unknown): ɵPhoenixPushLike;
  leave(): void;
}

/**
 * Channel join params. phoenix.js also accepts a function, which it calls on
 * every join and rejoin, so a rejoin can send params that changed since the
 * first join (for example a newer resume cursor).
 */
export type ɵPhoenixChannelParams =
  | Record<string, unknown>
  | (() => Record<string, unknown>);

/**
 * Minimal Phoenix socket contract used by the observable adapters.
 */
export interface ɵPhoenixSocketLike {
  connect(): void;
  /** phoenix.js reports "connecting", "open", "closing" or "closed". */
  connectionState?(): string;
  disconnect(): void;
  channel(topic: string, params?: ɵPhoenixChannelParams): ɵPhoenixChannelLike;
  onError(callback: (error?: unknown) => void): unknown;
  onOpen(callback: () => void): unknown;
}

/**
 * Socket lifecycle notifications exposed by {@link ɵphoenixSocket$}.
 */
export type ɵPhoenixSocketSignal =
  | { type: "open" }
  | {
      type: "error";
      error?: unknown;
      /**
       * Set when the socket will not try again (for example, no fresh join
       * token could be minted for minutes). The health check gives up at once.
       */
      fatal?: boolean;
    };

/**
 * Terminal outcomes of a Phoenix channel join attempt.
 */
export type ɵPhoenixJoinOutcome =
  | { type: "joined" }
  | { type: "error"; response?: unknown }
  | { type: "timeout" };

/**
 * Active Phoenix socket session plus its derived lifecycle stream.
 */
export interface ɵPhoenixSocketSession {
  socket: ɵPhoenixSocketLike;
  signals$: Observable<ɵPhoenixSocketSignal>;
}

/**
 * Active Phoenix channel session plus its derived join-outcome stream.
 */
export interface ɵPhoenixChannelSession {
  channel: ɵPhoenixChannelLike;
  joinOutcome$: Observable<ɵPhoenixJoinOutcome>;
}

/**
 * Options for creating a cold Phoenix socket session stream.
 */
export interface ɵPhoenixSocketOptions {
  url: string;
  options?: Record<string, unknown>;
  /**
   * Mints a fresh join token for the next connection attempt.
   *
   * The gateway consumes `options.params.join_token` on the first connection
   * attempt that reaches it, so phoenix.js must never reconnect with it. With
   * this function, each reconnect waits for a fresh token. Without it, a
   * socket whose params carry a `join_token` does not reconnect: it reports an
   * error signal instead, and the caller's health check decides what to do.
   */
  refreshJoinToken?: () => Promise<string>;
}

/**
 * Options for creating a cold Phoenix channel session stream from a socket stream.
 */
export interface ɵPhoenixChannelOptions {
  socket$: Observable<ɵPhoenixSocketSession>;
  topic: string;
  /** Join params, or a function evaluated on every (re)join. */
  params?: ɵPhoenixChannelParams;
  leaveOnUnsubscribe?: boolean;
}

/**
 * Adapt Phoenix socket open/error callbacks into an observable signal stream.
 *
 * The returned observable is shared and replayable by the caller when needed,
 * but this helper itself does not own socket connection teardown.
 */
function ɵcreatePhoenixSocketSignals$(
  socket: ɵPhoenixSocketLike,
): Observable<ɵPhoenixSocketSignal> {
  return new Observable<ɵPhoenixSocketSignal>((observer) => {
    socket.onOpen(() => observer.next({ type: "open" }));
    socket.onError((error) => observer.next({ type: "error", error }));
  });
}

/**
 * Adapt a Phoenix channel join attempt into a single-outcome observable.
 */
function ɵcreatePhoenixJoinOutcome$(
  channel: ɵPhoenixChannelLike,
): Observable<ɵPhoenixJoinOutcome> {
  return new Observable<ɵPhoenixJoinOutcome>((observer) => {
    channel
      .join()
      .receive("ok", () => {
        observer.next({ type: "joined" });
        observer.complete();
      })
      .receive("error", (response?: unknown) => {
        observer.next({ type: "error", response });
        observer.complete();
      })
      .receive("timeout", () => {
        observer.next({ type: "timeout" });
        observer.complete();
      });
  });
}

/**
 * Create a cold Phoenix socket session.
 *
 * The socket is constructed and connected on subscription, and disconnected on
 * teardown. Each subscription creates an isolated socket instance.
 *
 * Heartbeats default to every 15s: Phoenix's own 30s default matches common
 * reverse-proxy WebSocket idle timeouts (e.g. Azure Application Gateway), which
 * would drop the socket during a quiet run. Callers may override it.
 */
export function ɵphoenixSocket$(
  options: ɵPhoenixSocketOptions,
): Observable<ɵPhoenixSocketSession> {
  return defer(() => {
    const socketOptions: Record<string, unknown> = {
      heartbeatIntervalMs: 15_000,
      ...options.options,
    };
    // A private copy: phoenix.js reads these params on every connection
    // attempt, so the guard below swaps in a fresh token by updating it.
    const joinTokenParams = ɵcopyJoinTokenParams(socketOptions.params);
    if (joinTokenParams) {
      socketOptions.params = joinTokenParams;
      const reconnectAfterMs = socketOptions.reconnectAfterMs;
      if (typeof reconnectAfterMs === "function") {
        // Clients that lose the gateway together must not all come back in
        // the same instant.
        socketOptions.reconnectAfterMs = (tries: number) =>
          ɵjitter((reconnectAfterMs as (tries: number) => number)(tries));
      }
    }
    const socket = new Socket(
      options.url,
      socketOptions as ConstructorParameters<typeof Socket>[1],
    ) as ɵPhoenixSocketLike;
    const guardSignals = new Subject<ɵPhoenixSocketSignal>();
    const signals$ = merge(
      ɵcreatePhoenixSocketSignals$(socket),
      guardSignals,
    ).pipe(shareReplay({ bufferSize: 1, refCount: true }));
    const retireSocket = joinTokenParams
      ? ɵguardOneUseJoinToken(
          socket,
          joinTokenParams,
          options.refreshJoinToken,
          (error, fatal) => guardSignals.next({ type: "error", error, fatal }),
        )
      : () => undefined;

    socket.connect();

    return concat(
      of({
        socket,
        signals$,
      }),
      NEVER,
    ).pipe(
      finalize(() => {
        retireSocket();
        socket.disconnect();
      }),
    );
  });
}

type ɵJoinTokenParams = Record<string, unknown> & { join_token: string };

function ɵcopyJoinTokenParams(params: unknown): ɵJoinTokenParams | undefined {
  if (
    params === null ||
    typeof params !== "object" ||
    typeof (params as { join_token?: unknown }).join_token !== "string"
  ) {
    return undefined;
  }
  return { ...(params as ɵJoinTokenParams) };
}

/** Scales a delay to a random value between half and all of it. */
export function ɵjitter(delayMs: number): number {
  return Math.round(delayMs * (0.5 + Math.random() * 0.5));
}

/** Delay before the next refresh after `failures` consecutive failed refreshes. */
export function ɵrefreshRetryDelayMs(failures: number): number {
  return ɵjitter(
    Math.min(
      ɵREFRESH_RETRY_BASE_MS * 2 ** (failures - 1),
      ɵREFRESH_RETRY_MAX_MS,
    ),
  );
}

export const ɵREFRESH_RETRY_BASE_MS = 1_000;
export const ɵREFRESH_RETRY_MAX_MS = 30_000;
/**
 * How long refreshes may keep failing before the socket stops trying. A
 * runtime restart during a deploy must not end realtime for good.
 */
export const ɵREFRESH_GIVE_UP_MS = 5 * 60_000;

/**
 * Thrown by a `refreshJoinToken` callback when there is nothing to reconnect
 * to (for example, the run ended while the socket was down). The socket does
 * not retry: it reports a fatal error at once, so the caller's health check
 * gives up without waiting.
 */
export class ɵJoinTokenRefreshStoppedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JoinTokenRefreshStoppedError";
  }
}

function ɵtoError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Makes sure phoenix.js never sends a join token twice.
 *
 * phoenix.js reconnects by calling `socket.connect()` again, and it reads
 * `params` on each attempt. The first attempt uses the token the socket was
 * built with. Each later attempt first gets a fresh token from `refresh`, then
 * connects with it.
 *
 * A failed refresh is not a failed connection: it is tried again after a
 * capped, jittered backoff and does not count toward the caller's health
 * check. Only when refreshes keep failing for {@link ɵREFRESH_GIVE_UP_MS} does
 * the guard report a fatal error that carries the last refresh error. With no
 * `refresh`, a later attempt reports a fatal error at once, and so does a
 * refresh that throws {@link ɵJoinTokenRefreshStoppedError}.
 *
 * If `connect()` throws after a refresh (for example, a bad URL), that counts
 * as a failed connection and as a failed refresh: it is reported, and the
 * guard tries again with a fresh token after the same backoff. phoenix.js only
 * schedules a reconnect when a connection closes, so without this the socket
 * would stay closed for good.
 *
 * `disconnect()` cancels a refresh in flight or a pending retry. So does
 * `pagehide`: phoenix.js calls `disconnect()` on `pagehide` only while it has
 * a connection, and it has none while a refresh is in flight. A hidden page
 * therefore never reconnects; the guard tries again on `pageshow`.
 *
 * Returns a function that retires the socket: phoenix.js can still call
 * `connect()` after `disconnect()` (for example from a heartbeat timeout), and
 * a retired socket must stay closed.
 */
function ɵguardOneUseJoinToken(
  socket: ɵPhoenixSocketLike,
  params: ɵJoinTokenParams,
  refresh: (() => Promise<string>) | undefined,
  reportError: (error: Error, fatal: boolean) => void,
): () => void {
  const connect = socket.connect.bind(socket);
  const disconnect = socket.disconnect.bind(socket);
  let tokenUsed = false;
  // Bumped by disconnect, pagehide and retire: a refresh started before is stale.
  let generation = 0;
  let refreshing = false;
  let refreshFailures = 0;
  let failingSince: number | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  // Set when pagehide cancelled a pending attempt, which pageshow resumes.
  let resumeOnPageShow = false;

  const cancelPending = (): void => {
    generation += 1;
    refreshing = false;
    clearTimeout(retryTimer);
    retryTimer = undefined;
  };

  const refreshFailed = (error: Error): void => {
    refreshFailures += 1;
    failingSince ??= Date.now();
    if (Date.now() - failingSince >= ɵREFRESH_GIVE_UP_MS) {
      reportError(
        new Error(
          `Could not get a fresh realtime join token for ${Math.round(
            (Date.now() - failingSince) / 1000,
          )}s: ${error.message}`,
          { cause: error },
        ),
        true,
      );
      return;
    }
    retryTimer = setTimeout(attempt, ɵrefreshRetryDelayMs(refreshFailures));
  };

  function attempt(): void {
    retryTimer = undefined;
    if (refreshing) return;
    const state = socket.connectionState?.();
    if (state === "connecting" || state === "open") return;
    if (!tokenUsed) {
      tokenUsed = true;
      connect();
      return;
    }
    if (!refresh) {
      reportError(
        new Error("Join token already used; not reconnecting with it"),
        true,
      );
      return;
    }
    refreshing = true;
    const started = generation;
    refresh().then(
      (token) => {
        if (started !== generation) return;
        refreshing = false;
        params.join_token = token;
        tokenUsed = true;
        try {
          connect();
        } catch (thrown) {
          const error = ɵtoError(thrown);
          reportError(error, false);
          refreshFailed(error);
          return;
        }
        refreshFailures = 0;
        failingSince = undefined;
      },
      (error: unknown) => {
        if (started !== generation) return;
        refreshing = false;
        if (error instanceof ɵJoinTokenRefreshStoppedError) {
          reportError(error, true);
          return;
        }
        refreshFailed(ɵtoError(error));
      },
    );
  }

  const onPageHide = (): void => {
    if (!refreshing && retryTimer === undefined) return;
    cancelPending();
    resumeOnPageShow = true;
  };
  const onPageShow = (): void => {
    if (!resumeOnPageShow) return;
    resumeOnPageShow = false;
    attempt();
  };
  const page =
    typeof window !== "undefined" &&
    typeof window.addEventListener === "function"
      ? window
      : undefined;
  page?.addEventListener("pagehide", onPageHide);
  page?.addEventListener("pageshow", onPageShow);

  socket.connect = attempt;
  socket.disconnect = () => {
    cancelPending();
    resumeOnPageShow = false;
    disconnect();
  };
  return () => {
    cancelPending();
    resumeOnPageShow = false;
    page?.removeEventListener("pagehide", onPageHide);
    page?.removeEventListener("pageshow", onPageShow);
    socket.connect = () => undefined;
  };
}

/**
 * Create a cold Phoenix channel session from a socket session stream.
 *
 * A channel is created and joined for each active socket session. If the
 * upstream socket session changes, the previous channel is left before the
 * next one becomes active.
 */
export function ɵphoenixChannel$(
  options: ɵPhoenixChannelOptions,
): Observable<ɵPhoenixChannelSession> {
  return options.socket$.pipe(
    switchMap(({ socket }) =>
      defer(() => {
        const channel = socket.channel(options.topic, options.params);
        const joinOutcome$ = ɵcreatePhoenixJoinOutcome$(channel).pipe(
          shareReplay({ bufferSize: 1, refCount: true }),
        );

        return concat(
          of({
            channel,
            joinOutcome$,
          }),
          NEVER,
        ).pipe(
          finalize(() => {
            if (options.leaveOnUnsubscribe !== false) {
              channel.leave();
            }
          }),
        );
      }),
    ),
  );
}

/**
 * Observe a named Phoenix channel event as an observable payload stream.
 */
export function ɵobservePhoenixEvent$<T>(
  channel: ɵPhoenixChannelLike,
  eventName: string,
): Observable<T> {
  return new Observable<T>((observer) => {
    const ref = channel.on(eventName, (payload) => observer.next(payload as T));

    return () => {
      channel.off(eventName, ref);
    };
  });
}

/**
 * Flatten channel sessions into their join-outcome stream.
 */
export function ɵobservePhoenixJoinOutcome$(
  channel$: Observable<ɵPhoenixChannelSession>,
): Observable<ɵPhoenixJoinOutcome> {
  return channel$.pipe(switchMap((session) => session.joinOutcome$));
}

/**
 * Complete when a channel joins successfully, or error if the join fails.
 */
export function ɵjoinPhoenixChannel$(
  channel$: Observable<ɵPhoenixChannelSession>,
): Observable<never> {
  return ɵobservePhoenixJoinOutcome$(channel$).pipe(
    take(1),
    mergeMap((outcome) => {
      if (outcome.type === "joined") {
        return EMPTY;
      }

      throw outcome.type === "timeout"
        ? new Error("Timed out joining channel")
        : new Error(
            `Failed to join channel: ${JSON.stringify(outcome.response)}`,
          );
    }),
  );
}

/**
 * Flatten socket sessions into their lifecycle signal stream.
 */
export function ɵobservePhoenixSocketSignals$(
  socket$: Observable<ɵPhoenixSocketSession>,
): Observable<ɵPhoenixSocketSignal> {
  return socket$.pipe(switchMap((session) => session.signals$));
}

/**
 * How long the memory and thread stores keep reconnecting before they give up
 * realtime. Long enough to ride out a gateway or runtime deploy.
 */
export const ɵSOCKET_MIN_OUTAGE_MS = 5 * 60_000;

/** Options for {@link ɵobservePhoenixSocketHealth$}. */
export interface ɵPhoenixSocketHealthOptions {
  /**
   * Keep trying until the errors have lasted at least this long, even after
   * `maxConsecutiveErrors`. A short outage (a deploy) then recovers.
   */
  minOutageMs?: number;
}

/**
 * Error after a socket emits the configured number of consecutive error
 * signals (and, with `minOutageMs`, after the errors lasted that long),
 * resetting after each successful open signal. A fatal error signal gives up
 * at once. The error names the last failure and keeps it as `cause`.
 */
export function ɵobservePhoenixSocketHealth$(
  socketSignals$: Observable<ɵPhoenixSocketSignal>,
  maxConsecutiveErrors: number,
  options: ɵPhoenixSocketHealthOptions = {},
): Observable<never> {
  const minOutageMs = options.minOutageMs ?? 0;
  interface Streak {
    errors: number;
    since: number;
    lastError: unknown;
    fatal: boolean;
  }
  return socketSignals$.pipe(
    scan<ɵPhoenixSocketSignal, Streak | null>((streak, signal) => {
      if (signal.type === "open") return null;
      return {
        errors: (streak?.errors ?? 0) + 1,
        since: streak?.since ?? Date.now(),
        lastError: signal.error ?? streak?.lastError,
        fatal: signal.fatal === true,
      };
    }, null),
    filter(
      (streak): streak is Streak =>
        streak !== null &&
        (streak.fatal ||
          (streak.errors >= maxConsecutiveErrors &&
            Date.now() - streak.since >= minOutageMs)),
    ),
    take(1),
    mergeMap((streak) =>
      throwError(() => {
        const detail =
          streak.lastError instanceof Error
            ? `: ${streak.lastError.message}`
            : "";
        return new Error(
          `WebSocket connection failed after ${streak.errors} consecutive errors${detail}`,
          { cause: streak.lastError },
        );
      }),
    ),
  );
}
