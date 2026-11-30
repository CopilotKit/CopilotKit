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
 * it on.
 */
export const FILL_THREAD_HISTORY_FORWARDED_PROP =
  "__copilotkitFillThreadHistory";

/** True when the run asks the runtime to fill in its history. */
export function wantsThreadHistoryFill(input: RunAgentInput): boolean {
  const forwardedProps: unknown = input.forwardedProps;
  return (
    typeof forwardedProps === "object" &&
    forwardedProps !== null &&
    (forwardedProps as Record<string, unknown>)[
      FILL_THREAD_HISTORY_FORWARDED_PROP
    ] === true
  );
}

/**
 * Builds the conversation the agent sees from the stored thread and the
 * messages the client sent.
 *
 * The client sends the newest part of the conversation: from some stored
 * message to the end, then its new messages. The first stored message the
 * client sent marks where its part starts. Every stored message before it
 * goes first, in stored order, then the client's messages exactly as sent.
 * When the client sent no stored message, the whole stored thread goes first.
 *
 * From that point on the client's messages win, for both content and order,
 * because the client edits that part on purpose: CopilotKit core removes a
 * "Forwarded to client" placeholder result a remote agent stored and puts
 * the real result, under a new id, right after its tool call. Putting stored
 * copies back would give the agent two results for one tool call. It is also
 * what the agent sees today when the client sends the whole conversation,
 * so a client that does so gets exactly today's input.
 *
 * A client that cut the conversation short (an edited message, a retry)
 * must keep at least one stored message before the cut: with no stored
 * message in its part, the whole stored thread goes first.
 *
 * Only the stored messages the client lacks are converted, so a long thread
 * is not copied twice.
 */
export async function fillFromStoredThread(
  stored: ThreadMessage[],
  input: Message[],
  intelligence: CopilotKitIntelligence,
): Promise<Message[]> {
  const inputIds = new Set(input.map((message) => message.id));
  const start = stored.findIndex((message) => inputIds.has(message.id));
  const missing = start === -1 ? stored : stored.slice(0, start);
  if (missing.length === 0) return input;
  const history = await Promise.all(
    missing.map((message) => toAgentMessage(message, intelligence)),
  );
  return [...history, ...input];
}
