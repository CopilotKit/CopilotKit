import { describe, it, expect } from "vitest";
import { lastValueFrom, toArray } from "rxjs";
import {
  AIMessage,
  AIMessageChunk,
  HumanMessage,
  ToolMessage,
} from "@langchain/core/messages";
import type { ToolCallChunk } from "@langchain/core/messages/tool";
import {
  convertMessageToLangChainMessage,
  streamLangChainResponse,
} from "./utils";
import { RuntimeEventSubject, RuntimeEventTypes } from "../events";
import { LangChainAdapter } from "./langchain-adapter";
import { LegacyServiceAdapterAgent } from "../../lib/runtime/legacy-service-adapter-agent";
import {
  ActionExecutionMessage,
  ResultMessage,
  TextMessage,
} from "../../graphql/types/converted";
import { MessageRole } from "../../graphql/types/enums";

describe("convertMessageToLangChainMessage", () => {
  it("carries the tool name onto the ToolMessage", () => {
    const converted = convertMessageToLangChainMessage(
      new ResultMessage({
        actionExecutionId: "call-1",
        actionName: "request_page_oncall",
        result: JSON.stringify({ approved: true }),
      }),
    );

    expect(converted).toBeInstanceOf(ToolMessage);
    expect((converted as ToolMessage).name).toBe("request_page_oncall");
  });

  it("leaves tool_call_id and content untouched", () => {
    const converted = convertMessageToLangChainMessage(
      new ResultMessage({
        actionExecutionId: "call-1",
        actionName: "request_page_oncall",
        result: "ok",
      }),
    ) as ToolMessage;

    expect(converted.tool_call_id).toBe("call-1");
    expect(converted.content).toBe("ok");
  });

  it("round-trips the name from the action execution that produced it", () => {
    const execution = new ActionExecutionMessage({
      id: "call-1",
      name: "request_page_oncall",
      arguments: { service: "checkout" },
    });
    const result = new ResultMessage({
      actionExecutionId: execution.id,
      actionName: execution.name,
      result: "ok",
    });

    const convertedExecution = convertMessageToLangChainMessage(
      execution,
    ) as AIMessage;
    const convertedResult = convertMessageToLangChainMessage(
      result,
    ) as ToolMessage;

    // A consumer routing on tool identity should not have to reach back into
    // the assistant message to learn which tool answered.
    expect(convertedResult.name).toBe(convertedExecution.tool_calls?.[0]?.name);
  });

  it("still converts text messages", () => {
    const converted = convertMessageToLangChainMessage(
      new TextMessage({ content: "hi", role: MessageRole.user }),
    );

    expect(converted).toBeInstanceOf(HumanMessage);
    expect(converted.content).toBe("hi");
  });
});

// Streams one AIMessageChunk per entry of `chunks` and returns the action
// execution events as "start <id> <name>", "args <id> <args>" and "end <id>",
// and the text message events as "text start", "text <content>" and "text end".
async function streamToolCallEvents(
  chunks: ToolCallChunk[][],
  contents: string[] = [],
) {
  const eventStream$ = new RuntimeEventSubject();
  const events: string[] = [];
  eventStream$.subscribe((e: any) => {
    if (e.type === RuntimeEventTypes.ActionExecutionStart)
      events.push(`start ${e.actionExecutionId} ${e.actionName}`);
    if (e.type === RuntimeEventTypes.ActionExecutionArgs)
      events.push(`args ${e.actionExecutionId} ${e.args}`);
    if (e.type === RuntimeEventTypes.ActionExecutionEnd)
      events.push(`end ${e.actionExecutionId}`);
    if (e.type === RuntimeEventTypes.TextMessageStart)
      events.push("text start");
    if (e.type === RuntimeEventTypes.TextMessageContent)
      events.push(`text ${e.content}`);
    if (e.type === RuntimeEventTypes.TextMessageEnd) events.push("text end");
  });
  await streamLangChainResponse({
    result: new ReadableStream({
      start(controller) {
        chunks.forEach((tool_call_chunks, i) => {
          controller.enqueue(
            new AIMessageChunk({
              content: contents[i] ?? "",
              tool_call_chunks,
            }),
          );
        });
        controller.close();
      },
    }) as never,
    eventStream$,
  });
  return events;
}

// A chunk with a piece of the args of the call at `index`, without its id.
const delta = (index: number, args: string): ToolCallChunk[] => [
  { index, args, type: "tool_call_chunk" },
];

describe("streamLangChainResponse", () => {
  // Gemini tool call ids are uuids.
  const A = "0e9b4f6a-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
  const B = "7d3c2b1a-9e8f-4a7b-8c6d-5e4f3a2b1c0d";
  const C = "a1b2c3d4-e5f6-4a7b-9c8d-7e6f5a4b3c2d";

  // @langchain/google-common puts all function calls of a Gemini response in
  // one chunk and numbers them from 0 again in every chunk, so the first call
  // of a chunk can share its index with the call still open from the last one.
  it("streams parallel indexed calls in a chunk whose index restarts at 0", async () => {
    const events = await streamToolCallEvents([
      [
        {
          index: 0,
          id: A,
          name: "getWeather",
          args: '{"city":"Paris"}',
          type: "tool_call_chunk",
        },
      ],
      [
        {
          index: 0,
          id: B,
          name: "getHotel",
          args: '{"city":"Paris"}',
          type: "tool_call_chunk",
        },
        {
          index: 1,
          id: C,
          name: "getWeather",
          args: '{"city":"Rome"}',
          type: "tool_call_chunk",
        },
      ],
    ]);

    expect(events).toEqual([
      `start ${A}-idx-0 getWeather`,
      `args ${A}-idx-0 {"city":"Paris"}`,
      `end ${A}-idx-0`,
      `start ${B}-idx-0 getHotel`,
      `args ${B}-idx-0 {"city":"Paris"}`,
      `end ${B}-idx-0`,
      `start ${C}-idx-1 getWeather`,
      `args ${C}-idx-1 {"city":"Rome"}`,
      `end ${C}-idx-1`,
    ]);
  });

  // @langchain/google-genai sends whole calls with no index, so a new id is
  // the only sign of a new call.
  it("streams unindexed calls spread over two chunks, including the same tool twice", async () => {
    const events = await streamToolCallEvents([
      [
        {
          id: A,
          name: "getWeather",
          args: '{"city":"Paris"}',
          type: "tool_call_chunk",
        },
      ],
      [
        {
          id: B,
          name: "getWeather",
          args: '{"city":"Rome"}',
          type: "tool_call_chunk",
        },
        {
          id: C,
          name: "getHotel",
          args: '{"city":"Rome"}',
          type: "tool_call_chunk",
        },
      ],
    ]);

    expect(events).toEqual([
      `start ${A} getWeather`,
      `args ${A} {"city":"Paris"}`,
      `end ${A}`,
      `start ${B}-idx-0 getWeather`,
      `args ${B}-idx-0 {"city":"Rome"}`,
      `end ${B}-idx-0`,
      `start ${C}-idx-1 getHotel`,
      `args ${C}-idx-1 {"city":"Rome"}`,
      `end ${C}-idx-1`,
    ]);
  });

  // google-genai sends JSON.stringify(functionCall.args), which is undefined
  // when Gemini omits args for a tool without parameters.
  it("starts and ends a parallel call that has no args", async () => {
    const events = await streamToolCallEvents([
      [
        { id: A, name: "getTime", type: "tool_call_chunk" },
        {
          id: B,
          name: "getWeather",
          args: '{"city":"Paris"}',
          type: "tool_call_chunk",
        },
      ],
    ]);

    expect(events).toEqual([
      `start ${A}-idx-0 getTime`,
      `end ${A}-idx-0`,
      `start ${B}-idx-1 getWeather`,
      `args ${B}-idx-1 {"city":"Paris"}`,
      `end ${B}-idx-1`,
    ]);
  });

  // @langchain/openai sends one entry per chunk: the first chunk of a call has
  // its id and name, the rest only its index and a piece of the args.
  it("still joins OpenAI-style calls whose args are split across chunks", async () => {
    const events = await streamToolCallEvents([
      [
        {
          index: 0,
          id: "call_Xk3vQ9",
          name: "getWeather",
          args: "",
          type: "tool_call_chunk",
        },
      ],
      [{ index: 0, args: '{"ci', type: "tool_call_chunk" }],
      [{ index: 0, args: 'ty":"Paris"}', type: "tool_call_chunk" }],
      [
        {
          index: 1,
          id: "call_P7mR2a",
          name: "getHotel",
          args: "",
          type: "tool_call_chunk",
        },
      ],
      [{ index: 1, args: '{"city":"Rome"}', type: "tool_call_chunk" }],
    ]);

    expect(events).toEqual([
      "start call_Xk3vQ9-idx-0 getWeather",
      'args call_Xk3vQ9-idx-0 {"ci',
      'args call_Xk3vQ9-idx-0 ty":"Paris"}',
      "end call_Xk3vQ9-idx-0",
      "start call_P7mR2a-idx-1 getHotel",
      'args call_P7mR2a-idx-1 {"city":"Rome"}',
      "end call_P7mR2a-idx-1",
    ]);
  });

  // Both calls start in one chunk with empty args, which then arrive as id-less
  // deltas that only carry the index of their call.
  describe("parallel calls whose args are split across later chunks", () => {
    const start: ToolCallChunk[] = ["call_A", "call_B"].map((id, index) => ({
      index,
      id,
      name: "getWeather",
      args: "",
      type: "tool_call_chunk",
    }));

    it("gives each call its own args when the deltas are interleaved", async () => {
      const events = await streamToolCallEvents([
        start,
        delta(0, '{"city":'),
        delta(1, '{"town":'),
        // No call has this index, so the delta is dropped.
        delta(7, "print(1)"),
        delta(0, '"Paris"}'),
        delta(1, '"Rome"}'),
      ]);

      expect(events).toEqual([
        "start call_A-idx-0 getWeather",
        'args call_A-idx-0 {"city":',
        'args call_A-idx-0 "Paris"}',
        "end call_A-idx-0",
        "start call_B-idx-1 getWeather",
        'args call_B-idx-1 {"town":',
        'args call_B-idx-1 "Rome"}',
        "end call_B-idx-1",
      ]);
    });

    it("sends the held calls before following text or a new call", async () => {
      const chunks = [start, delta(0, '{"a":1}'), delta(1, '{"b":2}')];
      const calls = [
        "start call_A-idx-0 getWeather",
        'args call_A-idx-0 {"a":1}',
        "end call_A-idx-0",
        "start call_B-idx-1 getWeather",
        'args call_B-idx-1 {"b":2}',
        "end call_B-idx-1",
      ];

      expect(
        await streamToolCallEvents([...chunks, []], ["", "", "", "Done."]),
      ).toEqual([...calls, "text start", "text Done.", "text end"]);

      const later: ToolCallChunk = {
        index: 2,
        id: "call_C",
        name: "getHotel",
        args: "{}",
        type: "tool_call_chunk",
      };
      expect(await streamToolCallEvents([...chunks, [later]])).toEqual([
        ...calls,
        "start call_C-idx-2 getHotel",
        "args call_C-idx-2 {}",
        "end call_C-idx-2",
      ]);
    });
  });

  // The OpenAI Responses API sends no chunk when a custom tool call starts,
  // so its input arrives as deltas with a new index and no id right after a
  // function call's args. They must not be added to that function call.
  it("keeps a function call intact when an id-less tool input follows it", async () => {
    const events = await streamToolCallEvents([
      [
        {
          index: 0,
          id: "call_A",
          name: "getWeather",
          args: "",
          type: "tool_call_chunk",
        },
      ],
      [{ index: 0, args: '{"city":"Paris"}', type: "tool_call_chunk" }],
      [{ index: 1, args: "print(1)", type: "tool_call_chunk" }],
    ]);

    expect(events).toEqual([
      "start call_A-idx-0 getWeather",
      'args call_A-idx-0 {"city":"Paris"}',
      "end call_A-idx-0",
    ]);
  });

  // Gemini can put text and function calls into the same chunk.
  it("sends the text of a chunk before the tool calls in the same chunk", async () => {
    const parallelCalls: ToolCallChunk[] = [A, B].map((id) => ({
      id,
      name: "getWeather",
      args: "{}",
      type: "tool_call_chunk",
    }));
    const calls = [
      `start ${A}-idx-0 getWeather`,
      `args ${A}-idx-0 {}`,
      `end ${A}-idx-0`,
      `start ${B}-idx-1 getWeather`,
      `args ${B}-idx-1 {}`,
      `end ${B}-idx-1`,
    ];

    expect(await streamToolCallEvents([parallelCalls], ["Checking."])).toEqual([
      "text start",
      "text Checking.",
      "text end",
      ...calls,
    ]);

    // The text joins a message that is already open.
    expect(
      await streamToolCallEvents([[], parallelCalls], ["Check", "ing."]),
    ).toEqual(["text start", "text Check", "text ing.", "text end", ...calls]);
  });

  it("reaches AG-UI as one tool call per parallel call", async () => {
    const agent = new LegacyServiceAdapterAgent(
      new LangChainAdapter({
        chainFn: async () =>
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new AIMessageChunk({
                  content: "",
                  tool_call_chunks: [
                    {
                      id: A,
                      name: "getWeather",
                      args: '{"city":"Paris"}',
                      type: "tool_call_chunk",
                    },
                    {
                      id: B,
                      name: "getHotel",
                      args: '{"city":"Rome"}',
                      type: "tool_call_chunk",
                    },
                  ],
                }),
              );
              controller.close();
            },
          }) as never,
      }),
    );

    const events = await lastValueFrom(
      agent
        .run({
          threadId: "thread-1",
          runId: "run-1",
          messages: [{ id: "u1", role: "user", content: "Plan a trip" }],
          tools: [],
          context: [],
          state: {},
          forwardedProps: {},
        })
        .pipe(toArray()),
    );

    expect(
      events.map((e: any) => [e.type, e.toolCallId, e.toolCallName ?? e.delta]),
    ).toEqual([
      ["RUN_STARTED", undefined, undefined],
      ["TOOL_CALL_START", `${A}-idx-0`, "getWeather"],
      ["TOOL_CALL_ARGS", `${A}-idx-0`, '{"city":"Paris"}'],
      ["TOOL_CALL_END", `${A}-idx-0`, undefined],
      ["TOOL_CALL_START", `${B}-idx-1`, "getHotel"],
      ["TOOL_CALL_ARGS", `${B}-idx-1`, '{"city":"Rome"}'],
      ["TOOL_CALL_END", `${B}-idx-1`, undefined],
      ["RUN_FINISHED", undefined, undefined],
    ]);
  });
});
