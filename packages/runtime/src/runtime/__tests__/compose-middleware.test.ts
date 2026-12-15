import { AbstractAgent, EventType } from "@ag-ui/client";
import type {
  BaseEvent,
  RunAgentInput,
  ToolCallResultEvent,
} from "@ag-ui/client";
import { firstValueFrom, from, toArray } from "rxjs";
import type { Observable } from "rxjs";
import { describe, expect, it } from "vitest";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ComposeMiddleware } from "../generative-ui";
import type { ComposeMiddlewareOptions } from "../generative-ui";
import { uiProps } from "./helpers/standard-ui-agent";

const API_KEY = "secret-key-1";

/** One `tools/call` that the fake Compose got. */
interface ComposeCall {
  headers: Headers;
  arguments: unknown;
}

/** What the fake Compose answers to a `compose` call. */
type ComposeAnswer = CallToolResult | Response;

/**
 * A Compose MCP server in memory. Its fetch goes to a stateless MCP
 * transport, so no network is used.
 */
function fakeCompose(answer: (call: ComposeCall) => ComposeAnswer) {
  const calls: ComposeCall[] = [];
  const fetch = async (url: string | URL, init?: RequestInit) => {
    const request = new Request(url, init);
    const body: unknown = init?.body
      ? JSON.parse(await request.clone().text())
      : undefined;
    const isToolCall =
      typeof body === "object" &&
      body !== null &&
      "method" in body &&
      body.method === "tools/call";
    let httpAnswer: Response | undefined;
    const server = new Server(
      { name: "fake-compose", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
    server.setRequestHandler(CallToolRequestSchema, (callRequest) => {
      const call = {
        headers: request.headers,
        arguments: callRequest.params.arguments,
      };
      calls.push(call);
      const result = answer(call);
      if (result instanceof Response) {
        httpAnswer = result;
        return { content: [] };
      }
      return result;
    });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    if (isToolCall) {
      const response = await transport.handleRequest(request);
      return httpAnswer ?? response;
    }
    return transport.handleRequest(request);
  };
  return { fetch, calls };
}

/** A Compose answer with one ProductCard surface and a stored generation. */
function surfaceAnswer(): CallToolResult {
  const structuredContent = {
    surfaceId: "surface-1",
    catalogId: "shop",
    operations: [
      {
        version: "1.0",
        createSurface: {
          surfaceId: "surface-1",
          catalogId: "shop",
          components: [{ id: "root", component: "ProductCard", name: "Lamp" }],
        },
      },
    ],
    generation: {
      id: "gen-1",
      report: { token: "report-token", url: "https://compose.test/r/gen-1" },
    },
  };
  return {
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
    structuredContent,
  };
}

/** The events of a run that calls one tool and finishes. */
function callRound(
  input: RunAgentInput,
  call: { id: string; name: string; args: string },
): BaseEvent[] {
  return [
    {
      type: EventType.RUN_STARTED,
      threadId: input.threadId,
      runId: input.runId,
    },
    {
      type: EventType.TOOL_CALL_START,
      toolCallId: call.id,
      toolCallName: call.name,
      parentMessageId: `msg-${call.id}`,
    },
    { type: EventType.TOOL_CALL_ARGS, toolCallId: call.id, delta: call.args },
    { type: EventType.TOOL_CALL_END, toolCallId: call.id },
    {
      type: EventType.RUN_FINISHED,
      threadId: input.threadId,
      runId: input.runId,
    },
  ];
}

/** The events of a run that writes one text message and finishes. */
function textRound(input: RunAgentInput, text: string): BaseEvent[] {
  return [
    {
      type: EventType.RUN_STARTED,
      threadId: input.threadId,
      runId: input.runId,
    },
    {
      type: EventType.TEXT_MESSAGE_START,
      messageId: `text-${input.runId}`,
      role: "assistant",
    },
    {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: `text-${input.runId}`,
      delta: text,
    },
    { type: EventType.TEXT_MESSAGE_END, messageId: `text-${input.runId}` },
    {
      type: EventType.RUN_FINISHED,
      threadId: input.threadId,
      runId: input.runId,
    },
  ];
}

type Round = (input: RunAgentInput, round: number) => BaseEvent[];

/** An agent that runs one script for each round and records each input. */
class RoundsAgent extends AbstractAgent {
  readonly inputs: RunAgentInput[] = [];
  constructor(private readonly round: Round) {
    super();
  }
  run(input: RunAgentInput): Observable<BaseEvent> {
    this.inputs.push(input);
    return from(this.round(input, this.inputs.length));
  }
}

const composeArgs = JSON.stringify({
  intent: "A product card for the lamp",
  data: { name: "Lamp" },
});

/** Round 1 calls compose_ui, later rounds answer with text. */
const composeThenText: Round = (input, round) =>
  round === 1
    ? callRound(input, { id: "call-1", name: "compose_ui", args: composeArgs })
    : textRound(input, "Here is the lamp.");

async function run(
  round: Round,
  options: {
    answer?: (call: ComposeCall) => ComposeAnswer;
    forwardedProps?: Record<string, unknown>;
    user?: ComposeMiddlewareOptions["user"];
  } = {},
) {
  const compose = fakeCompose(options.answer ?? surfaceAnswer);
  const agent = new RoundsAgent(round);
  const middleware = new ComposeMiddleware({
    url: "https://compose.test/",
    apiKey: API_KEY,
    fetch: compose.fetch,
    ...(options.user ? { user: options.user } : {}),
  });
  const input: RunAgentInput = {
    threadId: "thread-1",
    runId: "run-1",
    state: {},
    messages: [],
    tools: [],
    context: [],
    forwardedProps: options.forwardedProps ?? uiProps(),
  };
  const output = await firstValueFrom(
    middleware.run(input, agent).pipe(toArray()),
  );
  return { output, agent, calls: compose.calls };
}

function toolResults(output: BaseEvent[]) {
  return output.filter(
    (event): event is ToolCallResultEvent =>
      event.type === EventType.TOOL_CALL_RESULT,
  );
}

function typesOf(output: BaseEvent[]) {
  return output.map((event) => event.type);
}

describe("ComposeMiddleware", () => {
  it("adds no compose_ui tool and calls no Compose when the client sent no catalog", async () => {
    const { agent, calls, output } = await run(composeThenText, {
      forwardedProps: {},
    });

    expect(agent.inputs).toHaveLength(1);
    expect(agent.inputs[0]?.tools).toEqual([]);
    expect(calls).toEqual([]);
    expect(toolResults(output)).toEqual([]);
  });

  it("adds compose_ui, sends the intent, data and catalog, and returns a standard-ui result", async () => {
    const { agent, calls, output } = await run(composeThenText);

    const tool = agent.inputs[0]?.tools.find((t) => t.name === "compose_ui");
    expect(tool?.parameters).toMatchObject({ required: ["intent"] });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.arguments).toMatchObject({
      intent: "A product card for the lamp",
      data: { name: "Lamp" },
      catalog: {
        manifest: {
          catalogId: "shop",
          components: { ProductCard: { description: "A product" } },
        },
      },
    });
    const [result] = toolResults(output);
    expect(result?.toolCallId).toBe("call-1");
    const content = result?.content;
    expect(typeof content).toBe("string");
    expect(JSON.parse(typeof content === "string" ? content : "")).toEqual({
      "standard-ui": [
        expect.objectContaining({
          type: "surface.create",
          surfaceId: "surface-1",
          document: expect.objectContaining({
            components: expect.objectContaining({
              root: expect.objectContaining({
                type: "ProductCard",
                props: { name: "Lamp" },
              }),
            }),
          }),
        }),
      ],
      compose: {
        generationId: "gen-1",
        surfaceId: "surface-1",
        report: { token: "report-token", url: "https://compose.test/r/gen-1" },
      },
    });
  });

  it("sends the key, the thread, run, tool call and user ids as headers", async () => {
    const { calls } = await run(composeThenText, { user: { id: "user-1" } });

    const headers = calls[0]?.headers;
    expect(headers?.get("authorization")).toBe(`Bearer ${API_KEY}`);
    expect(headers?.get("x-compose-session-id")).toBe("thread-1");
    expect(headers?.get("x-compose-thread-id")).toBe("thread-1");
    expect(headers?.get("x-compose-run-id")).toBe("run-1");
    expect(headers?.get("x-compose-tool-call-id")).toBe("call-1");
    expect(headers?.get("x-compose-user-id")).toBe("user-1");
  });

  it("sends no user header when the user is not known", async () => {
    const { calls } = await run(composeThenText);

    expect(calls[0]?.headers.get("x-compose-user-id")).toBeNull();
  });

  it("runs the agent again with the result, and the client sees one run", async () => {
    const { agent, output } = await run(composeThenText);

    expect(agent.inputs).toHaveLength(2);
    const second = agent.inputs[1];
    expect(second?.runId).not.toBe("run-1");
    expect(second?.messages).toContainEqual(
      expect.objectContaining({ role: "tool", toolCallId: "call-1" }),
    );
    expect(typesOf(output)).toEqual([
      EventType.RUN_STARTED,
      EventType.TOOL_CALL_START,
      EventType.TOOL_CALL_ARGS,
      EventType.TOOL_CALL_END,
      EventType.TOOL_CALL_RESULT,
      EventType.TEXT_MESSAGE_START,
      EventType.TEXT_MESSAGE_CONTENT,
      EventType.TEXT_MESSAGE_END,
      EventType.RUN_FINISHED,
    ]);
  });

  it("gives the model the Compose error of a failed tool call", async () => {
    const { agent, output } = await run(composeThenText, {
      answer: () => ({
        content: [{ type: "text", text: "Unknown catalog: shop" }],
        isError: true,
      }),
    });

    expect(toolResults(output).map((r) => r.content)).toEqual([
      "compose_ui failed: Unknown catalog: shop",
    ]);
    expect(agent.inputs).toHaveLength(2);
  });

  it("gives the model a short error with no API key when Compose refuses the request", async () => {
    const { output } = await run(composeThenText, {
      answer: () => new Response(`bad key ${API_KEY}`, { status: 401 }),
    });

    const [result] = toolResults(output);
    expect(result?.content).toMatch(/^compose_ui failed: /);
    expect(result?.content).toContain("401");
    expect(result?.content).not.toContain(API_KEY);
  });

  it("answers a call with no intent without calling Compose", async () => {
    const { calls, output } = await run((input, round) =>
      round === 1
        ? callRound(input, { id: "call-1", name: "compose_ui", args: "{}" })
        : textRound(input, "Sorry."),
    );

    expect(calls).toEqual([]);
    expect(toolResults(output).map((r) => r.content)).toEqual([
      'compose_ui failed: The arguments must be JSON with a non-empty "intent" string.',
    ]);
  });

  it("ends the run without a second round when a frontend tool call is still open", async () => {
    const { agent, output } = await run((input) => [
      ...callRound(input, {
        id: "call-1",
        name: "compose_ui",
        args: composeArgs,
      }).slice(0, -1),
      ...callRound(input, {
        id: "call-2",
        name: "pick_date",
        args: "{}",
      }).slice(1),
    ]);

    expect(agent.inputs).toHaveLength(1);
    expect(toolResults(output).map((r) => r.toolCallId)).toEqual(["call-1"]);
    expect(typesOf(output).at(-1)).toBe(EventType.RUN_FINISHED);
  });

  it("stops after 10 rounds when the model keeps calling compose_ui", async () => {
    const { agent, calls } = await run((input, round) =>
      callRound(input, {
        id: `call-${round}`,
        name: "compose_ui",
        args: composeArgs,
      }),
    );

    expect(calls).toHaveLength(10);
    expect(agent.inputs).toHaveLength(11);
  });
});
