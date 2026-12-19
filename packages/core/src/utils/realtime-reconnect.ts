import type { Observable } from "rxjs";
import { filter, take } from "rxjs/operators";
import type { ɵPhoenixSocketSignal } from "./phoenix-observable";

/** First reconnect delay cap, before jitter. */
const RECONNECT_BASE_MS = 1_000;
/** Largest reconnect delay cap, before jitter. */
const RECONNECT_MAX_MS = 30_000;

/**
 * How long a realtime connection must stay up before the reconnect backoff
 * starts over. Resetting on the channel join alone would let a gateway that
 * accepts the join and then drops the socket draw a new join-token request
 * about every second from every client.
 */
export const ɵREALTIME_STABLE_CONNECTION_MS = 30_000;

/**
 * Delay before reconnect attempt `attempt` (1-based) of a realtime socket
 * whose join token is single-use: capped exponential backoff with jitter.
 *
 * The cap doubles from 1 s up to 30 s. The delay is half the cap plus a random
 * share of the other half, so many clients that lost the same gateway do not
 * all come back at the same moment.
 */
export function ɵrealtimeReconnectDelayMs(
  attempt: number,
  random: () => number = Math.random,
): number {
  const cap = Math.min(
    RECONNECT_BASE_MS * 2 ** (Math.max(attempt, 1) - 1),
    RECONNECT_MAX_MS,
  );
  return Math.round(cap / 2 + (random() * cap) / 2);
}

/**
 * The join-token endpoint refused the caller (401 or 403). A new attempt
 * gets the same answer, so the realtime stream stops instead of retrying.
 */
export class ɵRealtimeAuthError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "RealtimeAuthError";
    this.status = status;
    Object.setPrototypeOf(this, ɵRealtimeAuthError.prototype);
  }
}

/** True for the token endpoint statuses that end realtime retries. */
export function ɵisRealtimeAuthFailureStatus(status: number): boolean {
  return status === 401 || status === 403;
}

/**
 * Emits once, when the socket's connection ends: its first `error` or `close`.
 *
 * The Intelligence gateway deletes a join token on first use. phoenix.js would
 * reconnect on its own with the same (spent) token and be refused with 403
 * every time. Callers end the socket session on this signal and open a new
 * socket with a new token instead.
 */
export function ɵobservePhoenixSocketDrop$(
  signals$: Observable<ɵPhoenixSocketSignal>,
): Observable<ɵPhoenixSocketSignal> {
  return signals$.pipe(
    filter((signal) => signal.type !== "open"),
    take(1),
  );
}
