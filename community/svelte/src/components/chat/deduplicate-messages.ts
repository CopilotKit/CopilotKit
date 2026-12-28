import type { AssistantMessage, Message } from "@ag-ui/core";

type ToolCalls = NonNullable<AssistantMessage["toolCalls"]>;
type ToolCall = ToolCalls[number];

/**
 * Collapse duplicate tool calls sharing an `id`, keeping first-seen order.
 *
 * Older AG-UI clients appended to the parent message's `toolCalls` without
 * checking whether that id was already present. So whenever a start event was
 * applied twice — which the human-in-the-loop flow triggers when the run syncs
 * after `respond()` — the message ended up carrying the same call twice. The
 * second copy has EMPTY `arguments`, because a start event carries none; the
 * args arrive later as TOOL_CALL_ARGS deltas addressed to the first copy.
 *
 * Left alone that renders the same tool call twice — once populated and once
 * blank — and Svelte throws `each_key_duplicate` because the call id is the
 * render key.
 *
 * The empty copy is the redundant one, so prefer whichever entry actually
 * carries arguments rather than blindly taking the first.
 */
function dedupeToolCalls(toolCalls: ToolCalls): ToolCalls {
  const byId = new Map<string, ToolCall>();
  for (const toolCall of toolCalls) {
    const existing = byId.get(toolCall.id);
    if (!existing) {
      byId.set(toolCall.id, toolCall);
      continue;
    }
    if (!existing.function?.arguments && toolCall.function?.arguments) {
      byId.set(toolCall.id, toolCall);
    }
  }
  return byId.size === toolCalls.length ? toolCalls : [...byId.values()];
}

/**
 * Unite the tool calls of two occurrences of the same assistant message,
 * keeping first-seen order. Each occurrence can hold only some of the calls,
 * so neither list may replace the other.
 *
 * For an id present in both, the later occurrence wins when it carries
 * arguments: it is the newer streaming update. A blank later copy never
 * replaces a populated one.
 */
function mergeToolCalls(earlier: ToolCalls, later: ToolCalls): ToolCalls {
  const byId = new Map(earlier.map((toolCall) => [toolCall.id, toolCall]));
  for (const toolCall of later) {
    const existing = byId.get(toolCall.id);
    if (
      !existing ||
      toolCall.function?.arguments ||
      !existing.function?.arguments
    ) {
      byId.set(toolCall.id, toolCall);
    }
  }
  return [...byId.values()];
}

/**
 * Deduplicates messages by ID. For assistant messages, merges occurrences:
 * recovers non-empty content from any earlier occurrence if the latest wiped it
 * (empty string means the streaming update cleared the field, not blank text).
 * Tool calls from every occurrence are kept: a copy can hold only some of the
 * calls, so when two occurrences both carry tool calls they are united by id.
 * If the latest has undefined toolCalls they are recovered from earlier
 * occurrences; an explicit empty array [] is treated as intentional and kept.
 * For all other roles, keeps the last entry.
 *
 * @internal Exported for unit testing only — not part of the public API.
 */
export function deduplicateMessages(messages: Message[]): Message[] {
  const acc = new Map<string, Message>();
  for (const message of messages) {
    const existing = acc.get(message.id);
    if (
      existing &&
      message.role === "assistant" &&
      existing.role === "assistant"
    ) {
      // Empty string means the streaming update cleared the field — fall back to
      // any non-empty content seen earlier. Use { ...existing, ...message } so
      // fields present only in an earlier occurrence are not silently dropped.
      const content = message.content || existing.content;
      // Each occurrence may hold only some of the calls, so when both
      // carry tool calls, unite them. Each list is collapsed on its own first,
      // so duplicates within one occurrence keep the first populated copy.
      // undefined toolCalls means this chunk had no tool call activity — recover
      // from earlier occurrences. An explicit [] means all tool calls completed.
      const toolCalls =
        message.toolCalls?.length && existing.toolCalls?.length
          ? mergeToolCalls(
              dedupeToolCalls(existing.toolCalls),
              dedupeToolCalls(message.toolCalls),
            )
          : (message.toolCalls ?? existing.toolCalls);
      acc.set(message.id, {
        ...existing,
        ...message,
        content,
        toolCalls: toolCalls ? dedupeToolCalls(toolCalls) : toolCalls,
      } as AssistantMessage);
    } else if (message.role === "assistant" && message.toolCalls) {
      // Duplicate call ids also arrive on a message that was never itself
      // duplicated, so this cannot live in the merge branch above.
      acc.set(message.id, {
        ...message,
        toolCalls: dedupeToolCalls(message.toolCalls),
      } as AssistantMessage);
    } else {
      acc.set(message.id, message);
    }
  }
  return [...acc.values()];
}
