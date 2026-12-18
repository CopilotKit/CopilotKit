import type { AssistantMessage, Message } from "@ag-ui/core";

type ToolCalls = NonNullable<AssistantMessage["toolCalls"]>;

/** Keep the first position for each call, preferring a populated copy. */
export function dedupeToolCalls(calls: ToolCalls): ToolCalls {
  const byId = new Map<string, ToolCalls[number]>();
  for (const call of calls) {
    const existing = byId.get(call.id);
    if (
      !existing ||
      (!existing.function.arguments && call.function.arguments)
    ) {
      byId.set(call.id, call);
    }
  }
  return byId.size === calls.length ? calls : [...byId.values()];
}

function mergeToolCalls(earlier: ToolCalls, later: ToolCalls): ToolCalls {
  const byId = new Map(dedupeToolCalls(earlier).map((call) => [call.id, call]));
  for (const call of dedupeToolCalls(later)) {
    const previous = byId.get(call.id);
    if (!previous || call.function.arguments || !previous.function.arguments) {
      byId.set(call.id, call);
    }
  }
  return [...byId.values()];
}

/** Keep the first row position, with the same streaming merge as React/Svelte. */
export function deduplicateMessages(messages: Message[]): Message[] {
  const byId = new Map<string, Message>();
  let changed = false;
  for (const message of messages) {
    const previous = byId.get(message.id);
    if (previous) changed = true;
    if (message.role !== "assistant") {
      byId.set(message.id, message);
      continue;
    }
    if (previous?.role === "assistant") {
      // Omitted calls carry no update; an explicit empty list clears them.
      const calls = message.toolCalls ?? previous.toolCalls;
      byId.set(message.id, {
        ...previous,
        ...message,
        content: message.content || previous.content,
        toolCalls:
          previous.toolCalls?.length && message.toolCalls?.length
            ? mergeToolCalls(previous.toolCalls, message.toolCalls)
            : calls && dedupeToolCalls(calls),
      });
      continue;
    }
    const calls = message.toolCalls && dedupeToolCalls(message.toolCalls);
    if (calls !== message.toolCalls) {
      changed = true;
      byId.set(message.id, { ...message, toolCalls: calls });
    } else {
      byId.set(message.id, message);
    }
  }
  return changed ? [...byId.values()] : messages;
}
