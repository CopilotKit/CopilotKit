import type { ModelMessage, ToolCallPart, ToolResultPart } from "ai";

const UNKNOWN_OUTCOME =
  "No result was recorded for this call, so it may or may not have run. Check before you repeat it.";
const UNANSWERED_INTERRUPT =
  "No answer from the person was recorded for this request. Do not assume one. Ask again if you still need it.";

interface Step {
  messages: ModelMessage[];
  results: ModelMessage[];
  answered: Set<string>;
}

interface SharedId {
  turn: number;
  calls: ToolCallPart[];
  stored: ToolResultPart[];
  resumed: ToolResultPart[];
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

function matchInOrder(
  results: ToolResultPart[],
  calls: ToolCallPart[],
): [ToolResultPart, ToolCallPart][] {
  const keys = calls.map(callKey);
  const isRepeat = (_: ToolCallPart, i: number) => keys.indexOf(keys[i]) < i;
  const repeats = calls.filter(isRepeat);
  const spare = new Set(
    repeats.slice(Math.max(results.length - calls.length + repeats.length, 0)),
  );
  const owners = calls.filter((call) => !spare.has(call));
  return results.map((result, i) => [
    result,
    owners[Math.min(i, owners.length - 1)],
  ]);
}

function matchResults(
  messages: ModelMessage[],
  interruptToolNames: ReadonlySet<string>,
  resumeAnswers: ReadonlySet<ModelMessage>,
): Map<ToolResultPart, ToolCallPart> {
  const latest = new Map<string, SharedId>();
  const groups: SharedId[] = [];
  let turn = 0;

  // collect
  for (const message of messages) {
    if (message.role !== "assistant") turn += 1;
    for (const call of toolCallsIn(message)) {
      let group = latest.get(call.toolCallId);
      if (group?.turn !== turn) {
        group = { turn, calls: [], stored: [], resumed: [] };
        latest.set(call.toolCallId, group);
        groups.push(group);
      }
      group.calls.push(call);
    }
    if (message.role !== "tool") continue;
    const source = resumeAnswers.has(message) ? "resumed" : "stored";
    for (const part of message.content) {
      if (part.type === "tool-result") {
        latest.get(part.toolCallId)?.[source].push(part);
      }
    }
  }

  // match
  return new Map(
    groups.flatMap(({ calls, stored, resumed }) => {
      const asks = calls.filter((call) =>
        interruptToolNames.has(call.toolName),
      );
      const runs = calls.filter((call) => !asks.includes(call));
      return [
        ...matchInOrder(stored, runs.length > 0 ? runs : asks),
        ...matchInOrder(resumed, asks.length > 0 ? asks : runs),
      ];
    }),
  );
}

export function pairToolCalls(
  messages: ModelMessage[],
  interruptToolNames: ReadonlySet<string>,
  resumeAnswers: ReadonlySet<ModelMessage>,
): ModelMessage[] {
  const steps: Step[] = [];
  const stepOf = new Map<ToolCallPart, Step>();
  const owners = matchResults(messages, interruptToolNames, resumeAnswers);

  // group
  for (const message of messages) {
    if (message.role === "tool") {
      for (const part of message.content) {
        const call = part.type === "tool-result" && owners.get(part);
        const step = call && stepOf.get(call);
        if (call && step) {
          step.answered.add(callKey(call));
          step.results.push({
            ...message,
            content: [{ ...part, toolName: call.toolName }],
          });
          continue;
        }
        const orphan =
          part.type === "tool-result" ? { ...part, toolName: "unknown" } : part;
        steps.push({
          messages: [{ ...message, content: [orphan] }],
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
    for (const call of calls) stepOf.set(call, step);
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
