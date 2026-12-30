import type { ModelMessage, ToolCallPart } from "ai";

const UNKNOWN_OUTCOME =
  "No result was recorded for this call, so it may or may not have run. Check before you repeat it.";
const UNANSWERED_INTERRUPT =
  "No answer from the person was recorded for this request. Do not assume one.";

interface Step {
  messages: ModelMessage[];
  results: ModelMessage[];
  answeredIds: Set<string>;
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

function missingResults(
  { messages, answeredIds }: Step,
  interruptToolNames: ReadonlySet<string>,
): ModelMessage[] {
  const missing = new Map(
    messages
      .flatMap(toolCallsIn)
      .filter(({ toolCallId }) => !answeredIds.has(toolCallId))
      .map(({ toolCallId, toolName }) => [toolCallId, toolName]),
  );
  return Array.from(missing, ([toolCallId, toolName]) => ({
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId,
        toolName,
        output: {
          type: "text",
          value: interruptToolNames.has(toolName)
            ? UNANSWERED_INTERRUPT
            : UNKNOWN_OUTCOME,
        },
      },
    ],
  }));
}

export function pairToolCalls(
  messages: ModelMessage[],
  interruptToolNames: ReadonlySet<string>,
): ModelMessage[] {
  const steps: Step[] = [];
  const openCalls = new Map<string, IssuedCall[]>();

  // group
  for (const message of messages) {
    if (message.role === "tool") {
      for (const part of message.content) {
        if (part.type === "tool-result") {
          const issued = openCalls.get(part.toolCallId)?.pop();
          if (issued) {
            const { toolName } = issued.call;
            issued.step.answeredIds.add(part.toolCallId);
            issued.step.results.push({
              ...message,
              content: [{ ...part, toolName }],
            });
            continue;
          }
        }
        steps.push({
          messages: [{ ...message, content: [part] }],
          results: [],
          answeredIds: new Set(),
        });
      }
      continue;
    }

    let step = steps.at(-1);
    if (
      message.role !== "assistant" ||
      step?.messages[0].role !== "assistant" ||
      step.results.length > 0
    ) {
      step = { messages: [], results: [], answeredIds: new Set() };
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
  return steps.flatMap((step) => {
    const issued = step.messages;
    const end =
      issued
        .map((message) => toolCallsIn(message).length > 0)
        .lastIndexOf(true) + 1;
    return [
      ...issued.slice(0, end),
      ...step.results,
      ...missingResults(step, interruptToolNames),
      ...issued.slice(end),
    ];
  });
}
