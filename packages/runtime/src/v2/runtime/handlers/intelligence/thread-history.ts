import type { Message, RunAgentInput } from "@ag-ui/client";
import type { CopilotKitIntelligence } from "../../intelligence-platform";
import type { ThreadMessage } from "../../intelligence-platform/client";
import { toAgentMessage } from "../../core/thread-run";

/**
 * The `forwardedProps` key an app sets to `true` so the runtime fills in a
 * run's history from the thread Intelligence stores. The app can then send
 * only the newest part of the conversation instead of all of it.
 *
 * It is a per-run signal, not a runtime option, because one runtime serves
 * many versions of an app: only a client that knows it may send less turns
 * it on. A run that turns it on must also name its fork point with
 * `FILL_THREAD_HISTORY_THROUGH_FORWARDED_PROP`.
 */
export const FILL_THREAD_HISTORY_FORWARDED_PROP =
  "__copilotkitFillThreadHistory";

/**
 * The `forwardedProps` key that names the fork point of a filled run: the id
 * of the last stored message the agent keeps, or `null` to keep none. It is
 * required when the fill is on.
 *
 * The runtime keeps the stored thread up to and including this message, then
 * puts the client's messages after it. The client sends everything after the
 * fork point it wants the agent to see:
 *
 * - A normal send names the last stored message and sends the new message.
 * - An edit of message M names the message before M and sends the edited
 *   message. The stored messages from M on are not given to the agent.
 * - A retry of the answer to user message U names U and sends nothing, or
 *   names the message before U and sends U again.
 * - An edit of the first message, or the first send on a new thread, names
 *   `null`.
 */
export const FILL_THREAD_HISTORY_THROUGH_FORWARDED_PROP =
  "__copilotkitFillThreadHistoryThrough";

/** What a run asks of the fill, read from its `forwardedProps`. */
export type ThreadHistoryFillRequest =
  | { kind: "off" }
  | { kind: "on"; through: string | null }
  | { kind: "invalid" };

/**
 * Reads the fill fields of a run. The fill is on only when the flag is
 * exactly `true`; then the fork point must be a non-empty id or `null`.
 * With the flag off the fork point is ignored, so the run is today's run.
 */
export function readThreadHistoryFill(
  input: RunAgentInput,
): ThreadHistoryFillRequest {
  const forwardedProps: unknown = input.forwardedProps;
  if (typeof forwardedProps !== "object" || forwardedProps === null) {
    return { kind: "off" };
  }
  const props = forwardedProps as Record<string, unknown>;
  if (props[FILL_THREAD_HISTORY_FORWARDED_PROP] !== true) {
    return { kind: "off" };
  }
  const through = props[FILL_THREAD_HISTORY_THROUGH_FORWARDED_PROP];
  if (through === null) return { kind: "on", through: null };
  if (typeof through === "string" && through.length > 0) {
    return { kind: "on", through };
  }
  return { kind: "invalid" };
}

/**
 * The stored messages up to and including `through`, or all of none when it
 * is `null`. Returns `undefined` when the thread has no message `through`:
 * the client's view of the thread does not match the stored one, and the
 * runtime does not guess what to keep.
 */
export function keepStoredThrough(
  stored: ThreadMessage[],
  through: string | null,
): ThreadMessage[] | undefined {
  if (through === null) return [];
  const index = stored.findIndex((message) => message.id === through);
  return index === -1 ? undefined : stored.slice(0, index + 1);
}

/**
 * Builds the conversation the agent sees from the kept part of the stored
 * thread (see `keepStoredThrough`) and the messages the client sent.
 *
 * The kept stored messages go first, in stored order, then the client's
 * messages exactly as sent. When the client also sent some of the kept
 * messages, the first of them marks where the client's part starts: only
 * the kept messages before it go first.
 *
 * From that point on the client's messages win, for both content and order,
 * because the client edits that part on purpose: CopilotKit core removes a
 * "Forwarded to client" placeholder result a remote agent stored and puts
 * the real result, under a new id, right after its tool call. Putting stored
 * copies back would give the agent two results for one tool call. It is also
 * what the agent sees today when the client sends the whole conversation,
 * so a client that does so gets exactly today's input.
 *
 * Only the stored messages the client lacks are converted, so a long thread
 * is not copied twice.
 */
export async function fillFromStoredThread(
  kept: ThreadMessage[],
  input: Message[],
  intelligence: CopilotKitIntelligence,
): Promise<Message[]> {
  const inputIds = new Set(input.map((message) => message.id));
  const start = kept.findIndex((message) => inputIds.has(message.id));
  const missing = start === -1 ? kept : kept.slice(0, start);
  if (missing.length === 0) return input;
  const history = await Promise.all(
    missing.map((message) => toAgentMessage(message, intelligence)),
  );
  return [...history, ...input];
}
