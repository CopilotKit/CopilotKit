import type { ModelMessage, ToolCallPart } from "ai";

const UNKNOWN_OUTCOME =
  "No result was recorded for this call, so it may or may not have run. Check before you repeat it.";
const UNANSWERED_INTERRUPT =
  "No answer from the person was recorded for this request. Do not assume one. Ask again if you still need it.";

interface Step {
  messages: ModelMessage[];
  results: ModelMessage[];
  answered: Set<string>;
}

interface IssuedCall {
  call: ToolCallPart;
  step: Step;
  turn: number;
}

function toolCallsIn(message: ModelMessage): ToolCallPart[] {
  if (message.role !== "assistant" || typeof message.content === "string") {
    return [];
  }
  return message.content.filter((part) => part.type === "tool-call");
}

function callKey({ toolCallId, toolName, input }: ToolCallPart): string {
  return JSON.stringify([toolCallId, toolName, input]);
}

function reusesIdForAnotherCall(step: Step, calls: ToolCallPart[]): boolean {
  const issued = step.messages.flatMap(toolCallsIn);
  return calls.some((call) =>
    issued.some(
      (other) =>
        other.toolCallId === call.toolCallId &&
        callKey(other) !== callKey(call),
    ),
  );
}

function missingResults(
  { messages, answered }: Step,
  interruptToolNames: ReadonlySet<string>,
): ModelMessage[] {
  const missing = new Map(
    messages
      .flatMap(toolCallsIn)
      .map((call): [string, ToolCallPart] => [callKey(call), call])
      .filter(([key]) => !answered.has(key)),
  );
  return Array.from(missing.values(), ({ toolCallId, toolName }) => ({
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
  resumeAnswers: ReadonlySet<ModelMessage>,
): ModelMessage[] {
  const steps: Step[] = [];
  const openCalls = new Map<string, IssuedCall[]>();
  let turn = 0;

  // group
  for (const message of messages) {
    if (message.role !== "assistant") turn += 1;
    if (message.role === "tool") {
      for (const part of message.content) {
        if (part.type === "tool-result") {
          const open = openCalls.get(part.toolCallId) ?? [];
          const owner = open.findIndex(
            ({ call }) =>
              interruptToolNames.has(call.toolName) ===
              resumeAnswers.has(message),
          );
          const [issued] = open.splice(Math.max(owner, 0), 1);
          if (issued) {
            const { toolName } = issued.call;
            issued.step.answered.add(callKey(issued.call));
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
          answered: new Set(),
        });
      }
      continue;
    }

    const calls = toolCallsIn(message);
    let step = steps.at(-1);
    if (
      message.role !== "assistant" ||
      step?.messages[0].role !== "assistant" ||
      step.results.length > 0 ||
      reusesIdForAnotherCall(step, calls)
    ) {
      step = { messages: [], results: [], answered: new Set() };
      steps.push(step);
    }
    step.messages.push(message);
    for (const id of new Set(calls.map((call) => call.toolCallId))) {
      const parallel = (openCalls.get(id) ?? []).filter(
        (issued) => issued.turn === turn,
      );
      openCalls.set(id, parallel);
    }
    for (const call of calls) {
      openCalls.get(call.toolCallId)?.push({ call, step, turn });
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
