import { randomUUID } from "node:crypto";
import { isHttpBatchTooLarge } from "../intelligence-platform/http-threads";

const MAX_BATCH_BYTES = 8 * 1024 * 1024;
const MAX_REQUEST_BYTES = 9 * 1024 * 1024;
export const HTTP_EVENT_BATCH_COUNT = 32;

export interface HttpEventFrame {
  eventId: string;
  raw: Record<string, unknown> & {
    metadata: { cpki_event_seq: number; cpki_event_id: string };
  };
}
export interface SizedHttpEvent {
  frame: HttpEventFrame;
  bytes: number;
}

/** Bound the encoded envelope as well as the count. Only singletons can use the full request limit. */
export function takeHttpBatch(queue: SizedHttpEvent[]): SizedHttpEvent[] {
  let bytes = 12,
    count = 0;
  for (const event of queue) {
    if (
      count === HTTP_EVENT_BATCH_COUNT ||
      (count > 0 && bytes + event.bytes + 1 > MAX_BATCH_BYTES)
    )
      break;
    bytes += event.bytes + 1;
    count++;
  }
  return queue.splice(0, count);
}

/**
 * PostgreSQL measures JSONB's expanded text, whose byte count can exceed compact JSON.
 * Only split a definitive size rejection. Retrying an ambiguous write keeps its original receipt.
 */
export async function commitHttpBatch(
  batch: SizedHttpEvent[],
  send: (frames: HttpEventFrame[]) => Promise<void>,
): Promise<boolean> {
  if (batch.length !== 1 || batch[0].bytes + 12 <= MAX_REQUEST_BYTES) {
    try {
      await send(batch.map((e) => e.frame));
      return true;
    } catch (error) {
      if (!isHttpBatchTooLarge(error)) throw error;
    }
  }
  if (batch.length > 1) {
    const half = Math.floor(batch.length / 2);
    return (
      (await commitHttpBatch(batch.slice(0, half), send)) &&
      (await commitHttpBatch(batch.slice(half), send))
    );
  }
  const { threadId, runId, metadata } = batch[0].frame.raw;
  const eventId = randomUUID();
  await send([
    {
      eventId,
      raw: {
        type: "RUN_ERROR",
        threadId,
        runId,
        thread_id: threadId,
        run_id: runId,
        code: "RUN_EVENT_TOO_LARGE",
        message: "A run event exceeded the Intelligence event size limit.",
        metadata: {
          cpki_event_id: eventId,
          cpki_event_seq: metadata.cpki_event_seq,
        },
      },
    },
  ]);
  return false;
}
