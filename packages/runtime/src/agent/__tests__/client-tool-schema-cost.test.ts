/**
 * A run's `tools` come from the client, JSON Schemas included. The runtime
 * checks the model's arguments against them on the event loop, so the work a
 * schema can ask for has to stay small whatever the schema says.
 *
 * Driven by the real `streamText` with a mock LanguageModelV3 that answers
 * with one call of the client's tool.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventType } from "@ag-ui/client";
import { MockLanguageModelV3 } from "ai/test";
import { BuiltInAgent } from "../index";
import { collectEvents, createDefaultInput } from "./agent-test-helpers";

/** Generous: an ordinary run holds the event loop for a few milliseconds. */
const MAX_BLOCKED_MS = 400;

const USAGE = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0, reasoning: 0 },
} as const;

type V3StreamResult = Awaited<ReturnType<MockLanguageModelV3["doStream"]>>;
type V3StreamPart =
  V3StreamResult["stream"] extends ReadableStream<infer P> ? P : never;

function modelCallingTool(args: unknown) {
  return new MockLanguageModelV3({
    doStream: async () => ({
      stream: new ReadableStream<V3StreamPart>({
        start(controller) {
          controller.enqueue({
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "client_tool",
            input: JSON.stringify(args),
          });
          controller.enqueue({
            type: "finish",
            finishReason: { unified: "tool-calls", raw: "tool_calls" },
            usage: USAGE,
          });
          controller.close();
        },
      }),
    }),
  });
}

/** Counts every property read on a schema, at any depth. */
function countingReads(schema: object) {
  const counter = { reads: 0 };
  const wrap = (target: object): object =>
    new Proxy(target, {
      get(object, key, receiver) {
        counter.reads++;
        const value: unknown = Reflect.get(object, key, receiver);
        return typeof value === "object" && value !== null
          ? wrap(value)
          : value;
      },
    });
  return { schema: wrap(schema), counter };
}

/** Records the first argument of every `new URL()` and `new RegExp()`. */
function recordConstructions(name: "URL" | "RegExp") {
  const seen: string[] = [];
  vi.stubGlobal(
    name,
    new Proxy(globalThis[name], {
      construct(target, args, newTarget) {
        seen.push(String(args[0]));
        return Reflect.construct(target, args, newTarget);
      },
    }),
  );
  return seen;
}

/** Runs the agent and reports the longest time the event loop stood still. */
async function runWithClientSchema(parameters: object, args: unknown) {
  let last = performance.now();
  let blockedMs = 0;
  const tick = () => {
    const now = performance.now();
    blockedMs = Math.max(blockedMs, now - last);
    last = now;
  };
  const clock = setInterval(tick, 5);
  try {
    const agent = new BuiltInAgent({ model: modelCallingTool(args) });
    const events = await collectEvents(
      agent.run(
        createDefaultInput({
          messages: [{ id: "u1", role: "user", content: "hello" }],
          tools: [{ name: "client_tool", description: "", parameters }],
        }),
      ),
    );
    tick();
    return { blockedMs, types: events.map((event) => event.type) };
  } finally {
    clearInterval(clock);
  }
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

describe("BuiltInAgent with client tool schemas", { timeout: 30_000 }, () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // First, so module start-up is not counted against the cases below.
  it("runs an ordinary schema", async () => {
    const { types } = await runWithClientSchema(
      { type: "object", properties: { q: { type: "string" } } },
      { q: "a" },
    );
    expect(types).toContain(EventType.TOOL_CALL_START);
    expect(types.at(-1)).toBe(EventType.RUN_FINISHED);
  });

  it.each([
    ["pattern", { properties: { q: { type: "string", pattern: "^(a+)+$" } } }],
    ["patternProperties", { patternProperties: { "^(a+)+$": {} } }],
  ])("never runs a regular expression from %s", async (_name, schema) => {
    const text = `${"a".repeat(26)}!`;
    const expressions = recordConstructions("RegExp");

    const { blockedMs, types } = await runWithClientSchema(
      { type: "object", ...schema },
      { q: text, [text]: 1 },
    );

    expect.soft(expressions).not.toContain("^(a+)+$");
    expect.soft(blockedMs).toBeLessThan(MAX_BLOCKED_MS);
    expect(types.at(-1)).toBe(EventType.RUN_FINISHED);
  });

  it("bounds the work of references that double at each step", async () => {
    const { schema, counter } = countingReads(doublingReferences(18));

    const { blockedMs, types } = await runWithClientSchema(schema, {});

    // 2^18 checks read the schema several million times.
    expect.soft(counter.reads).toBeLessThan(2_000_000);
    expect.soft(blockedMs).toBeLessThan(2_000);
    expect(types.at(-1)).toBe(EventType.RUN_FINISHED);
  });

  it("does not build a path for every part under a long name", async () => {
    const parts = Object.fromEntries(
      Array.from({ length: 1_000 }, (_, i) => [`k${i}`, true]),
    );

    const { blockedMs, types } = await runWithClientSchema(
      {
        type: "object",
        properties: {
          ["n".repeat(80_000)]: { type: "object", properties: parts },
        },
      },
      {},
    );

    expect.soft(blockedMs).toBeLessThan(MAX_BLOCKED_MS);
    expect(types.at(-1)).toBe(EventType.RUN_FINISHED);
  });

  it.each(["$id", "$ref"])("never parses %s as a URL", async (keyword) => {
    // The check does not need these addresses, so it should not parse them.
    const address = `http://a${"\u0301\u0323".repeat(70_000)}/`;
    const urls = recordConstructions("URL");

    const { blockedMs, types } = await runWithClientSchema(
      { type: "object", properties: { q: { [keyword]: address } } },
      {},
    );

    expect
      .soft(urls.some((url) => url.startsWith("http://a\u0301")))
      .toBe(false);
    expect.soft(blockedMs).toBeLessThan(MAX_BLOCKED_MS);
    expect(types.at(-1)).toBe(EventType.RUN_FINISHED);
  });
});
