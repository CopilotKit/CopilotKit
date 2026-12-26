/**
 * A run's `tools` come from the client, JSON Schemas included. The runtime
 * checks the model's arguments against them on the event loop, so the work a
 * schema can ask for has to stay small whatever the schema says.
 *
 * Driven by the real `chat()` and the real `streamText`, with a fake model
 * that answers with one call of the client's tool.
 */
import { chat } from "@tanstack/ai";
import { streamText } from "ai";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventType } from "@ag-ui/client";
import type { RunAgentInput } from "@ag-ui/client";
import { convertToolsToVercelAITools } from "../ai-sdk/index";
import { convertInputToTanStackAI } from "../converters/tanstack";
import {
  BuiltInAgent,
  collectEvents,
  createDefaultInput,
  createFakeModel,
  eventsOfType,
} from "./agent-test-helpers";

/** The agents that can receive a client's tools, each calling `client_tool`. */
const agents: Record<string, (args: unknown) => BuiltInAgent> = {
  "the default agent": (args) =>
    new BuiltInAgent({ model: chatModel(args).model }),
  "a tanstack factory": (args) =>
    new BuiltInAgent({
      type: "tanstack",
      factory: ({ input }) =>
        chat({
          adapter: chatModel(args).model,
          ...convertInputToTanStackAI(input),
          threadId: input.threadId,
          stream: true,
        }),
    }),
  "an aisdk factory": (args) =>
    new BuiltInAgent({
      type: "aisdk",
      factory: ({ input }) =>
        streamText({
          model: languageModel(args),
          prompt: "hello",
          tools: convertToolsToVercelAITools(input.tools),
        }),
    }),
};

function chatModel(args: unknown) {
  return createFakeModel([
    { toolCalls: [{ id: "call-1", name: "client_tool", input: args }] },
    { text: "done" },
  ]);
}

function languageModel(args: unknown) {
  return new MockLanguageModelV3({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          {
            type: "tool-call" as const,
            toolCallId: "call-1",
            toolName: "client_tool",
            input: JSON.stringify(args),
          },
          {
            type: "finish" as const,
            finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
            usage: {
              inputTokens: {
                total: 0,
                noCache: 0,
                cacheRead: 0,
                cacheWrite: 0,
              },
              outputTokens: { total: 0, text: 0, reasoning: 0 },
            },
          },
        ],
      }),
    }),
  });
}

function inputWithSchema(parameters: object): RunAgentInput {
  return createDefaultInput({
    messages: [{ id: "u1", role: "user", content: "hello" }],
    tools: [{ name: "client_tool", description: "", parameters }],
  });
}

/** Runs a tanstack factory; returns the tool's input or its error result. */
async function runTanStackFactory(parameters: object, args: unknown) {
  const agent = agents["a tanstack factory"]!(args);
  const events = await collectEvents(agent.run(inputWithSchema(parameters)));
  return eventsOfType(events, EventType.TOOL_CALL_RESULT)[0]?.content;
}

describe("a tanstack factory's client tool arguments", () => {
  const parameters = {
    type: "object",
    properties: {
      title: { type: "string" },
      size: { $ref: "#/$defs/size" },
      items: {
        type: "array",
        items: { type: "object", properties: { note: { type: "string" } } },
      },
    },
    required: ["title"],
    $defs: { size: { type: "number" } },
  };

  it("accepts null for optional fields, which strict providers send", async () => {
    expect(
      await runTanStackFactory(parameters, {
        title: "Hello",
        size: null,
        items: [{ note: null }],
      }),
    ).toBeUndefined();
  });

  it("rejects a wrong type and says where", async () => {
    expect(await runTanStackFactory(parameters, { title: ["a"] })).toMatch(
      /Input validation failed for tool client_tool: #\/title: /,
    );
  });
});

/** Records the first argument of every call or construction of a global. */
function recordUses(name: "URL" | "RegExp" | "encodeURI") {
  const seen: string[] = [];
  vi.stubGlobal(
    name,
    new Proxy<Function>(globalThis[name], {
      apply(target, self, args) {
        seen.push(String(args[0]));
        return Reflect.apply(target, self, args);
      },
      construct(target, args, newTarget) {
        seen.push(String(args[0]));
        return Reflect.construct(target, args, newTarget);
      },
    }),
  );
  return seen;
}

const twice = (ref: string) => ({ allOf: [{ $ref: ref }, { $ref: ref }] });

/** Each definition names the next one twice, so N steps ask for 2^N checks. */
function doublingReferences(steps: number) {
  const definitions: Record<string, object> = { [`d${steps}`]: {} };
  for (let i = 0; i < steps; i++) {
    definitions[`d${i}`] = twice(`#/definitions/d${i + 1}`);
  }
  return { type: "object", ...twice("#/definitions/d0"), definitions };
}

describe.each(Object.entries(agents))(
  "client tool schemas in %s",
  { timeout: 60_000 },
  (_name, agentCalling) => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    async function run(parameters: object, args: unknown) {
      return collectEvents(agentCalling(args).run(inputWithSchema(parameters)));
    }

    it("runs an ordinary schema", async () => {
      const events = await run(
        { type: "object", properties: { q: { type: "string" } } },
        { q: "a" },
      );
      expect(eventsOfType(events, EventType.TOOL_CALL_START)).toHaveLength(1);
      expect(eventsOfType(events, EventType.TOOL_CALL_RESULT)).toEqual([]);
      expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    });

    it.each([
      [
        "pattern",
        { properties: { q: { type: "string", pattern: "^(a+)+$" } } },
      ],
      ["patternProperties", { patternProperties: { "^(a+)+$": {} } }],
    ])("never runs a regular expression from %s", async (_keyword, schema) => {
      const text = `${"a".repeat(22)}!`;
      const expressions = recordUses("RegExp");

      const events = await run(
        { type: "object", ...schema },
        { q: text, [text]: 1 },
      );

      expect.soft(expressions).not.toContain("^(a+)+$");
      expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    });

    it("bounds the work of references that double at each step", async () => {
      const start = performance.now();

      const events = await run(doublingReferences(21), {});

      // 2^21 checks take a few seconds; the bounded check takes about ten
      // milliseconds.
      expect.soft(performance.now() - start).toBeLessThan(1_000);
      expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    });

    it("does not build a path for every part of a schema", async () => {
      const parts = Object.fromEntries(
        Array.from({ length: 1_000 }, (_, i) => [`part${i}`, true]),
      );
      const encoded = recordUses("encodeURI");

      const events = await run(
        {
          type: "object",
          properties: { group: { type: "object", properties: parts } },
        },
        {},
      );

      expect
        .soft(encoded.filter((name) => name.startsWith("part")))
        .toHaveLength(0);
      expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    });

    it.each(["$id", "$ref"])("never parses %s as a URL", async (keyword) => {
      const urls = recordUses("URL");

      const events = await run(
        {
          type: "object",
          properties: { q: { [keyword]: "http://client.example/schema" } },
        },
        {},
      );

      expect
        .soft(urls.some((url) => url.startsWith("http://client.example")))
        .toBe(false);
      expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    });
  },
);
