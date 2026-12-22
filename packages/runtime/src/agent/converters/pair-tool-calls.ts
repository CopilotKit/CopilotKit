import type { ModelMessage, ToolCallPart } from "ai";

interface Step {
  messages: ModelMessage[];
  results: ModelMessage[];
}

interface IssuedCall {
  call: ToolCallPart;
  step: Step;
}

function toolCallsIn(message: ModelMessage): ToolCallPart[] {
  if (message.role !== "assistant" || typeof message.content === "string") {
    return [];
  }
  return message.content.filter((part) => part.type === "tool-call");
}

function dropUnansweredCalls(
  message: ModelMessage,
  answered: ReadonlySet<ToolCallPart>,
): ModelMessage[] {
  if (message.role !== "assistant" || typeof message.content === "string") {
    return [message];
  }
  const content = message.content.filter(
    (part) => part.type !== "tool-call" || answered.has(part),
  );
  if (content.length === message.content.length) return [message];
  return content.length > 0 ? [{ ...message, content }] : [];
}

export function pairToolCalls(messages: ModelMessage[]): ModelMessage[] {
  const steps: Step[] = [];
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
        const single = { ...message, content: [part] };
        if (issued) {
          answered.add(issued.call);
          issued.step.results.push(single);
        } else {
          steps.push({ messages: [single], results: [] });
        }
      }
      continue;
    }

    let step = steps.at(-1);
    if (
      message.role !== "assistant" ||
      step?.messages[0].role !== "assistant" ||
      step.results.length > 0
    ) {
      step = { messages: [], results: [] };
      steps.push(step);
    }
    step.messages.push(message);
    const calls = toolCallsIn(message);
    for (const { toolCallId } of calls) openCalls.set(toolCallId, []);
    for (const call of calls) {
      openCalls.get(call.toolCallId)?.push({ call, step });
    }
  }

  // arrange
  return steps.flatMap(({ messages: issued, results }) => {
    const kept = issued.flatMap((message) =>
      dropUnansweredCalls(message, answered),
    );
    const end =
      kept.map((message) => toolCallsIn(message).length > 0).lastIndexOf(true) +
      1;
    return [...kept.slice(0, end), ...results, ...kept.slice(end)];
  });
}
