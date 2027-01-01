import { describe, it, expect, vi } from "vitest";
import { compactEvents, EventType } from "@ag-ui/client";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { z } from "zod";
import {
  BuiltInAgent,
  convertMessagesToVercelAISDKMessages,
  defineTool,
} from "../index";
import { EventSchemas } from "@ag-ui/core/schemas";
import {
  createAgent,
  createDefaultInput,
  collectEvents,
  collectEventsIncludingErrors,
  expectLifecycleWrapped,
  expectEventSequence,
  eventField,
  textStart,
  textDelta,
  toolCallStreamingStart,
  toolCallDelta,
  toolCall,
  toolResult,
  toolError,
  reasoningStart,
  reasoningDelta,
  reasoningEnd,
  finish,
} from "./agent-test-helpers";

// ---------------------------------------------------------------------------
// Basic Event Emission
// ---------------------------------------------------------------------------

describe("AI SDK Converter", () => {
  describe.each(["classic", "factory"] as const)(
    "Gemini tool signatures (%s)",
    (mode) => {
      const signature = "opaque+/signature==\n";
      const tools = [
        {
          name: "render_a2ui",
          description: "Render UI",
          parameters: { type: "object", properties: {} },
        },
      ];
      const messages = [
        { id: "user-1", role: "user" as const, content: "Render a dashboard" },
      ];

      function signedAgent(
        provider = "google",
        thoughtSignature: string | number = signature,
      ) {
        const providerMetadata = { [provider]: { thoughtSignature } };
        if (mode === "factory") {
          return createAgent("aisdk", [
            {
              ...toolCallStreamingStart("call-1", "render_a2ui"),
              providerMetadata,
            },
            { ...toolCall("call-1", "render_a2ui", {}), providerMetadata },
            finish(),
          ]);
        }
        const model = new MockLanguageModelV3({
          doStream: async () => ({
            stream: simulateReadableStream({
              chunks: [
                {
                  type: "tool-call",
                  toolCallId: "call-1",
                  toolName: "render_a2ui",
                  input: "{}",
                  providerMetadata,
                },
                {
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw: "tool-calls" },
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
        return new BuiltInAgent({ model });
      }

      it.each(["google", "vertex"])(
        "emits the exact %s signature as a standard encrypted tool-call event",
        async (provider) => {
          const events = await collectEvents(
            signedAgent(provider).run(createDefaultInput({ tools, messages })),
          );
          const encrypted = events.filter(
            (e) => e.type === EventType.REASONING_ENCRYPTED_VALUE,
          );
          expect(encrypted).toEqual([
            {
              type: EventType.REASONING_ENCRYPTED_VALUE,
              subtype: "tool-call",
              entityId: "call-1",
              encryptedValue: signature,
            },
          ]);
          expect(
            events.findIndex((e) => e.type === EventType.TOOL_CALL_START),
          ).toBeLessThan(events.indexOf(encrypted[0]));
          expect(() => EventSchemas.parse(encrypted[0])).not.toThrow();
        },
      );

      it("round trips a signed tool call through the AG-UI client history", async () => {
        const agent = signedAgent();
        agent.addMessage(messages[0]);
        await agent.runAgent({ tools });
        const assistant = agent.messages.find(
          (message) => message.role === "assistant",
        );
        expect(
          assistant?.role === "assistant" &&
            assistant.toolCalls?.[0].encryptedValue,
        ).toBe(signature);
        expect(
          convertMessagesToVercelAISDKMessages(agent.messages).find(
            (message) => message.role === "assistant",
          ),
        ).toMatchObject({
          role: "assistant",
          content: [
            { providerOptions: { google: { thoughtSignature: signature } } },
          ],
        });
      });

      it.each([
        ["anthropic", signature],
        ["google", 123],
        ["google", ""],
      ])(
        "does not invent a signature for %s metadata %s",
        async (provider, value) => {
          const events = await collectEvents(
            signedAgent(String(provider), value).run(
              createDefaultInput({ tools, messages }),
            ),
          );
          expect(
            events.filter(
              (e) => e.type === EventType.REASONING_ENCRYPTED_VALUE,
            ),
          ).toEqual([]);
        },
      );
    },
  );

  describe.each(["classic", "factory"] as const)(
    "Anthropic thinking blocks (%s)",
    (mode) => {
      const signature = "EqQBCkgIARABGAIiQK+sig==";
      const redactedData = "EmwKAhgBEgy3redacted==";
      const tools = [
        {
          name: "confirm_booking",
          description: "Ask the user to confirm",
          parameters: { type: "object", properties: {} },
        },
      ];
      const messages = [
        { id: "user-1", role: "user" as const, content: "Book the 9am slot" },
      ];

      // What @ai-sdk/anthropic streams for [thinking, redacted_thinking, tool_use].
      function thinkingAgent() {
        if (mode === "factory") {
          return createAgent("aisdk", [
            reasoningStart("0"),
            reasoningDelta("Check the calendar."),
            {
              ...reasoningDelta(""),
              providerMetadata: { anthropic: { signature } },
            },
            reasoningEnd(),
            {
              ...reasoningStart("1"),
              providerMetadata: { anthropic: { redactedData } },
            },
            reasoningEnd(),
            toolCallStreamingStart("call-1", "confirm_booking"),
            toolCall("call-1", "confirm_booking", {}),
            finish(),
          ]);
        }
        const model = new MockLanguageModelV3({
          doStream: async () => ({
            stream: simulateReadableStream({
              chunks: [
                { type: "reasoning-start", id: "0" },
                {
                  type: "reasoning-delta",
                  id: "0",
                  delta: "Check the calendar.",
                },
                {
                  type: "reasoning-delta",
                  id: "0",
                  delta: "",
                  providerMetadata: { anthropic: { signature } },
                },
                { type: "reasoning-end", id: "0" },
                {
                  type: "reasoning-start",
                  id: "1",
                  providerMetadata: { anthropic: { redactedData } },
                },
                { type: "reasoning-end", id: "1" },
                {
                  type: "tool-call",
                  toolCallId: "call-1",
                  toolName: "confirm_booking",
                  input: "{}",
                },
                {
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw: "tool_use" },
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
        return new BuiltInAgent({ model });
      }

      it("sends the signed blocks back with the tool result of the same turn", async () => {
        const agent = thinkingAgent();
        agent.addMessage(messages[0]);
        await agent.runAgent({ tools });

        const encrypted = agent.messages
          .filter((message) => message.role === "reasoning")
          .map((message) => message.encryptedValue);
        expect(encrypted).toHaveLength(2);
        expect(encrypted.every(Boolean)).toBe(true);

        const toolCallId = agent.messages.flatMap((message) =>
          message.role === "assistant" ? (message.toolCalls ?? []) : [],
        )[0].id;
        const history = [
          ...agent.messages,
          {
            id: "tool-1",
            role: "tool" as const,
            toolCallId,
            content: "confirmed",
          },
        ];
        const assistant = convertMessagesToVercelAISDKMessages(history).find(
          (message) => message.role === "assistant",
        );
        expect(assistant).toEqual({
          role: "assistant",
          content: [
            {
              type: "reasoning",
              text: "Check the calendar.",
              providerOptions: { anthropic: { signature } },
            },
            {
              type: "reasoning",
              text: "",
              providerOptions: { anthropic: { redactedData } },
            },
            expect.objectContaining({ type: "tool-call", toolCallId }),
          ],
        });
      });

      it("emits the encrypted value as a valid event before the reasoning message ends", async () => {
        const events = await collectEvents(
          thinkingAgent().run(createDefaultInput({ tools, messages })),
        );
        const encrypted = events.filter(
          (e) => e.type === EventType.REASONING_ENCRYPTED_VALUE,
        );
        expect(encrypted).toHaveLength(2);
        for (const event of encrypted) {
          expect(() => EventSchemas.parse(event)).not.toThrow();
          expect(eventField<string>(event, "subtype")).toBe("message");
          const end = events.findIndex(
            (e) =>
              e.type === EventType.REASONING_MESSAGE_END &&
              eventField<string>(e, "messageId") ===
                eventField<string>(event, "entityId"),
          );
          expect(events.indexOf(event)).toBeLessThan(end);
        }
      });

      it("keeps each step's signed block in front of that step's tool call", async () => {
        // Step 1: text, tool call. Step 2: signed thinking, tool call, no text.
        let agent: ReturnType<typeof thinkingAgent>;
        if (mode === "factory") {
          agent = createAgent("aisdk", [
            textStart("0"),
            textDelta("Checking."),
            toolCall("call-1", "lookup", {}),
            toolResult("call-1", "lookup", "free"),
            reasoningStart("0"),
            {
              ...reasoningDelta(""),
              providerMetadata: { anthropic: { signature } },
            },
            reasoningEnd(),
            toolCall("call-2", "confirm_booking", {}),
            finish(),
          ]);
        } else {
          let step = 0;
          const model = new MockLanguageModelV3({
            doStream: async () => {
              step += 1;
              const end = [
                {
                  type: "tool-call" as const,
                  toolCallId: `call-${step}`,
                  toolName: step === 1 ? "lookup" : "confirm_booking",
                  input: "{}",
                },
                {
                  type: "finish" as const,
                  finishReason: {
                    unified: "tool-calls" as const,
                    raw: "tool_use",
                  },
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
              ];
              return step === 1
                ? {
                    stream: simulateReadableStream({
                      chunks: [
                        { type: "text-start" as const, id: "0" },
                        {
                          type: "text-delta" as const,
                          id: "0",
                          delta: "Checking.",
                        },
                        { type: "text-end" as const, id: "0" },
                        ...end,
                      ],
                    }),
                  }
                : {
                    stream: simulateReadableStream({
                      chunks: [
                        { type: "reasoning-start" as const, id: "0" },
                        {
                          type: "reasoning-delta" as const,
                          id: "0",
                          delta: "",
                          providerMetadata: { anthropic: { signature } },
                        },
                        { type: "reasoning-end" as const, id: "0" },
                        ...end,
                      ],
                    }),
                  };
            },
          });
          agent = new BuiltInAgent({
            model,
            maxSteps: 2,
            tools: [
              defineTool({
                name: "lookup",
                description: "Look up free slots",
                parameters: z.object({}),
                execute: async () => "free",
              }),
            ],
          });
        }
        agent.addMessage(messages[0]);
        await agent.runAgent({ tools });

        const parts = convertMessagesToVercelAISDKMessages(agent.messages)
          .filter((message) => message.role !== "user")
          .flatMap((message) =>
            typeof message.content === "string"
              ? [message.content]
              : message.content.map((part) =>
                  "toolCallId" in part
                    ? `${part.type} ${part.toolCallId}`
                    : part.type,
                ),
          );
        expect(parts).toEqual([
          "text",
          "tool-call call-1",
          "tool-result call-1",
          "reasoning",
          "tool-call call-2",
        ]);
      });
    },
  );

  it("still leaves out reasoning messages that carry no Anthropic metadata", () => {
    const converted = convertMessagesToVercelAISDKMessages([
      { id: "u", role: "user", content: "hi" },
      { id: "r1", role: "reasoning", content: "plain" },
      {
        id: "r2",
        role: "reasoning",
        content: "other",
        encryptedValue: "opaque-not-json",
      },
      { id: "a", role: "assistant", content: "hello" },
    ]);
    expect(converted).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
    ]);
  });

  describe("Basic Event Emission", () => {
    it("text delta emits TEXT_MESSAGE_CHUNK with correct role, messageId, and delta", async () => {
      const agent = createAgent("aisdk", [textDelta("Hello"), finish()]);
      const input = createDefaultInput();
      const events = await collectEvents(agent.run(input));

      expectLifecycleWrapped(events);

      const textChunks = events.filter(
        (e) => e.type === EventType.TEXT_MESSAGE_CHUNK,
      );
      expect(textChunks).toHaveLength(1);

      expect(eventField<string>(textChunks[0], "role")).toBe("assistant");
      expect(eventField<string>(textChunks[0], "delta")).toBe("Hello");
      expect(eventField<string>(textChunks[0], "messageId")).toBeDefined();
      expect(typeof eventField<string>(textChunks[0], "messageId")).toBe(
        "string",
      );
    });

    it("text-start with provider id uses that id as messageId", async () => {
      const agent = createAgent("aisdk", [
        textStart("custom-msg-id"),
        textDelta("Hi"),
        finish(),
      ]);
      const input = createDefaultInput();
      const events = await collectEvents(agent.run(input));

      const chunk = events.find(
        (e) => e.type === EventType.TEXT_MESSAGE_CHUNK,
      )!;
      expect(eventField<string>(chunk, "messageId")).toBe("custom-msg-id");
    });

    it('text-start with "0" generates a unique messageId (not "0")', async () => {
      const agent = createAgent("aisdk", [
        textStart("0"),
        textDelta("Hi"),
        finish(),
      ]);
      const input = createDefaultInput();
      const events = await collectEvents(agent.run(input));

      const chunk = events.find(
        (e) => e.type === EventType.TEXT_MESSAGE_CHUNK,
      )!;
      expect(eventField<string>(chunk, "messageId")).not.toBe("0");
      expect(eventField<string>(chunk, "messageId")).toBeDefined();
      expect(eventField<string>(chunk, "messageId").length).toBeGreaterThan(0);
    });

    // @ai-sdk/anthropic and @ai-sdk/google number parts per response, and
    // @ai-sdk/openai-compatible always uses "txt-0"; all repeat across runs.
    it.each(["1", "12", "txt-0", "msg-0"])(
      'text-start with per-response id "%s" generates a unique messageId',
      async (providedId) => {
        const agent = createAgent("aisdk", [
          textStart(providedId),
          textDelta("Hi"),
          finish(),
        ]);
        const events = await collectEvents(agent.run(createDefaultInput()));

        const chunk = events.find(
          (e) => e.type === EventType.TEXT_MESSAGE_CHUNK,
        )!;
        expect(eventField<string>(chunk, "messageId")).not.toBe(providedId);
      },
    );

    it("reasoning-start with a per-response id generates a unique messageId", async () => {
      const agent = createAgent("aisdk", [
        reasoningStart("1"),
        reasoningDelta("Thinking"),
        reasoningEnd(),
        finish(),
      ]);
      const events = await collectEvents(agent.run(createDefaultInput()));

      const start = events.find((e) => e.type === EventType.REASONING_START)!;
      expect(eventField<string>(start, "messageId")).not.toBe("1");
    });

    it("multiple text deltas share the same messageId", async () => {
      const agent = createAgent("aisdk", [
        textDelta("Hello "),
        textDelta("world"),
        finish(),
      ]);
      const input = createDefaultInput();
      const events = await collectEvents(agent.run(input));

      const textChunks = events.filter(
        (e) => e.type === EventType.TEXT_MESSAGE_CHUNK,
      );
      expect(textChunks).toHaveLength(2);
      expect(eventField<string>(textChunks[0], "messageId")).toBe(
        eventField<string>(textChunks[1], "messageId"),
      );
    });

    it("empty stream (only finish) emits only RUN_STARTED + RUN_FINISHED", async () => {
      const agent = createAgent("aisdk", [finish()]);
      const input = createDefaultInput();
      const events = await collectEvents(agent.run(input));

      expectEventSequence(events, [
        EventType.RUN_STARTED,
        EventType.RUN_FINISHED,
      ]);
    });
  });

  // ---------------------------------------------------------------------------
  // Tool Call Events
  // ---------------------------------------------------------------------------

  describe("Tool Call Events", () => {
    it("streamed tool call emits correct START/ARGS/END/RESULT events", async () => {
      const agent = createAgent("aisdk", [
        toolCallStreamingStart("tc-1", "myTool"),
        toolCallDelta("tc-1", '{"key":'),
        toolCallDelta("tc-1", '"value"}'),
        toolCall("tc-1", "myTool"),
        toolResult("tc-1", "myTool", { result: "ok" }),
        finish(),
      ]);
      const input = createDefaultInput();
      const events = await collectEvents(agent.run(input));

      expectLifecycleWrapped(events);

      // Check the sequence of tool events
      const toolEvents = events.filter(
        (e) =>
          e.type === EventType.TOOL_CALL_START ||
          e.type === EventType.TOOL_CALL_ARGS ||
          e.type === EventType.TOOL_CALL_END ||
          e.type === EventType.TOOL_CALL_RESULT,
      );

      expectEventSequence(toolEvents, [
        EventType.TOOL_CALL_START,
        EventType.TOOL_CALL_ARGS,
        EventType.TOOL_CALL_ARGS,
        EventType.TOOL_CALL_END,
        EventType.TOOL_CALL_RESULT,
      ]);

      // Verify TOOL_CALL_START details
      expect(eventField<string>(toolEvents[0], "toolCallId")).toBe("tc-1");
      expect(eventField<string>(toolEvents[0], "toolCallName")).toBe("myTool");

      // Verify TOOL_CALL_ARGS deltas
      const argsEvts = toolEvents.filter(
        (e) => e.type === EventType.TOOL_CALL_ARGS,
      );
      expect(eventField<string>(argsEvts[0], "delta")).toBe('{"key":');
      expect(eventField<string>(argsEvts[1], "delta")).toBe('"value"}');

      // Verify TOOL_CALL_END
      expect(eventField<string>(toolEvents[2 + 1], "toolCallId")).toBe("tc-1");

      // Verify TOOL_CALL_RESULT
      expect(eventField<string>(toolEvents[4], "toolCallId")).toBe("tc-1");
      expect(JSON.parse(eventField<string>(toolEvents[4], "content"))).toEqual({
        result: "ok",
      });
    });

    it("non-streamed tool call (tool-call with input, no prior tool-input-start) emits START + ARGS + END", async () => {
      const agent = createAgent("aisdk", [
        toolCall("tc-2", "directTool", { foo: "bar" }),
        finish(),
      ]);
      const input = createDefaultInput();
      const events = await collectEvents(agent.run(input));

      expectLifecycleWrapped(events);

      const toolEvents = events.filter(
        (e) =>
          e.type === EventType.TOOL_CALL_START ||
          e.type === EventType.TOOL_CALL_ARGS ||
          e.type === EventType.TOOL_CALL_END,
      );

      expectEventSequence(toolEvents, [
        EventType.TOOL_CALL_START,
        EventType.TOOL_CALL_ARGS,
        EventType.TOOL_CALL_END,
      ]);

      expect(eventField<string>(toolEvents[0], "toolCallId")).toBe("tc-2");
      expect(eventField<string>(toolEvents[0], "toolCallName")).toBe(
        "directTool",
      );

      expect(JSON.parse(eventField<string>(toolEvents[1], "delta"))).toEqual({
        foo: "bar",
      });
    });

    it("no duplicate START after tool-input-start followed by tool-call", async () => {
      const agent = createAgent("aisdk", [
        toolCallStreamingStart("tc-3", "myTool"),
        toolCallDelta("tc-3", "{}"),
        toolCall("tc-3", "myTool"),
        finish(),
      ]);
      const input = createDefaultInput();
      const events = await collectEvents(agent.run(input));

      const startEvents = events.filter(
        (e) =>
          e.type === EventType.TOOL_CALL_START &&
          eventField<string>(e, "toolCallId") === "tc-3",
      );
      expect(startEvents).toHaveLength(1);
    });

    it("multiple concurrent tool calls have events correctly paired by toolCallId", async () => {
      const agent = createAgent("aisdk", [
        toolCallStreamingStart("tc-a", "toolA"),
        toolCallStreamingStart("tc-b", "toolB"),
        toolCallDelta("tc-a", '{"a":1}'),
        toolCallDelta("tc-b", '{"b":2}'),
        toolCall("tc-a", "toolA"),
        toolCall("tc-b", "toolB"),
        toolResult("tc-a", "toolA", "resultA"),
        toolResult("tc-b", "toolB", "resultB"),
        finish(),
      ]);
      const input = createDefaultInput();
      const events = await collectEvents(agent.run(input));

      expectLifecycleWrapped(events);

      // Verify each tool call has its own START
      const startsA = events.filter(
        (e) =>
          e.type === EventType.TOOL_CALL_START &&
          eventField<string>(e, "toolCallId") === "tc-a",
      );
      const startsB = events.filter(
        (e) =>
          e.type === EventType.TOOL_CALL_START &&
          eventField<string>(e, "toolCallId") === "tc-b",
      );
      expect(startsA).toHaveLength(1);
      expect(startsB).toHaveLength(1);

      // Verify args are correctly paired
      const argsA = events.filter(
        (e) =>
          e.type === EventType.TOOL_CALL_ARGS &&
          eventField<string>(e, "toolCallId") === "tc-a",
      );
      const argsB = events.filter(
        (e) =>
          e.type === EventType.TOOL_CALL_ARGS &&
          eventField<string>(e, "toolCallId") === "tc-b",
      );
      expect(eventField<string>(argsA[0], "delta")).toBe('{"a":1}');
      expect(eventField<string>(argsB[0], "delta")).toBe('{"b":2}');

      // Verify results are correctly paired
      const resultsA = events.filter(
        (e) =>
          e.type === EventType.TOOL_CALL_RESULT &&
          eventField<string>(e, "toolCallId") === "tc-a",
      );
      const resultsB = events.filter(
        (e) =>
          e.type === EventType.TOOL_CALL_RESULT &&
          eventField<string>(e, "toolCallId") === "tc-b",
      );
      expect(JSON.parse(eventField<string>(resultsA[0], "content"))).toBe(
        "resultA",
      );
      expect(JSON.parse(eventField<string>(resultsB[0], "content"))).toBe(
        "resultB",
      );
    });

    it("tool errors emit a visible result instead of silently succeeding", async () => {
      const agent = createAgent("aisdk", [
        toolCall("tc-error", "getCats", { limit: 1 }),
        toolError("tc-error", "getCats", new Error("Missing API key")),
        finish(),
      ]);
      const input = createDefaultInput();
      const events = await collectEvents(agent.run(input));

      expectLifecycleWrapped(events);

      const resultEvents = events.filter(
        (event) => event.type === EventType.TOOL_CALL_RESULT,
      );
      expect(resultEvents).toHaveLength(1);
      expect(eventField<string>(resultEvents[0], "toolCallId")).toBe(
        "tc-error",
      );
      expect(eventField<string>(resultEvents[0], "content")).toBe(
        "Error: Missing API key",
      );
      expect(events.some((event) => event.type === EventType.RUN_ERROR)).toBe(
        false,
      );
    });
  });

  // ---------------------------------------------------------------------------
  // Reasoning Events
  // ---------------------------------------------------------------------------

  describe("Reasoning Events", () => {
    it("full reasoning lifecycle emits correct REASONING_START/MESSAGE_START/CONTENT/MESSAGE_END/END events", async () => {
      const agent = createAgent("aisdk", [
        reasoningStart("r-1"),
        reasoningDelta("thinking..."),
        reasoningEnd(),
        textDelta("Answer"),
        finish(),
      ]);
      const input = createDefaultInput();
      const events = await collectEvents(agent.run(input));

      expectLifecycleWrapped(events);

      const reasoningEvents = events.filter(
        (e) =>
          e.type === EventType.REASONING_START ||
          e.type === EventType.REASONING_MESSAGE_START ||
          e.type === EventType.REASONING_MESSAGE_CONTENT ||
          e.type === EventType.REASONING_MESSAGE_END ||
          e.type === EventType.REASONING_END,
      );

      expectEventSequence(reasoningEvents, [
        EventType.REASONING_START,
        EventType.REASONING_MESSAGE_START,
        EventType.REASONING_MESSAGE_CONTENT,
        EventType.REASONING_MESSAGE_END,
        EventType.REASONING_END,
      ]);

      // Verify messageId consistency
      expect(eventField<string>(reasoningEvents[0], "messageId")).toBe("r-1");
      expect(eventField<string>(reasoningEvents[1], "messageId")).toBe("r-1");
      expect(eventField<string>(reasoningEvents[1], "role")).toBe("reasoning");
      expect(eventField<string>(reasoningEvents[2], "messageId")).toBe("r-1");
      expect(eventField<string>(reasoningEvents[2], "delta")).toBe(
        "thinking...",
      );
      expect(eventField<string>(reasoningEvents[3], "messageId")).toBe("r-1");
      expect(eventField<string>(reasoningEvents[4], "messageId")).toBe("r-1");
    });

    it("empty reasoning deltas are skipped", async () => {
      const agent = createAgent("aisdk", [
        reasoningStart(),
        reasoningDelta(""),
        reasoningDelta("actual content"),
        reasoningDelta(""),
        reasoningEnd(),
        finish(),
      ]);
      const input = createDefaultInput();
      const events = await collectEvents(agent.run(input));

      const contentEvents = events.filter(
        (e) => e.type === EventType.REASONING_MESSAGE_CONTENT,
      );
      expect(contentEvents).toHaveLength(1);
      expect(eventField<string>(contentEvents[0], "delta")).toBe(
        "actual content",
      );
    });

    it("auto-close reasoning before text-delta", async () => {
      // No explicit reasoning-end — the converter should auto-close
      const agent = createAgent("aisdk", [
        reasoningStart("r-auto"),
        reasoningDelta("thinking"),
        textDelta("Answer"),
        finish(),
      ]);
      const input = createDefaultInput();
      const events = await collectEvents(agent.run(input));

      expectLifecycleWrapped(events);

      // Reasoning should be closed before the text event
      const types = events.map((e) => e.type);
      const msgEndIdx = types.indexOf(EventType.REASONING_MESSAGE_END);
      const reasoningEndIdx = types.indexOf(EventType.REASONING_END);
      const textIdx = types.indexOf(EventType.TEXT_MESSAGE_CHUNK);

      expect(msgEndIdx).toBeGreaterThan(-1);
      expect(reasoningEndIdx).toBeGreaterThan(-1);
      expect(textIdx).toBeGreaterThan(reasoningEndIdx);
    });

    it("auto-close reasoning before tool-input-start", async () => {
      const agent = createAgent("aisdk", [
        reasoningStart(),
        reasoningDelta("thinking about tools"),
        toolCallStreamingStart("tc-r", "someTool"),
        toolCallDelta("tc-r", "{}"),
        toolCall("tc-r", "someTool"),
        finish(),
      ]);
      const input = createDefaultInput();
      const events = await collectEvents(agent.run(input));

      expectLifecycleWrapped(events);

      const types = events.map((e) => e.type);
      const reasoningEndIdx = types.indexOf(EventType.REASONING_END);
      const toolStartIdx = types.indexOf(EventType.TOOL_CALL_START);

      expect(reasoningEndIdx).toBeGreaterThan(-1);
      expect(toolStartIdx).toBeGreaterThan(reasoningEndIdx);
    });

    it("auto-close reasoning before finish", async () => {
      const agent = createAgent("aisdk", [
        reasoningStart(),
        reasoningDelta("deep thought"),
        finish(),
      ]);
      const input = createDefaultInput();
      const events = await collectEvents(agent.run(input));

      expectLifecycleWrapped(events);

      // Should contain reasoning close events
      const types = events.map((e) => e.type);
      expect(types).toContain(EventType.REASONING_MESSAGE_END);
      expect(types).toContain(EventType.REASONING_END);

      // They should appear before RUN_FINISHED
      const reasoningEndIdx = types.indexOf(EventType.REASONING_END);
      const runFinishedIdx = types.indexOf(EventType.RUN_FINISHED);
      expect(reasoningEndIdx).toBeLessThan(runFinishedIdx);
    });
  });

  // ---------------------------------------------------------------------------
  // State Management Tool Results
  // ---------------------------------------------------------------------------

  describe("State Management Tool Results", () => {
    it("AGUISendStateSnapshot tool result emits STATE_SNAPSHOT event", async () => {
      const agent = createAgent("aisdk", [
        toolCallStreamingStart("tc-state", "AGUISendStateSnapshot"),
        toolCallDelta("tc-state", '{"snapshot":{"count":1}}'),
        toolCall("tc-state", "AGUISendStateSnapshot"),
        toolResult("tc-state", "AGUISendStateSnapshot", {
          snapshot: { count: 1 },
        }),
        finish(),
      ]);
      const input = createDefaultInput();
      const events = await collectEvents(agent.run(input));

      const stateSnapshots = events.filter(
        (e) => e.type === EventType.STATE_SNAPSHOT,
      );
      expect(stateSnapshots).toHaveLength(1);
      expect(eventField(stateSnapshots[0], "snapshot")).toEqual({ count: 1 });
    });

    it("AGUISendStateDelta tool result emits STATE_DELTA event", async () => {
      const delta = [{ op: "replace", path: "/count", value: 2 }];
      const agent = createAgent("aisdk", [
        toolCallStreamingStart("tc-delta", "AGUISendStateDelta"),
        toolCallDelta("tc-delta", JSON.stringify({ delta })),
        toolCall("tc-delta", "AGUISendStateDelta"),
        toolResult("tc-delta", "AGUISendStateDelta", { delta }),
        finish(),
      ]);
      const input = createDefaultInput();
      const events = await collectEvents(agent.run(input));

      const stateDeltas = events.filter(
        (e) => e.type === EventType.STATE_DELTA,
      );
      expect(stateDeltas).toHaveLength(1);
      expect(eventField(stateDeltas[0], "delta")).toEqual(delta);
    });

    it("normalizes missing arrays before compaction", async () => {
      const todo = { text: "Buy milk", completed: false };
      const delta = [{ op: "add", path: "/todos/-", value: todo }];
      const agent = createAgent("aisdk", [
        toolCallStreamingStart("tc-delta", "AGUISendStateDelta"),
        toolCall("tc-delta", "AGUISendStateDelta"),
        toolResult("tc-delta", "AGUISendStateDelta", { delta }),
        finish(),
      ]);
      const events = await collectEvents(
        agent.run(createDefaultInput({ state: {} })),
      );
      const stateDelta = events.find(
        (event) => event.type === EventType.STATE_DELTA,
      );

      expect(eventField<unknown>(stateDelta, "delta")).toEqual([
        { op: "add", path: "/todos", value: [] },
        ...delta,
      ]);
      expect(compactEvents(events)).toContainEqual(
        expect.objectContaining({
          type: EventType.STATE_SNAPSHOT,
          snapshot: { todos: [todo] },
        }),
      );
    });

    it("preserves copy, move, and test before later appends", async () => {
      const sourceItem = { id: "source" };
      const movedItem = { id: "moved" };
      const delta = [
        { op: "copy", from: "/source", path: "/copied" },
        { op: "move", from: "/moving", path: "/moved" },
        { op: "test", path: "/copied/0", value: sourceItem },
        { op: "add", path: "/copied/-", value: { id: "copied-append" } },
        { op: "add", path: "/moved/-", value: { id: "moved-append" } },
      ];
      const agent = createAgent("aisdk", [
        toolCallStreamingStart("tc-copy-move", "AGUISendStateDelta"),
        toolCall("tc-copy-move", "AGUISendStateDelta"),
        toolResult("tc-copy-move", "AGUISendStateDelta", { delta }),
        finish(),
      ]);
      const events = await collectEvents(
        agent.run(
          createDefaultInput({
            state: { source: [sourceItem], moving: [movedItem] },
          }),
        ),
      );

      expect(
        eventField<unknown>(
          events.find((event) => event.type === EventType.STATE_DELTA),
          "delta",
        ),
      ).toEqual(delta);
      expect(compactEvents(events)).toContainEqual(
        expect.objectContaining({
          type: EventType.STATE_SNAPSHOT,
          snapshot: {
            source: [sourceItem],
            copied: [sourceItem, { id: "copied-append" }],
            moved: [movedItem, { id: "moved-append" }],
          },
        }),
      );
    });

    it("preserves malformed delta entries for downstream validation", async () => {
      const delta = [null];
      const agent = createAgent("aisdk", [
        toolCallStreamingStart("tc-malformed", "AGUISendStateDelta"),
        toolCall("tc-malformed", "AGUISendStateDelta"),
        toolResult("tc-malformed", "AGUISendStateDelta", { delta }),
        finish(),
      ]);
      const events = await collectEvents(
        agent.run(createDefaultInput({ state: {} })),
      );
      const deltaIdx = events.findIndex(
        (event) => event.type === EventType.STATE_DELTA,
      );
      const resultIdx = events.findIndex(
        (event) => event.type === EventType.TOOL_CALL_RESULT,
      );

      expect(deltaIdx).toBeGreaterThanOrEqual(0);
      expect(deltaIdx).toBeLessThan(resultIdx);
      expect(eventField<unknown>(events[deltaIdx], "delta")).toEqual(delta);
      expect(EventSchemas.safeParse(events[deltaIdx]).success).toBe(false);
    });

    it("state tool result also emits TOOL_CALL_RESULT event", async () => {
      const agent = createAgent("aisdk", [
        toolCallStreamingStart("tc-state2", "AGUISendStateSnapshot"),
        toolCallDelta("tc-state2", "{}"),
        toolCall("tc-state2", "AGUISendStateSnapshot"),
        toolResult("tc-state2", "AGUISendStateSnapshot", {
          snapshot: { x: 1 },
        }),
        finish(),
      ]);
      const input = createDefaultInput();
      const events = await collectEvents(agent.run(input));

      const toolResults = events.filter(
        (e) => e.type === EventType.TOOL_CALL_RESULT,
      );
      expect(toolResults).toHaveLength(1);
      expect(eventField<string>(toolResults[0], "toolCallId")).toBe(
        "tc-state2",
      );
    });

    it("does not emit STATE_SNAPSHOT when snapshot field is undefined", async () => {
      const agent = createAgent("aisdk", [
        toolCallStreamingStart("tc-no-snap", "AGUISendStateSnapshot"),
        toolCallDelta("tc-no-snap", "{}"),
        toolCall("tc-no-snap", "AGUISendStateSnapshot"),
        toolResult("tc-no-snap", "AGUISendStateSnapshot", {
          success: true,
        }),
        finish(),
      ]);
      const input = createDefaultInput();
      const events = await collectEvents(agent.run(input));

      const stateSnapshots = events.filter(
        (e) => e.type === EventType.STATE_SNAPSHOT,
      );
      expect(stateSnapshots).toHaveLength(0);

      // Should still emit the TOOL_CALL_RESULT
      const toolResults = events.filter(
        (e) => e.type === EventType.TOOL_CALL_RESULT,
      );
      expect(toolResults).toHaveLength(1);
    });

    it("does not emit STATE_DELTA when delta field is undefined", async () => {
      const agent = createAgent("aisdk", [
        toolCallStreamingStart("tc-no-delta", "AGUISendStateDelta"),
        toolCallDelta("tc-no-delta", "{}"),
        toolCall("tc-no-delta", "AGUISendStateDelta"),
        toolResult("tc-no-delta", "AGUISendStateDelta", {
          success: true,
        }),
        finish(),
      ]);
      const input = createDefaultInput();
      const events = await collectEvents(agent.run(input));

      const stateDeltas = events.filter(
        (e) => e.type === EventType.STATE_DELTA,
      );
      expect(stateDeltas).toHaveLength(0);
    });
  });

  // ---------------------------------------------------------------------------
  // Tool Result Property Compatibility
  // ---------------------------------------------------------------------------

  describe("Tool Result Property Compatibility", () => {
    it("reads tool result from 'result' property when 'output' is absent", async () => {
      // Simulate older AI SDK that uses "result" instead of "output"
      const agent = createAgent("aisdk", [
        toolCall("tc-compat", "myTool"),
        {
          type: "tool-result",
          toolCallId: "tc-compat",
          toolName: "myTool",
          result: { data: "from-result-prop" },
        },
        finish(),
      ]);
      const input = createDefaultInput();
      const events = await collectEvents(agent.run(input));

      const resultEvents = events.filter(
        (e) => e.type === EventType.TOOL_CALL_RESULT,
      );
      expect(resultEvents).toHaveLength(1);
      expect(
        JSON.parse(eventField<string>(resultEvents[0], "content")),
      ).toEqual({ data: "from-result-prop" });
    });

    it("prefers 'output' over 'result' when both are present", async () => {
      const agent = createAgent("aisdk", [
        toolCall("tc-both", "myTool"),
        {
          type: "tool-result",
          toolCallId: "tc-both",
          toolName: "myTool",
          output: { source: "output" },
          result: { source: "result" },
        },
        finish(),
      ]);
      const input = createDefaultInput();
      const events = await collectEvents(agent.run(input));

      const resultEvents = events.filter(
        (e) => e.type === EventType.TOOL_CALL_RESULT,
      );
      expect(
        JSON.parse(eventField<string>(resultEvents[0], "content")),
      ).toEqual({ source: "output" });
    });
  });

  // ---------------------------------------------------------------------------
  // Error Event Handling
  // ---------------------------------------------------------------------------

  describe("Error Event Handling", () => {
    it("wraps undefined error in a descriptive Error", async () => {
      const agent = createAgent("aisdk", [
        textDelta("before error"),
        { type: "error" }, // no .error property
      ]);
      const input = createDefaultInput();

      const { events, errored } = await collectEventsIncludingErrors(
        agent.run(input),
      );

      expect(errored).toBe(true);
      const errorEvents = events.filter((e) => e.type === EventType.RUN_ERROR);
      expect(errorEvents).toHaveLength(1);
      // Should contain a useful message, not just "undefined"
      expect(eventField<string>(errorEvents[0], "message")).not.toBe(
        "undefined",
      );
      expect(
        eventField<string>(errorEvents[0], "message").length,
      ).toBeGreaterThan(5);
    });

    it("preserves Error instances from error event", async () => {
      const agent = createAgent("aisdk", [
        { type: "error", error: new Error("rate limit exceeded") },
      ]);
      const input = createDefaultInput();

      const { events, errored } = await collectEventsIncludingErrors(
        agent.run(input),
      );

      expect(errored).toBe(true);
      const errorEvents = events.filter((e) => e.type === EventType.RUN_ERROR);
      expect(eventField<string>(errorEvents[0], "message")).toBe(
        "rate limit exceeded",
      );
    });

    it("handles string error from error event", async () => {
      const agent = createAgent("aisdk", [
        { type: "error", message: "auth failed" },
      ]);
      const input = createDefaultInput();

      const { events, errored } = await collectEventsIncludingErrors(
        agent.run(input),
      );

      expect(errored).toBe(true);
      const errorEvents = events.filter((e) => e.type === EventType.RUN_ERROR);
      expect(eventField<string>(errorEvents[0], "message")).toBe("auth failed");
    });
  });

  // ---------------------------------------------------------------------------
  // Edge Cases
  // ---------------------------------------------------------------------------

  describe("Edge Cases", () => {
    it("unknown event types are ignored with one warning per type", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const agent = createAgent("aisdk", [
        { type: "some-unknown-event", data: "hello" },
        textDelta("text after unknown"),
        { type: "some-unknown-event", data: "again" },
        { type: "another-mystery-event" },
        finish(),
      ]);
      const input = createDefaultInput();
      const events = await collectEvents(agent.run(input));

      // No events for unknown types — only RUN_STARTED, TEXT_MESSAGE_CHUNK, RUN_FINISHED
      expectEventSequence(events, [
        EventType.RUN_STARTED,
        EventType.TEXT_MESSAGE_CHUNK,
        EventType.RUN_FINISHED,
      ]);
      expect(warn.mock.calls.map((call) => call[0])).toEqual([
        "[convertAISDKStream] Ignoring unhandled AI SDK stream part: some-unknown-event",
        "[convertAISDKStream] Ignoring unhandled AI SDK stream part: another-mystery-event",
      ]);
      warn.mockRestore();
    });

    it("large text deltas (100k chars) are passed through", async () => {
      const largeText = "x".repeat(100_000);
      const agent = createAgent("aisdk", [textDelta(largeText), finish()]);
      const input = createDefaultInput();
      const events = await collectEvents(agent.run(input));

      expectLifecycleWrapped(events);

      const chunk = events.find(
        (e) => e.type === EventType.TEXT_MESSAGE_CHUNK,
      )!;
      expect(eventField<string>(chunk, "delta")).toBe(largeText);
      expect(eventField<string>(chunk, "delta").length).toBe(100_000);
    });
  });
});
