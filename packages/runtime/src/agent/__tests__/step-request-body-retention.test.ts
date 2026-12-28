/**
 * BuiltInAgent runs one `streamText` call per run with a multi-step tool loop.
 * Each step's `start-step` part carries the step's request body (the whole
 * conversation sent to the model), and AI SDK keeps every part of the run in
 * an unread tee branch until the run ends. Unless the request bodies are
 * dropped, a run of N steps holds N copies of the conversation in memory.
 *
 * Driven by the REAL `streamText` with a mock LanguageModelV3: the model
 * calls a server-side tool on every step, so the run keeps looping. On the
 * last step, still inside the run, it forces a full GC and counts how many of
 * the earlier steps' request bodies are still alive.
 */
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, it, expect } from "vitest";
import { EventType } from "@ag-ui/client";
import type { RunAgentInput } from "@ag-ui/client";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import { BuiltInAgent, defineTool } from "../index";
import { collectEvents, createDefaultInput } from "./agent-test-helpers";

setFlagsFromString("--expose-gc");
const forceGC = runInNewContext("gc") as () => void;

const STEPS = 30;

const USAGE = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0, reasoning: 0 },
} as const;

type V3StreamResult = Awaited<ReturnType<MockLanguageModelV3["doStream"]>>;
type V3StreamPart =
  V3StreamResult["stream"] extends ReadableStream<infer P> ? P : never;

/** Stands in for a long conversation: a body big enough to matter. */
function largeRequestBody(step: number) {
  return {
    model: "test-model",
    input: Array.from({ length: 500 }, (_, i) => ({
      role: "user",
      content: `step ${step} message ${i} ${"x".repeat(200)}`,
    })),
  };
}

function streamOf(parts: V3StreamPart[]): ReadableStream<V3StreamPart> {
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    },
  });
}

describe("BuiltInAgent step request bodies", () => {
  it("does not keep earlier steps' request bodies alive during a long run", async () => {
    const bodies: WeakRef<object>[] = [];
    let aliveAtLastStep: number | undefined;

    const model = new MockLanguageModelV3({
      doStream: async () => {
        const step = bodies.length;

        if (step === STEPS - 1) {
          // Let the previous steps' jobs finish, then collect garbage and see
          // which of their request bodies survived.
          await new Promise((resolve) => setTimeout(resolve, 0));
          forceGC();
          aliveAtLastStep = bodies.filter(
            (ref) => ref.deref() !== undefined,
          ).length;
        }

        const body = largeRequestBody(step);
        bodies.push(new WeakRef(body));

        const parts: V3StreamPart[] =
          step < STEPS - 1
            ? [
                {
                  type: "tool-call",
                  toolCallId: `tc-${step}`,
                  toolName: "lookup",
                  input: JSON.stringify({ step }),
                },
                {
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw: "tool_calls" },
                  usage: USAGE,
                },
              ]
            : [
                { type: "text-start", id: "t-final" },
                { type: "text-delta", id: "t-final", delta: "done" },
                { type: "text-end", id: "t-final" },
                {
                  type: "finish",
                  finishReason: { unified: "stop", raw: "stop" },
                  usage: USAGE,
                },
              ];

        return { stream: streamOf(parts), request: { body } };
      },
    });

    const agent = new BuiltInAgent({
      model,
      maxSteps: STEPS + 5,
      tools: [
        defineTool({
          name: "lookup",
          description: "Look something up",
          parameters: z.object({ step: z.number() }),
          execute: async () => "ok",
        }),
      ],
    });

    const events = await collectEvents(
      agent.run(
        createDefaultInput({
          messages: [
            { id: "u1", role: "user", content: "Keep going" },
          ] as RunAgentInput["messages"],
        }),
      ),
    );

    expect(events.at(-1)?.type).toBe(EventType.RUN_FINISHED);
    expect(bodies).toHaveLength(STEPS);
    expect(aliveAtLastStep).toBe(0);
  });
});
