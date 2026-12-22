import type { ModelMessage, ToolCallPart } from "ai";

interface IssuedCall {
  call: ToolCallPart;
  step: ModelMessage[];
}

function toolCallsIn(message: ModelMessage): ToolCallPart[] {
  if (message.role !== "assistant" || typeof message.content === "string") {
    return [];
  }
  return message.content.filter((part) => part.type === "tool-call");
}

export function pairToolCalls(messages: ModelMessage[]): ModelMessage[] {
  const steps: ModelMessage[][] = [];
  const openCalls = new Map<string, IssuedCall[]>();
  const answered = new Set<ToolCallPart>();

  // group
  for (const message of messages) {
    if (message.role === "tool") {
      for (const part of message.content) {
        const issued =
          part.type === "tool-result"
            ? openCalls.get(part.toolCallId)?.pop()
            : undefined;
        if (issued) answered.add(issued.call);
        const step = issued?.step ?? steps.at(-1);
        const single = { ...message, content: [part] };
        if (step) step.push(single);
        else steps.push([single]);
      }
      continue;
    }

    const calls = toolCallsIn(message);
    let step = steps.at(-1);
    if (!step || calls.length === 0 || step.at(-1)?.role !== "assistant") {
      step = [];
      steps.push(step);
    }
    step.push(message);
    for (const { toolCallId } of calls) openCalls.set(toolCallId, []);
    for (const call of calls) {
      openCalls.get(call.toolCallId)?.push({ call, step });
    }
  }

  // drop
  return steps.flat().flatMap((message) => {
    if (message.role !== "assistant" || typeof message.content === "string") {
      return [message];
    }
    const content = message.content.filter(
      (part) => part.type !== "tool-call" || answered.has(part),
    );
    if (content.length === message.content.length) return [message];
    return content.length > 0 ? [{ ...message, content }] : [];
  });
}
