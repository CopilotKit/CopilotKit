import type { BaseEvent } from "@ag-ui/client";
import { EMPTY, Observable, Subject } from "rxjs";
import type { RunHistoryPage } from "../intelligence-run-history";
import { readRunHistoryPage } from "../intelligence-run-history";

/** Transport-level subscriptions shared by Phoenix and the HTTP replay reader. */
export interface ThreadReplaySession {
  observe<T>(name: string): Observable<T>;
  start$: Observable<never>;
  health$: Observable<never>;
  socketErrors$: Observable<unknown>;
}

export interface HttpThreadReplayRequest {
  streamMode: "run" | "connect";
  runId?: string;
  lastSeenEventId?: string;
  runHistory?: Record<string, unknown>;
  cursor?: string;
}

interface HttpReplayPage {
  events: BaseEvent[];
  nextCursor: string | null;
  latestEventId: string | null;
  activeRunId: string | null;
  lockFree: boolean;
  runHistory?: RunHistoryPage;
}

export class ThreadReplayHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function nullableId(id: unknown): boolean {
  return id === null || (typeof id === "string" && id !== "");
}

/** Validate the response before it can release a replay or advance a checkpoint. */
function parsePage(value: unknown): HttpReplayPage {
  if (typeof value !== "object" || value === null)
    throw new Error("Invalid HTTP thread replay page");
  const p = value as Partial<HttpReplayPage>;
  if (
    !Array.isArray(p.events) ||
    !p.events.every((event) => typeof event?.type === "string") ||
    !nullableId(p.nextCursor) ||
    !nullableId(p.latestEventId) ||
    !nullableId(p.activeRunId) ||
    typeof p.lockFree !== "boolean" ||
    (p.runHistory !== undefined && !readRunHistoryPage(p))
  )
    throw new Error("Invalid HTTP thread replay page");
  return p as HttpReplayPage;
}

/** Quiet active threads poll slowly; delivered events reset the delay for the next suffix. */
function waitForPoll(delay: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, delay);
    signal.addEventListener("abort", done, { once: true });
    if (signal.aborted) done();
  });
}

type ReadPage = (
  request: HttpThreadReplayRequest,
  signal: AbortSignal,
) => Promise<unknown>;

/** Retry only idempotent reads following a run; a manual earlier-page read surfaces its first error. */
async function readPage(
  read: ReadPage,
  query: HttpThreadReplayRequest,
  signal: AbortSignal,
  follow: boolean,
): Promise<unknown> {
  let response: unknown;
  for (let attempt = 0; ; attempt++) {
    try {
      response = await read(query, signal);
      break;
    } catch (error) {
      if (
        signal.aborted ||
        !follow ||
        attempt >= 3 ||
        (error instanceof ThreadReplayHttpError &&
          error.status !== 429 &&
          error.status < 500)
      )
        throw error;
      await waitForPoll(250 * 2 ** attempt, signal);
      if (signal.aborted) throw error;
    }
  }
  return response;
}

/** Continue the committed view or named run, independently of the cursor for its physical HTTP pages. */
function nextRead(
  request: HttpThreadReplayRequest,
  page: HttpReplayPage,
): HttpThreadReplayRequest {
  const checkpoint = page.runHistory;
  if (request.streamMode === "connect" && checkpoint) {
    const runHistory: Record<string, unknown> = { version: 1 };
    if (checkpoint.revision) runHistory.revision = checkpoint.revision;
    if (checkpoint.watermark) runHistory.watermark = checkpoint.watermark;
    else if (checkpoint.newerCursor) runHistory.after = checkpoint.newerCursor;
    return { streamMode: "connect", runHistory };
  }
  const lastSeenEventId = page.latestEventId ?? request.lastSeenEventId;
  return {
    streamMode: request.streamMode,
    ...(request.runId && { runId: request.runId }),
    ...(lastSeenEventId && { lastSeenEventId }),
  };
}

/** Read committed pages through the customer runtime. Each subscription owns its abort signal. */
export function httpThreadReplaySession(
  initial: () => HttpThreadReplayRequest,
  read: ReadPage,
  active: (runId: string | null) => void,
  requestStarted: (query: HttpThreadReplayRequest) => void,
  unconfirmed: (reason: "incomplete" | "invalid") => void,
): ThreadReplaySession {
  const topics = new Map<string, Subject<unknown>>();
  const emit = (name: string, payload: unknown) =>
    topics.get(name)?.next(payload);
  const start$ = new Observable<never>((subscriber) => {
    const controller = new AbortController();
    const signal = controller.signal;
    const run = async () => {
      let request = initial();
      let following = false;
      let delay = 100;
      let checkedIdle = false;
      while (!signal.aborted) {
        requestStarted(request);
        let page: HttpReplayPage;
        let cursor: string | null = null;
        let frameCount = 0;
        let terminal = false;
        // The initial connect already has a ReplayHold. Later edits must also
        // arrive together when a frozen logical page spans multiple responses.
        const held =
          following && request.streamMode === "connect"
            ? ([] as BaseEvent[])
            : undefined;
        const seen = new Set<string>();
        do {
          const query = cursor ? { ...request, cursor } : request;
          let response: unknown;
          try {
            response = await readPage(
              read,
              query,
              signal,
              following || request.streamMode === "run",
            );
          } catch (error) {
            if (signal.aborted) return;
            if (
              error instanceof ThreadReplayHttpError &&
              error.status === 412 &&
              (request.lastSeenEventId || request.runHistory?.watermark)
            ) {
              emit("replay_failed", {
                reason: "archive_watermark_unknown",
                retryable: false,
              });
              return;
            }
            throw error;
          }
          if (signal.aborted) return;
          try {
            page = parsePage(response);
            if (page.nextCursor && seen.has(page.nextCursor))
              throw new Error("HTTP thread replay cursor did not advance");
          } catch (error) {
            // No model input may use a partial view after its checkpoint was rejected.
            if (request.streamMode === "connect" && request.runHistory)
              unconfirmed("invalid");
            throw error;
          }
          cursor = page.nextCursor;
          if (cursor) {
            seen.add(cursor);
            if (held) unconfirmed("incomplete");
          }
          for (const event of page.events) {
            terminal ||=
              event.type === "RUN_FINISHED" || event.type === "RUN_ERROR";
            frameCount++;
            if (held) held.push(event);
            else emit("ag_ui_event", event);
            if (signal.aborted) return;
          }
        } while (cursor);
        for (const event of held ?? []) {
          emit("ag_ui_event", event);
          if (signal.aborted) return;
        }
        active(page.activeRunId);
        if (request.streamMode === "connect") {
          emit("replay_complete", page);
          if (signal.aborted) return;
          // When a lock clears after the read, the terminal may be newly durable.
          // Only a client that was already following needs this last suffix read.
          if (
            request.runHistory?.before ||
            page.runHistory?.hasNewer ||
            (page.lockFree && (!following || checkedIdle || terminal))
          ) {
            emit("stream_idle", { latestEventId: page.latestEventId });
            return;
          }
        } else if (
          (page.lockFree ||
            (page.activeRunId && page.activeRunId !== request.runId)) &&
          checkedIdle
        ) {
          throw new Error(
            "HTTP thread replay ended without a terminal run event",
          );
        }
        checkedIdle =
          page.lockFree ||
          Boolean(
            request.runId &&
            page.activeRunId &&
            request.runId !== page.activeRunId,
          );
        request = nextRead(request, page);
        following = true;
        if (!checkedIdle) await waitForPoll(delay, signal);
        delay = frameCount ? 100 : Math.min(delay * 2, 1000);
      }
    };
    run().then(
      () => subscriber.complete(),
      (error) => subscriber.error(error),
    );
    return () => controller.abort();
  });
  return {
    observe<T>(name: string) {
      let topic = topics.get(name);
      if (!topic) {
        topic = new Subject<unknown>();
        topics.set(name, topic);
      }
      return topic.asObservable() as Observable<T>;
    },
    start$,
    health$: EMPTY,
    socketErrors$: EMPTY,
  };
}
