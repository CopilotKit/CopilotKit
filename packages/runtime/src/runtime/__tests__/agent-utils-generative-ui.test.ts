import { AbstractAgent, EventType } from "@ag-ui/client";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import { RENDER_A2UI_TOOL_NAME } from "@ag-ui/a2ui-middleware";
import { from } from "rxjs";
import type { Observable } from "rxjs";
import { afterEach, describe, expect, expectTypeOf, test, vi } from "vitest";
import { GENERATIVE_UI_RENDER_TOOL } from "@copilotkit/shared";
import type { CopilotKitUIEnvelope } from "@copilotkit/shared";
import { CopilotKitRuntime } from "../core/runtime";
import type {
  CopilotKitRuntimeOptions,
  CopilotKitSseRuntimeOptions,
  IdentifyUserCallback,
} from "../core/runtime";
import { CopilotKitIntelligence } from "../intelligence-platform/client";
import {
  attachCompose,
  configureAgentForRequest,
} from "../handlers/shared/agent-utils";
import { jsonRender } from "@standard_ui/json-render";
import {
  COMPOSE_UI_TOOL,
  CopilotKitStandardUIMiddleware,
  a2uiFromCatalog,
  a2uiV09,
} from "../generative-ui";
import type { ComposeOptions } from "../generative-ui";

type RuntimeOption = CopilotKitRuntimeOptions["generativeUI"];
type Transport = "tool" | "markdown" | undefined;

/** Sends its events in one run on `thread-1`. */
class ScriptedAgent extends AbstractAgent {
  constructor(private readonly script: BaseEvent[]) {
    super({ threadId: "thread-1" });
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    return from([
      {
        type: EventType.RUN_STARTED,
        threadId: input.threadId,
        runId: input.runId,
      },
      ...this.script,
      {
        type: EventType.RUN_FINISHED,
        threadId: input.threadId,
        runId: input.runId,
      },
    ]);
  }
}

/** Records the input of its run, and finishes the run at once. */
class RecordingAgent extends AbstractAgent {
  input?: RunAgentInput;

  run(input: RunAgentInput): Observable<BaseEvent> {
    this.input = input;
    return from([
      { type: EventType.RUN_STARTED, threadId: "thread-1", runId: "run-1" },
      { type: EventType.RUN_FINISHED, threadId: "thread-1", runId: "run-1" },
    ]);
  }
}

/** A "tool" envelope as the 1.0 client sends it, with one small catalog. */
const envelope: CopilotKitUIEnvelope = {
  "1.0": {
    supportedCatalogIds: ["shop"],
    inlineCatalogs: [
      {
        catalogId: "shop",
        protocolVersion: "1.0",
        components: {
          ProductCard: {
            description: "A product",
            props: {
              type: "object",
              properties: { name: { type: "string" } },
              required: ["name"],
            },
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

/** Configures one agent of a runtime with two agents, `current` and `legacy`. */
function configure(
  generativeUI: RuntimeOption,
  transport: Transport,
  agentId = "current",
) {
  const agent = new RecordingAgent();
  const runtime = new CopilotKitRuntime({
    agents: { current: agent, legacy: agent },
    generativeUI,
  });
  const use = vi.spyOn(agent, "use");
  configureAgentForRequest({
    runtime,
    agent,
    agentId,
    request: new Request("http://localhost/run"),
    providerGenerativeUITransport: transport,
  });
  return { agent, use };
}

/** Runs `configureAgentForRequest` and counts the Standard UI middlewares it added. */
function genUICount(
  generativeUI: RuntimeOption,
  transport: Transport,
  agentId = "current",
) {
  const { use } = configure(generativeUI, transport, agentId);
  return use.mock.calls.filter(
    ([m]) => m instanceof CopilotKitStandardUIMiddleware,
  ).length;
}

/**
 * Runs one "tool" run of `agentId` and returns the render tools that the
 * agent got, with the names of their args.
 */
async function renderToolsOf(generativeUI: RuntimeOption, agentId: string) {
  const { agent } = configure(generativeUI, "tool", agentId);
  await agent.runAgent({
    runId: "run-1",
    forwardedProps: { copilotkit: { ui: envelope } },
  });
  const renderToolNames = [GENERATIVE_UI_RENDER_TOOL, RENDER_A2UI_TOOL_NAME];
  return agent
    .input!.tools.filter((tool) => renderToolNames.includes(tool.name))
    .map((tool) => ({
      name: tool.name,
      args: Object.keys(tool.parameters.properties),
    }));
}

const cases: [string, RuntimeOption, Transport, number][] = [
  ["adds it for a tool envelope", undefined, "tool", 1],
  ["adds it to every run when the runtime option is true", true, undefined, 1],
  [
    "adds it to every run of the named agents",
    { agents: ["current"] },
    undefined,
    1,
  ],
  [
    "adds nothing without an envelope or a runtime option",
    undefined,
    undefined,
    0,
  ],
  ["adds it for a markdown envelope", undefined, "markdown", 1],
  [
    "adds it for a markdown envelope when the runtime option is true",
    true,
    "markdown",
    1,
  ],
  [
    "adds it for a markdown envelope of a named agent",
    { agents: ["current"] },
    "markdown",
    1,
  ],
  ["false wins over a tool envelope", false, "tool", 0],
  [
    "respects the agents filter for a tool envelope",
    { agents: ["other"] },
    "tool",
    0,
  ],
];

test.each(cases)("%s", (_case, generativeUI, transport, expected) => {
  expect(genUICount(generativeUI, transport)).toBe(expected);
});

test("adds nothing for a v0.9 agent", () => {
  expect(genUICount({ format: a2uiV09() }, "tool")).toBe(0);
});

test("keeps the surfaces of a thread from one request to the next", async () => {
  const runtime = new CopilotKitRuntime({
    agents: { current: new RecordingAgent() },
  });
  const messages = JSON.stringify({
    messages: [
      {
        version: "1.0",
        createSurface: {
          surfaceId: "s1",
          catalogId: "shop",
          components: [{ id: "root", component: "ProductCard", name: "Lamp" }],
        },
      },
    ],
  });
  const firstRun = new ScriptedAgent([
    {
      type: EventType.TOOL_CALL_START,
      toolCallId: "call-1",
      toolCallName: "render_ui",
    },
    { type: EventType.TOOL_CALL_ARGS, toolCallId: "call-1", delta: messages },
    { type: EventType.TOOL_CALL_END, toolCallId: "call-1" },
  ]);
  const secondRun = new ScriptedAgent([
    { type: EventType.MESSAGES_SNAPSHOT, messages: [] },
  ]);
  // Each request configures its own clone of the agent.
  for (const agent of [firstRun, secondRun]) {
    configureAgentForRequest({
      runtime,
      agent,
      agentId: "current",
      request: new Request("http://localhost/run"),
      providerGenerativeUITransport: "tool",
    });
  }

  await firstRun.runAgent({
    runId: "run-1",
    forwardedProps: { copilotkit: { ui: envelope } },
  });
  await secondRun.runAgent({
    runId: "run-2",
    forwardedProps: { copilotkit: { ui: envelope } },
  });

  expect(secondRun.messages.map((m) => m.id)).toEqual(["standard-ui:call-1"]);
});

describe("the format of an agent", () => {
  const a2uiTool = { name: "render_ui", args: ["surfaceId", "messages"] };
  const jsonRenderTool = {
    name: "render_ui",
    args: ["surfaceId", "root", "elements", "state"],
  };
  const v09Tool = { name: "render_a2ui", args: expect.any(Array) };

  test.each<[string, RuntimeOption, string, object]>([
    ["is a2uiFromCatalog() without the option", undefined, "current", a2uiTool],
    [
      "is the one format for all agents",
      { format: jsonRender },
      "legacy",
      jsonRenderTool,
    ],
    [
      "is the agent's entry in a format record",
      { format: { current: jsonRender, legacy: a2uiV09() } },
      "current",
      jsonRenderTool,
    ],
    [
      "is a factory in a format record",
      { format: { current: a2uiFromCatalog(), legacy: jsonRender } },
      "current",
      a2uiTool,
    ],
    [
      "is a2uiV09() for the agent's entry in a format record",
      { format: { current: jsonRender, legacy: a2uiV09() } },
      "legacy",
      v09Tool,
    ],
    [
      'is a2uiV09() for the deprecated a2uiVersion: "0.9"',
      { a2uiVersion: "0.9" },
      "current",
      v09Tool,
    ],
    [
      "comes from format, not from a2uiVersion",
      { format: jsonRender, a2uiVersion: "0.9" },
      "current",
      jsonRenderTool,
    ],
    [
      "comes from a2uiVersion for an agent that is not in the format record",
      { format: { legacy: jsonRender }, a2uiVersion: "0.9" },
      "current",
      v09Tool,
    ],
    [
      "is a2uiFromCatalog() for an agent in neither the format record nor a2uiVersion",
      { format: { legacy: jsonRender } },
      "current",
      a2uiTool,
    ],
  ])("%s", async (_case, generativeUI, agentId, expected) => {
    expect(await renderToolsOf(generativeUI, agentId)).toEqual([expected]);
  });
});

/** Calls `compose_ui` on its first run. A later run only finishes. */
class ComposeCallingAgent extends AbstractAgent {
  private runs = 0;

  run(input: RunAgentInput): Observable<BaseEvent> {
    this.runs++;
    const call: BaseEvent[] =
      this.runs === 1
        ? [
            {
              type: EventType.TOOL_CALL_START,
              toolCallId: "call-1",
              toolCallName: COMPOSE_UI_TOOL,
              parentMessageId: "msg-1",
            },
            {
              type: EventType.TOOL_CALL_ARGS,
              toolCallId: "call-1",
              delta: JSON.stringify({ intent: "a product card" }),
            },
            { type: EventType.TOOL_CALL_END, toolCallId: "call-1" },
          ]
        : [];
    return from([
      {
        type: EventType.RUN_STARTED,
        threadId: input.threadId,
        runId: input.runId,
      },
      ...call,
      {
        type: EventType.RUN_FINISHED,
        threadId: input.threadId,
        runId: input.runId,
      },
    ]);
  }
}

describe("attachCompose", () => {
  const withCatalog = { copilotkit: { ui: envelope } };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** An Intelligence runtime with the user "alice" and the key "fixture-key". */
  function intelligenceRuntime(
    compose: ComposeOptions | undefined,
    identifyUser: IdentifyUserCallback = () => ({ id: "alice", name: "Alice" }),
  ) {
    return new CopilotKitRuntime({
      agents: { current: new RecordingAgent() },
      intelligence: new CopilotKitIntelligence({ apiKey: "fixture-key" }),
      identifyUser,
      generateThreadNames: false,
      compose,
    });
  }

  /**
   * Configures a "tool" run of `agent` as `handleRunAgent` does. Returns the
   * response of `attachCompose` and the class names of the middlewares, in
   * the order of `use`.
   */
  async function attach(
    runtime: CopilotKitRuntime,
    forwardedProps: RunAgentInput["forwardedProps"],
    agent: AbstractAgent = new RecordingAgent(),
  ) {
    const use = vi.spyOn(agent, "use");
    const request = new Request("http://localhost/run");
    const { hasStandardUI } = configureAgentForRequest({
      runtime,
      agent,
      agentId: "current",
      request,
      providerGenerativeUITransport: "tool",
    });
    const response = await attachCompose({
      runtime,
      request,
      agent,
      forwardedProps,
      hasStandardUI,
    });
    const middlewares = use.mock.calls.flat().map((m) => m.constructor.name);
    return { response, middlewares };
  }

  test("attaches Compose inside the Standard UI middleware", async () => {
    const runtime = intelligenceRuntime({ url: "https://compose.test" });
    const { response, middlewares } = await attach(runtime, withCatalog);
    expect(response).toBeUndefined();
    expect(middlewares.slice(-2)).toEqual([
      "CopilotKitStandardUIMiddleware",
      "ComposeMiddleware",
    ]);
  });

  test("calls Compose with the Intelligence key and the user of the request", async () => {
    const requests: Request[] = [];
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      requests.push(new Request(url, init));
      return new Response("down", { status: 500 });
    });
    const agent = new ComposeCallingAgent();
    const runtime = intelligenceRuntime({ url: "https://compose.test/" });
    await attach(runtime, withCatalog, agent);

    await agent.runAgent({ runId: "run-1", forwardedProps: withCatalog });

    expect(requests[0]?.url).toBe("https://compose.test/mcp");
    expect(requests[0]?.headers.get("authorization")).toBe(
      "Bearer fixture-key",
    );
    expect(requests[0]?.headers.get("x-compose-user-id")).toBe("alice");
  });

  test("attaches nothing when the runtime has no compose option", async () => {
    const runtime = intelligenceRuntime(undefined);
    const { response, middlewares } = await attach(runtime, withCatalog);
    expect(response).toBeUndefined();
    expect(middlewares).not.toContain("ComposeMiddleware");
  });

  test("attaches nothing when the client sends no catalog", async () => {
    const runtime = intelligenceRuntime({ url: "https://compose.test" });
    const noCatalog: CopilotKitUIEnvelope = {
      ...envelope,
      "1.0": { supportedCatalogIds: ["shop"] },
    };
    const { response, middlewares } = await attach(runtime, {
      copilotkit: { ui: noCatalog },
    });
    expect(response).toBeUndefined();
    expect(middlewares).not.toContain("ComposeMiddleware");
  });

  test("returns the error response when identifyUser fails", async () => {
    const runtime = intelligenceRuntime({ url: "https://compose.test" }, () => {
      throw new Error("no session");
    });
    const { response, middlewares } = await attach(runtime, withCatalog);
    expect(response).toBeInstanceOf(Response);
    expect(response?.status).toBe(500);
    expect(middlewares).not.toContain("ComposeMiddleware");
  });

  test("is not an option of a runtime without Intelligence", () => {
    expectTypeOf<
      CopilotKitSseRuntimeOptions["compose"]
    >().toEqualTypeOf<undefined>();
  });
});
