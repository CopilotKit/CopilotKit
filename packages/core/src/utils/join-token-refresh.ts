// Internal to @copilotkit/core: the timing and error types behind one-use
// join-token reconnects. Not re-exported from the package entry.

/** Scales a delay to a random value between half and all of it. */
export function ɵjitter(delayMs: number): number {
  return Math.round(delayMs * (0.5 + Math.random() * 0.5));
}

export const ɵREFRESH_RETRY_BASE_MS = 1_000;
export const ɵREFRESH_RETRY_MAX_MS = 30_000;
/**
 * How long refreshes may keep failing before the socket stops trying. A
 * runtime restart during a deploy must not end realtime for good.
 */
export const ɵREFRESH_GIVE_UP_MS = 5 * 60_000;

/** Delay before the next refresh after `failures` consecutive failed refreshes. */
export function ɵrefreshRetryDelayMs(failures: number): number {
  return ɵjitter(
    Math.min(
      ɵREFRESH_RETRY_BASE_MS * 2 ** (failures - 1),
      ɵREFRESH_RETRY_MAX_MS,
    ),
  );
}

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

/**
 * How long the memory and thread stores keep reconnecting before they give up
 * realtime. Long enough to ride out a gateway or runtime deploy.
 */
export const ɵSOCKET_MIN_OUTAGE_MS = 5 * 60_000;

/** Options for `ɵobservePhoenixSocketHealth$`. */
export interface ɵPhoenixSocketHealthOptions {
  /**
   * Keep trying until the errors have lasted at least this long, even after
   * `maxConsecutiveErrors`. A short outage (a deploy) then recovers.
   */
  minOutageMs?: number;
}
