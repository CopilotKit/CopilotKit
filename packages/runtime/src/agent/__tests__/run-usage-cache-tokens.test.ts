/**
 * Prompt-cache token counts reach AG-UI run usage on every path that emits it.
 *
 * AG-UI's TokenUsage (@ag-ui/core 1.0) carries cache reads as
 * `cachedInputTokens` and cache writes as `cacheWriteInputTokens`, both parts of
 * `inputTokens`, on RUN_FINISHED and on RUN_ERROR. A consumer that prices a run
 * needs the write count on its own: providers bill a cache write above plain
 * input, and an absent count must stay absent rather than read as zero.
 *
 * The AI SDK cases drive the real `streamText` and the real Anthropic provider
 * against aimock, which answers with Anthropic's own usage fields
 * (`cache_creation_input_tokens`, `cache_read_input_tokens`). No real model is
 * called.
 */
import { createAnthropic } from "@ai-sdk/anthropic";
import { LLMock } from "@copilotkit/aimock";
import { EventType } from "@ag-ui/client";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import { jsonSchema, streamText, stepCountIs, tool } from "ai";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { z } from "zod";
import { BuiltInAgent, defineTool } from "../index";
import {
  collectEventsIncludingErrors,
  createDefaultInput,
} from "./agent-test-helpers";

const MODEL_ID = "claude-sonnet-4-5";

/** Step one: the model writes the prompt to the cache and calls a tool. */
const STEP_ONE_USAGE = {
  input_tokens: 10,
  output_tokens: 5,
  cache_creation_input_tokens: 2000,
  cache_read_input_tokens: 0,
};

/** Step two: the model reads that prefix back and writes the new turn. */
const STEP_TWO_USAGE = {
  input_tokens: 15,
  output_tokens: 7,
  cache_creation_input_tokens: 300,
  cache_read_input_tokens: 2000,
};

/** AG-UI accounting: inputTokens includes both cache counts. */
const BOTH_STEPS = {
  inputTokens: 10 + 2000 + 0 + (15 + 300 + 2000),
  outputTokens: 5 + 7,
  totalTokens: 10 + 2000 + 0 + (15 + 300 + 2000) + 5 + 7,
  cachedInputTokens: 2000,
  cacheWriteInputTokens: 2000 + 300,
};

const STEP_ONE_ONLY = {
  inputTokens: 10 + 2000,
  outputTokens: 5,
  totalTokens: 10 + 2000 + 5,
  cachedInputTokens: 0,
  cacheWriteInputTokens: 2000,
};

let llm: LLMock;

beforeEach(async () => {
  llm = new LLMock({ port: 0 });
  await llm.start();
});

afterEach(async () => {
  await llm.stop();
});

function anthropicModel() {
  return createAnthropic({ baseURL: `${llm.url}/v1`, apiKey: "test-key" })(
    MODEL_ID,
  );
}

function scriptToolTurn() {
  llm.on(
    { userMessage: "weather", hasToolResult: false },
    {
      toolCalls: [
        { id: "toolu_1", name: "get_weather", arguments: '{"city":"Paris"}' },
      ],
      usage: STEP_ONE_USAGE,
    },
  );
}

function input(): RunAgentInput {
  return createDefaultInput({
    messages: [{ id: "u1", role: "user", content: "weather in Paris?" }],
  });
}

function terminal(events: BaseEvent[], type: EventType) {
  const matches = events.filter((event) => event.type === type);
  expect(matches).toHaveLength(1);
  return matches[0] as BaseEvent & { usage?: Record<string, unknown>[] };
}

const getWeather = defineTool({
  name: "get_weather",
  description: "Get the weather for a city",
  parameters: z.object({ city: z.string() }),
  execute: async () => "Sunny, 21C",
});

describe("AI SDK runs on Anthropic", () => {
  test("RUN_FINISHED sums cache reads and writes across steps", async () => {
    scriptToolTurn();
    llm.on(
      { hasToolResult: true },
      { content: "It is sunny in Paris.", usage: STEP_TWO_USAGE },
    );
    const agent = new BuiltInAgent({
      model: anthropicModel(),
      maxSteps: 5,
      tools: [getWeather],
    });

    const { events } = await collectEventsIncludingErrors(agent.run(input()));

    const finished = terminal(events, EventType.RUN_FINISHED);
    expect(finished.usage).toEqual([
      { provider: "anthropic.messages", model: MODEL_ID, ...BOTH_STEPS },
    ]);
  });

  test("RUN_ERROR carries the usage of the steps that finished before the failure", async () => {
    scriptToolTurn();
    llm.on(
      { hasToolResult: true },
      {
        error: { message: "prompt is too long", type: "invalid_request_error" },
        status: 400,
      },
    );
    const agent = new BuiltInAgent({
      model: anthropicModel(),
      maxSteps: 5,
      tools: [getWeather],
    });

    const { events } = await collectEventsIncludingErrors(agent.run(input()));

    const error = terminal(events, EventType.RUN_ERROR);
    expect(error.usage).toEqual([
      { provider: "anthropic.messages", model: MODEL_ID, ...STEP_ONE_ONLY },
    ]);
  });

  test("AI SDK factory runs carry cache writes on RUN_FINISHED", async () => {
    scriptToolTurn();
    llm.on(
      { hasToolResult: true },
      { content: "It is sunny in Paris.", usage: STEP_TWO_USAGE },
    );
    const agent = new BuiltInAgent({
      type: "aisdk",
      factory: () =>
        streamText({
          model: anthropicModel(),
          prompt: "weather in Paris?",
          stopWhen: stepCountIs(5),
          tools: {
            get_weather: tool({
              description: "Get the weather for a city",
              inputSchema: jsonSchema<{ city: string }>({
                type: "object",
                properties: { city: { type: "string" } },
                required: ["city"],
              }),
              execute: async () => "Sunny, 21C",
            }),
          },
        }),
    });

    const { events } = await collectEventsIncludingErrors(agent.run(input()));

    const finished = terminal(events, EventType.RUN_FINISHED);
    expect(finished.usage).toEqual([BOTH_STEPS]);
  });
});

describe("TanStack runs", () => {
  test("native usage sums cache writes across turns and keeps an unreported count absent", async () => {
    const agent = new BuiltInAgent({
      type: "tanstack",
      factory: () =>
        (async function* () {
          yield {
            type: "RUN_FINISHED",
            model: MODEL_ID,
            finishReason: "tool_calls",
            usage: {
              promptTokens: 2010,
              completionTokens: 5,
              totalTokens: 2015,
              promptTokensDetails: { cachedTokens: 0, cacheWriteTokens: 2000 },
            },
          };
          yield {
            type: "RUN_FINISHED",
            model: MODEL_ID,
            finishReason: "stop",
            usage: {
              promptTokens: 2315,
              completionTokens: 7,
              totalTokens: 2322,
              promptTokensDetails: {
                cachedTokens: 2000,
                cacheWriteTokens: 300,
              },
            },
          };
          yield {
            type: "RUN_FINISHED",
            model: "gpt-5-mini",
            finishReason: "stop",
            usage: {
              promptTokens: 40,
              completionTokens: 2,
              totalTokens: 42,
              promptTokensDetails: { cachedTokens: 32 },
            },
          };
        })(),
    });

    const { events } = await collectEventsIncludingErrors(agent.run(input()));

    const finished = terminal(events, EventType.RUN_FINISHED);
    expect(finished.usage).toEqual([
      { model: MODEL_ID, ...BOTH_STEPS },
      {
        model: "gpt-5-mini",
        inputTokens: 40,
        outputTokens: 2,
        totalTokens: 42,
        cachedInputTokens: 32,
      },
    ]);
    // On the wire, a count the provider never reported is absent, not zero.
    const onTheWire = JSON.parse(JSON.stringify(finished.usage));
    expect(Object.keys(onTheWire[1])).not.toContain("cacheWriteInputTokens");
  });

  test("a TanStack RUN_ERROR keeps the usage accrued before it", async () => {
    const agent = new BuiltInAgent({
      type: "tanstack",
      factory: () =>
        (async function* () {
          yield {
            type: "RUN_FINISHED",
            model: MODEL_ID,
            usage: [
              {
                inputTokens: 2010,
                outputTokens: 5,
                totalTokens: 2015,
                cachedInputTokens: 0,
                cacheWriteInputTokens: 2000,
              },
            ],
          };
          yield { type: "RUN_ERROR", message: "provider overloaded" };
        })(),
    });

    const { events } = await collectEventsIncludingErrors(agent.run(input()));

    const error = terminal(events, EventType.RUN_ERROR);
    expect(error.usage).toEqual([{ model: MODEL_ID, ...STEP_ONE_ONLY }]);
  });
});

describe("stock AG-UI agents behind a custom factory", () => {
  test("RUN_FINISHED passes cache writes through, summed across inner runs", async () => {
    const agent = new BuiltInAgent({
      type: "custom",
      factory: () =>
        (async function* () {
          yield {
            type: EventType.RUN_FINISHED,
            threadId: "inner",
            runId: "inner-1",
            usage: [
              {
                provider: "anthropic",
                model: MODEL_ID,
                inputTokens: 2010,
                outputTokens: 5,
                totalTokens: 2015,
                cachedInputTokens: 0,
                cacheWriteInputTokens: 2000,
              },
            ],
          };
          yield {
            type: EventType.RUN_FINISHED,
            threadId: "inner",
            runId: "inner-2",
            usage: [
              {
                provider: "anthropic",
                model: MODEL_ID,
                inputTokens: 2315,
                outputTokens: 7,
                totalTokens: 2322,
                cachedInputTokens: 2000,
                cacheWriteInputTokens: 300,
              },
              {
                provider: "openai",
                model: "gpt-5-mini",
                inputTokens: 40,
                outputTokens: 2,
                totalTokens: 42,
              },
            ],
          };
        })(),
    });

    const { events } = await collectEventsIncludingErrors(agent.run(input()));

    const finished = terminal(events, EventType.RUN_FINISHED);
    expect(finished.usage).toEqual([
      { provider: "anthropic", model: MODEL_ID, ...BOTH_STEPS },
      {
        provider: "openai",
        model: "gpt-5-mini",
        inputTokens: 40,
        outputTokens: 2,
        totalTokens: 42,
      },
    ]);
    const onTheWire = JSON.parse(JSON.stringify(finished.usage));
    expect(Object.keys(onTheWire[1])).not.toContain("cacheWriteInputTokens");
  });

  test("a factory that fails after an inner run reports that run's usage on RUN_ERROR", async () => {
    const agent = new BuiltInAgent({
      type: "custom",
      factory: () =>
        (async function* () {
          yield {
            type: EventType.RUN_FINISHED,
            threadId: "inner",
            runId: "inner-1",
            usage: [
              {
                provider: "anthropic",
                model: MODEL_ID,
                inputTokens: 2010,
                outputTokens: 5,
                totalTokens: 2015,
                cachedInputTokens: 0,
                cacheWriteInputTokens: 2000,
              },
            ],
          };
          throw new Error("connection reset");
        })(),
    });

    const { events } = await collectEventsIncludingErrors(agent.run(input()));

    const error = terminal(events, EventType.RUN_ERROR);
    expect(error.usage).toEqual([
      { provider: "anthropic", model: MODEL_ID, ...STEP_ONE_ONLY },
    ]);
  });
});
