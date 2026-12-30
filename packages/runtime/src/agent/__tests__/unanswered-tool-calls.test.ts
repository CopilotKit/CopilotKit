import { describe, expect, it } from "vitest";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { EventType } from "@ag-ui/client";
import type { Message, ResumeEntry } from "@ag-ui/client";
import { z } from "zod";
import { BuiltInAgent, defineTool } from "../index";
import { collectEvents, createDefaultInput } from "./agent-test-helpers";

const user = (content: string): Message => ({
  id: `user-${content}`,
  role: "user",
  content,
});

const calls = (ids: string[], content = "", name = "lookup"): Message => ({
  id: `assistant-${ids.join("-")}-${name}`,
  role: "assistant",
  content,
  toolCalls: ids.map((id) => ({
    id,
    type: "function",
    function: { name, arguments: "{}" },
  })),
});

const text = (content: string): Message => ({
  id: `assistant-${content}`,
  role: "assistant",
  content,
});

const result = (toolCallId: string, content = "ok"): Message => ({
  id: `tool-${toolCallId}-${content}`,
  role: "tool",
  toolCallId,
  content,
});

const resolved = (interruptId: string): ResumeEntry => ({
  interruptId,
  status: "resolved",
  payload: { approved: true },
});

const unknown = (id: string, name = "lookup") =>
  `result ${id} ${name} "No result was recorded for this call, so it may or may not have run. Check before you repeat it."`;

const approve = defineTool({
  name: "approve",
  description: "Ask a person to approve",
  parameters: z.object({}),
  interrupt: true,
});

async function runHistory(
  messages: Message[],
  resume?: ResumeEntry[],
  systemPrompt?: string,
) {
  const model = new MockLanguageModelV3({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          {
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: {
                total: 1,
                noCache: 1,
                cacheRead: 0,
                cacheWrite: 0,
              },
              outputTokens: { total: 1, text: 1, reasoning: 0 },
            },
          },
        ],
      }),
    }),
  });
  const events = await collectEvents(
    new BuiltInAgent({ model, prompt: systemPrompt, tools: [approve] }).run(
      createDefaultInput({ messages, resume }),
    ),
  );

  const prompt = (model.doStreamCalls[0]?.prompt ?? []).map((message) =>
    typeof message.content === "string"
      ? `${message.role}: ${message.content}`
      : `${message.role}: ${message.content
          .map((part) => {
            if (part.type === "text") return part.text;
            if (part.type === "tool-call")
              return `call ${part.toolCallId} ${part.toolName}`;
            if (part.type === "tool-result")
              return `result ${part.toolCallId} ${part.toolName} ${JSON.stringify("value" in part.output ? part.output.value : null)}`;
            return part.type;
          })
          .join(", ")}`,
  );
  return { prompt, last: events.at(-1)?.type };
}

describe("BuiltInAgent history with unanswered tool calls (#7100)", () => {
  it.each<[string, Message[], string[]]>([
    [
      "leaves a history without calls alone",
      [user("hi"), text("hello"), user("next")],
      ["user: hi", "assistant: hello", "user: next"],
    ],
    [
      "keeps parallel calls that are all answered",
      [calls(["a", "b"]), result("a"), result("b"), user("next")],
      [
        "assistant: call a lookup, call b lookup",
        'tool: result a lookup "ok", result b lookup "ok"',
        "user: next",
      ],
    ],
    [
      "keeps parallel calls together when text sits between them",
      [calls(["a"]), text("and"), calls(["b"]), result("a"), result("b")],
      [
        "assistant: call a lookup",
        "assistant: and",
        "assistant: call b lookup",
        'tool: result a lookup "ok", result b lookup "ok"',
      ],
    ],
    [
      "answers an open call that follows an answered call and text",
      [calls(["a"]), text("and"), calls(["b"]), result("a")],
      [
        "assistant: call a lookup",
        "assistant: and",
        "assistant: call b lookup",
        `tool: result a lookup "ok", ${unknown("b")}`,
      ],
    ],
    [
      "says the open call in the reported sequence may have run",
      [calls(["a"]), calls(["b"], "", "show_card"), result("b"), user("next")],
      [
        "assistant: call a lookup",
        "assistant: call b show_card",
        `tool: result b show_card "ok", ${unknown("a")}`,
        "user: next",
      ],
    ],
    [
      "answers one open call out of several in a message",
      [calls(["a", "b"], "checking"), result("b"), user("next")],
      [
        "assistant: checking, call a lookup, call b lookup",
        `tool: result b lookup "ok", ${unknown("a")}`,
        "user: next",
      ],
    ],
    [
      "answers a trailing open call",
      [calls(["a"], "checking")],
      ["assistant: checking, call a lookup", `tool: ${unknown("a")}`],
    ],
    [
      "does not say an unanswered approval may have run",
      [calls(["a"], "", "approve"), user("next")],
      [
        "assistant: call a approve",
        'tool: result a approve "No answer from the person was recorded for this request. Do not assume one."',
        "user: next",
      ],
    ],
    [
      "sends one result when a message repeats an answered call",
      [calls(["a", "a"]), result("a"), user("next")],
      [
        "assistant: call a lookup, call a lookup",
        'tool: result a lookup "ok"',
        "user: next",
      ],
    ],
    [
      "does not let an earlier result answer a reused id",
      [calls(["a"]), result("a"), calls(["a"]), user("next")],
      [
        "assistant: call a lookup",
        'tool: result a lookup "ok"',
        "assistant: call a lookup",
        `tool: ${unknown("a")}`,
        "user: next",
      ],
    ],
    [
      "names each result after its own call when two tools share an id",
      [
        calls(["a"]),
        result("a"),
        calls(["a"], "", "confirm"),
        result("a"),
        user("next"),
      ],
      [
        "assistant: call a lookup",
        'tool: result a lookup "ok"',
        "assistant: call a confirm",
        'tool: result a confirm "ok"',
        "user: next",
      ],
    ],
    [
      "does not let a later result answer an abandoned call with the same id",
      [calls(["a"]), user("next"), calls(["a"]), result("a")],
      [
        "assistant: call a lookup",
        `tool: ${unknown("a")}`,
        "user: next",
        "assistant: call a lookup",
        'tool: result a lookup "ok"',
      ],
    ],
    [
      "moves a late result back to its call",
      [calls(["a"]), user("next"), result("a")],
      ["assistant: call a lookup", 'tool: result a lookup "ok"', "user: next"],
    ],
  ])("%s", async (_name, messages, expected) => {
    expect(await runHistory(messages)).toEqual({
      prompt: expected,
      last: EventType.RUN_FINISHED,
    });
  });

  it("does not let an orphan result answer a later call", async () => {
    const { prompt, last } = await runHistory([
      result("a"),
      calls(["a"], "checking"),
      user("next"),
    ]);

    expect(last).toBe(EventType.RUN_FINISHED);
    expect(prompt.slice(1)).toEqual([
      "assistant: checking, call a lookup",
      `tool: ${unknown("a")}`,
      "user: next",
    ]);
  });

  it.each([user("next"), text("next")])(
    "puts a resumed result beside its call before a later $role message",
    async (later) => {
      const { prompt, last } = await runHistory(
        [calls(["a", "b"]), later],
        [resolved("b")],
      );

      expect(last).toBe(EventType.RUN_FINISHED);
      expect(prompt).toEqual([
        "assistant: call a lookup, call b lookup",
        `tool: result b lookup {"approved":true}, ${unknown("a")}`,
        `${later.role}: next`,
      ]);
    },
  );

  it("resumes a call whose id was already answered in an earlier turn", async () => {
    const { prompt, last } = await runHistory(
      [calls(["a"]), result("a"), calls(["a"], "", "confirm")],
      [resolved("a")],
    );

    expect(last).toBe(EventType.RUN_FINISHED);
    expect(prompt).toEqual([
      "assistant: call a lookup",
      'tool: result a lookup "ok"',
      "assistant: call a confirm",
      'tool: result a confirm {"approved":true}',
    ]);
  });

  it("sends the system prompt before a history that is one open call", async () => {
    expect(await runHistory([calls(["a"])], undefined, "Be brief.")).toEqual({
      prompt: [
        "system: Be brief.",
        "assistant: call a lookup",
        `tool: ${unknown("a")}`,
      ],
      last: EventType.RUN_FINISHED,
    });
  });
});
