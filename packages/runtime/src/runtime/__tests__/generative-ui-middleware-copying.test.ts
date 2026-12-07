import { AbstractAgent, EventType } from "@ag-ui/client";
import type { BaseEvent, Middleware, RunAgentInput } from "@ag-ui/client";
import { firstValueFrom, from, toArray } from "rxjs";
import type { Observable } from "rxjs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CopilotKitUIEnvelope } from "@copilotkit/shared";
import { GenerativeUIMiddleware } from "../generative-ui";
import { OpenGenerativeUIMiddleware } from "../event-transforms/open-generative-ui-middleware";

/**
 * The runtime puts both generative UI middlewares on every agent it runs, so
 * every event of every turn passes through them. A long turn streams
 * thousands of events over a conversation that grows with every tool result.
 * AG-UI's `runNextWithState` copies that whole conversation for each event,
 * so a middleware that takes it copies the turn's history hundreds of times a
 * step: about 2 GB for the turn below. These tests hold the copying to a
 * small multiple of what the turn read.
 */

const STEPS = 60;
const RESULT_CHARS = 20_000;
const TEXT_DELTAS = 40;

class ScriptedAgent extends AbstractAgent {
  lastInput?: RunAgentInput;
  constructor(private readonly script: BaseEvent[]) {
    super();
  }
  run(input: RunAgentInput): Observable<BaseEvent> {
    this.lastInput = input;
    return from(this.script);
  }
}

/** A turn of STEPS steps: streamed words, a tool call, a large result. */
function longTurn(): { events: BaseEvent[]; charsRead: number } {
  const events: BaseEvent[] = [
    { type: EventType.RUN_STARTED, threadId: "t1", runId: "r1" } as BaseEvent,
  ];
  let charsRead = 0;
  for (let step = 0; step < STEPS; step++) {
    const messageId = `msg-${step}`;
    const toolCallId = `call-${step}`;
    events.push({
      type: EventType.TEXT_MESSAGE_START,
      messageId,
      role: "assistant",
    } as BaseEvent);
    for (let i = 0; i < TEXT_DELTAS; i++) {
      const delta = "word ";
      charsRead += delta.length;
      events.push({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta,
      } as BaseEvent);
    }
    events.push({ type: EventType.TEXT_MESSAGE_END, messageId } as BaseEvent);
    events.push({
      type: EventType.TOOL_CALL_START,
      toolCallId,
      toolCallName: "search",
      parentMessageId: messageId,
    } as BaseEvent);
    for (const delta of ['{"query":', `"step ${step}"`, "}"]) {
      charsRead += delta.length;
      events.push({
        type: EventType.TOOL_CALL_ARGS,
        toolCallId,
        delta,
      } as BaseEvent);
    }
    events.push({ type: EventType.TOOL_CALL_END, toolCallId } as BaseEvent);
    const content = "x".repeat(RESULT_CHARS);
    charsRead += content.length;
    events.push({
      type: EventType.TOOL_CALL_RESULT,
      messageId: `result-${step}`,
      toolCallId,
      content,
    } as BaseEvent);
  }
  events.push({
    type: EventType.RUN_FINISHED,
    threadId: "t1",
    runId: "r1",
  } as BaseEvent);
  return { events, charsRead };
}

/** The characters of every string in a value, the part of a copy that grows. */
function charsIn(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (Array.isArray(value)) {
    let total = 0;
    for (const item of value) total += charsIn(item);
    return total;
  }
  if (typeof value === "object" && value !== null) {
    let total = 0;
    for (const item of Object.values(value)) total += charsIn(item);
    return total;
  }
  return 0;
}

/** A generative UI envelope with the "tool" transport, so the run is handled. */
const envelope: CopilotKitUIEnvelope = {
  "1.0": {
    supportedCatalogIds: ["shop"],
    inlineCatalogs: [
      {
        catalogId: "shop",
        protocolVersion: "1.0",
        components: {
          ProductCard: {
            props: { type: "object", properties: {} },
          },
        },
        functions: {},
      },
    ],
  },
  metadata: {
    extensions: {
      copilotkit_format: 3,
      copilotkit_transport: "tool",
      copilotkit_targets: [{ id: "chat", kind: "chat" }],
      copilotkit_surfaces: {},
      copilotkit_contextSent: false,
    },
  },
};

let copiedChars = 0;
let copies = 0;
const realStructuredClone = globalThis.structuredClone;

beforeEach(() => {
  copiedChars = 0;
  copies = 0;
  globalThis.structuredClone = ((value: unknown, options?: unknown) => {
    copies++;
    copiedChars += charsIn(value);
    return realStructuredClone(
      value,
      options as Parameters<typeof structuredClone>[1],
    );
  }) as typeof structuredClone;
});

afterEach(() => {
  globalThis.structuredClone = realStructuredClone;
});

async function runLongTurn(middleware: Middleware) {
  const { events, charsRead } = longTurn();
  const agent = new ScriptedAgent(events);
  const input: RunAgentInput = {
    threadId: "t1",
    runId: "r1",
    state: {},
    messages: [],
    tools: [],
    context: [],
    forwardedProps: { copilotkit: { ui: envelope } },
  };
  const output = await firstValueFrom(
    middleware.run(input, agent).pipe(toArray()),
  );
  return { output, events, charsRead, agentInput: agent.lastInput! };
}

describe("the generative UI middlewares on a long turn", () => {
  it("GenerativeUIMiddleware copies a small multiple of what the turn read", async () => {
    const { output, events, charsRead, agentInput } = await runLongTurn(
      new GenerativeUIMiddleware(),
    );
    // The middleware handled the run: it gave the agent the render_ui tool.
    expect(agentInput.tools.map((t) => t.name)).toEqual(["render_ui"]);
    // Every event passes through, in order: no render_ui call to answer.
    expect(output).toEqual(events);
    expect(
      copiedChars,
      `${copies} copies of ${copiedChars} characters for ${charsRead} read`,
    ).toBeLessThan(8 * charsRead);
  }, 60_000);

  it("OpenGenerativeUIMiddleware copies a small multiple of what the turn read", async () => {
    const { output, events, charsRead } = await runLongTurn(
      new OpenGenerativeUIMiddleware(),
    );
    expect(output).toEqual(events);
    expect(
      copiedChars,
      `${copies} copies of ${copiedChars} characters for ${charsRead} read`,
    ).toBeLessThan(8 * charsRead);
  }, 60_000);
});
