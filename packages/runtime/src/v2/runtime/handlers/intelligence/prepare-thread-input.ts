import type { AbstractAgent, Message, RunAgentInput } from "@ag-ui/client";
import type { CopilotKitIntelligence } from "../../intelligence-platform/client";
import { logger } from "@copilotkit/shared";

/** Restore streamed reasoning at its original position around the submitted, editable messages. */
function restoreHiddenReasoning(
  stored: Message[],
  submitted: Message[],
  deleted: unknown[],
): Message[] {
  const supplied = new Set(submitted.map((message) => message.id));
  const excluded = new Set(deleted);
  const following = new Map<string, Message[]>();
  const restored: Message[] = [];
  let group = restored;
  for (const message of stored) {
    if (supplied.has(message.id)) {
      group = [];
      following.set(message.id, group);
    } else if (message.role === "reasoning" && !excluded.has(message.id)) {
      group.push(message);
    }
  }
  for (const message of submitted) {
    restored.push(message);
    for (const hidden of following.get(message.id) ?? []) restored.push(hidden);
  }
  return restored;
}

/** Restore the hidden model context under the admitted run's lease. */
export async function prepareThreadInput(
  platform: CopilotKitIntelligence,
  agent: AbstractAgent,
  input: RunAgentInput,
  userId: string,
  canonicalThreadId: string,
  canonicalRunId: string,
) {
  let canonicalInput: RunAgentInput = {
    ...input,
    threadId: canonicalThreadId,
    runId: canonicalRunId,
  };

  let persistedInputMessages: Message[] | undefined;
  if (Array.isArray(input.messages)) {
    try {
      const { __copilotkitRunHistory: history, ...forwardedProps } =
        input.forwardedProps ?? {};
      let historicMessageIds: Set<string>;
      if (
        history?.version === 1 &&
        (history.fromMessageId === null ||
          typeof history.fromMessageId === "string")
      ) {
        // Page reads keep older messages out of the browser. Restore only the
        // unseen prefix: the submitted portion can contain edits or removals.
        const stored = await platform.ɵgetThreadModelMessages(
          canonicalThreadId,
          userId,
        );
        historicMessageIds = new Set(stored.map((message) => message.id));
        const supplied = new Set(input.messages.map((message) => message.id));
        // A state-only page carries the last message of its hidden prefix.
        const deleted = history.deletedReasoningIds;
        const inclusive =
          history.fromMessageId === null &&
          Object.hasOwn(history, "prefixThroughMessageId");
        const boundary = inclusive
          ? history.prefixThroughMessageId
          : history.fromMessageId;
        let prefixLength = stored.findIndex(
          (message) => message.id === boundary,
        );
        if (
          boundary === null &&
          (inclusive || Array.isArray(deleted) || !stored.length)
        )
          prefixLength = 0;
        else if (inclusive && prefixLength >= 0) prefixLength++;
        // Compare the saved server-side tail under this run's lease. The user's
        // submitted messages may intentionally edit or delete that same row.
        const changedTail =
          Object.hasOwn(history, "observedThroughMessageId") &&
          history.observedThroughMessageId !==
            (stored.findLast((message) => message.role !== "activity")?.id ??
              null);
        if (prefixLength < 0 || changedTail) {
          return Response.json(
            {
              error:
                "Thread history changed. Reload the thread before sending.",
            },
            { status: 412 },
          );
        }
        const prefix = stored
          .slice(0, prefixLength)
          .filter(
            (message) =>
              message.role !== "activity" && !supplied.has(message.id),
          );
        canonicalInput = {
          ...canonicalInput,
          messages: Array.isArray(deleted)
            ? restoreHiddenReasoning(stored, input.messages, deleted)
            : [...prefix, ...input.messages],
          forwardedProps,
        };
        agent.setMessages(canonicalInput.messages);
      } else {
        historicMessageIds = new Set(
          await platform.ɵgetThreadMessageIds({
            threadId: canonicalThreadId,
            userId,
          }),
        );
      }
      persistedInputMessages = input.messages.filter(
        (message) => !historicMessageIds.has(message.id),
      );
    } catch (error) {
      logger.error("Thread history lookup failed:", error);
      return Response.json(
        {
          error: "Thread history lookup failed",
        },
        { status: 502 },
      );
    }
  }

  return { canonicalInput, persistedInputMessages };
}
