import { AbstractAgent, EventType } from "@ag-ui/client";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import { RENDER_A2UI_TOOL_NAME } from "@ag-ui/a2ui-middleware";
import { from } from "rxjs";
import type { Observable } from "rxjs";
import { describe, expect, test, vi } from "vitest";
import {
  GENERATIVE_UI_ACTIVITY_TYPE,
  GENERATIVE_UI_CONTEXT_DESCRIPTION,
  GENERATIVE_UI_MARKDOWN_GUIDELINES_DESCRIPTION,
  GENERATIVE_UI_RENDER_TOOL,
} from "@copilotkit/shared";
import type { CopilotKitUIEnvelope } from "@copilotkit/shared";
import { CopilotKitRuntime } from "../core/runtime";
import type { CopilotKitRuntimeOptions } from "../core/runtime";
import { configureAgentForRequest } from "../handlers/shared/agent-utils";
import { jsonRender } from "@standard_ui/json-render";
import {
  CopilotKitStandardUIMiddleware,
  a2uiFromCatalog,
  a2uiV09,
} from "../generative-ui";

type RuntimeOption = CopilotKitRuntimeOptions["generativeUI"];
type Transport = "tool" | "markdown" | undefined;
type Renderer = "a2ui" | undefined;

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

/**
 * The envelope of a run whose client draws plain A2UI
 * (`generativeUI.renderer`), on the given transport.
 */
function rendererEnvelope(transport: "tool" | "markdown") {
  const props: CopilotKitUIEnvelope = {
    ...envelope,
    metadata: {
      extensions: {
        ...envelope.metadata.extensions,
        copilotkit_transport: transport,
        copilotkit_contextSent: transport === "markdown",
        copilotkit_renderer: "a2ui",
      },
    },
  };
  return { copilotkit: { ui: props } };
}

/** Configures one agent of a runtime with two agents, `current` and `legacy`. */
function configure(
  generativeUI: RuntimeOption,
  transport: Transport,
  agentId = "current",
  renderer?: Renderer,
  agent: AbstractAgent = new RecordingAgent(),
) {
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
    providerGenerativeUIRenderer: renderer,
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

/** The render tools of a run input, with the names of their args. */
function renderToolsIn(input: RunAgentInput) {
  const renderToolNames = [GENERATIVE_UI_RENDER_TOOL, RENDER_A2UI_TOOL_NAME];
  return input.tools
    .filter((tool) => renderToolNames.includes(tool.name))
    .map((tool) => ({
      name: tool.name,
      args: Object.keys(tool.parameters.properties),
    }));
}

/**
 * Runs one "tool" run of `agentId` and returns the render tools that the
 * agent got, with the names of their args.
 */
async function renderToolsOf(generativeUI: RuntimeOption, agentId: string) {
  const agent = new RecordingAgent();
  configure(generativeUI, "tool", agentId, undefined, agent);
  await agent.runAgent({
    runId: "run-1",
    forwardedProps: { copilotkit: { ui: envelope } },
  });
  return renderToolsIn(agent.input!);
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
  // The default format: the agent writes A2UI Express.
  const program = JSON.stringify({ ui: 'root = ProductCard("Lamp")' });
  const firstRun = new ScriptedAgent([
    {
      type: EventType.TOOL_CALL_START,
      toolCallId: "call-1",
      toolCallName: "render_ui",
    },
    { type: EventType.TOOL_CALL_ARGS, toolCallId: "call-1", delta: program },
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
  // a2uiFromCatalog() takes an A2UI Express program in `ui`.
  const expressTool = { name: "render_ui", args: ["surfaceId", "ui"] };
  const a2uiJsonTool = { name: "render_ui", args: ["surfaceId", "messages"] };
  const jsonRenderTool = {
    name: "render_ui",
    args: ["surfaceId", "root", "elements", "state"],
  };
  const v09Tool = { name: "render_a2ui", args: expect.any(Array) };

  test.each<[string, RuntimeOption, string, object]>([
    [
      "is a2uiFromCatalog() without the option",
      undefined,
      "current",
      expressTool,
    ],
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
      expressTool,
    ],
    [
      'is A2UI JSON for a2uiFromCatalog({ inferenceFormat: "json" })',
      { format: a2uiFromCatalog({ inferenceFormat: "json" }) },
      "current",
      a2uiJsonTool,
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
      expressTool,
    ],
  ])("%s", async (_case, generativeUI, agentId, expected) => {
    expect(await renderToolsOf(generativeUI, agentId)).toEqual([expected]);
  });
});

describe("a run whose client draws plain A2UI", () => {
  const passThroughTool = { name: "render_ui", args: ["target", "operations"] };
  const v09Tool = { name: "render_a2ui", args: expect.any(Array) };

  /** Runs one renderer run and returns the input that the agent got. */
  async function rendererRun(
    generativeUI: RuntimeOption,
    transport: "tool" | "markdown",
  ) {
    const agent = new RecordingAgent();
    const { use } = configure(
      generativeUI,
      transport,
      "current",
      "a2ui",
      agent,
    );
    await agent.runAgent({
      runId: "run-1",
      forwardedProps: rendererEnvelope(transport),
    });
    const standardUI = use.mock.calls.filter(
      ([m]) => m instanceof CopilotKitStandardUIMiddleware,
    );
    return { input: agent.input!, standardUI };
  }

  test("gives a 1.0 agent render_ui with A2UI operations, and no Standard UI", async () => {
    const { input, standardUI } = await rendererRun(undefined, "tool");
    expect(renderToolsIn(input)).toEqual([passThroughTool]);
    expect(standardUI).toEqual([]);
  });

  test("sends the A2UI 1.0 operations of a 1.0 agent as generative-ui-surface activities", async () => {
    const createSurface = {
      version: "1.0",
      createSurface: { surfaceId: "s1", catalogId: "shop" },
    };
    const agent = new ScriptedAgent([
      {
        type: EventType.TOOL_CALL_START,
        toolCallId: "call-1",
        toolCallName: "render_ui",
      },
      {
        type: EventType.TOOL_CALL_ARGS,
        toolCallId: "call-1",
        delta: JSON.stringify({ target: "chat", operations: [createSurface] }),
      },
      { type: EventType.TOOL_CALL_END, toolCallId: "call-1" },
    ]);
    configure(undefined, "tool", "current", "a2ui", agent);
    const activities: unknown[] = [];
    await agent.runAgent(
      { runId: "run-1", forwardedProps: rendererEnvelope("tool") },
      {
        onActivitySnapshotEvent: ({ event }) => {
          activities.push({
            activityType: event.activityType,
            content: event.content,
          });
        },
      },
    );

    expect(activities).toEqual([
      {
        activityType: GENERATIVE_UI_ACTIVITY_TYPE,
        content: {
          surfaceId: "s1",
          target: "chat",
          catalogId: "shop",
          operations: [createSurface],
          status: "streaming",
          rejected: [],
        },
      },
    ]);
  });

  test("gives a v0.9 agent render_a2ui, and no Standard UI", async () => {
    const { input, standardUI } = await rendererRun(
      { format: a2uiV09() },
      "tool",
    );
    expect(renderToolsIn(input)).toEqual([v09Tool]);
    expect(standardUI).toEqual([]);
  });

  test.each<[string, RuntimeOption]>([
    ["a 1.0 agent", undefined],
    ["a v0.9 agent", { format: a2uiV09() }],
  ])(
    "gives %s on markdown the fence guide, and no Standard UI",
    async (_case, generativeUI) => {
      const { input, standardUI } = await rendererRun(generativeUI, "markdown");
      const descriptions = input.context.map((c) => c.description);
      expect(descriptions).toContain(
        GENERATIVE_UI_MARKDOWN_GUIDELINES_DESCRIPTION,
      );
      // The Standard UI guide has this description.
      expect(descriptions).not.toContain(GENERATIVE_UI_CONTEXT_DESCRIPTION);
      expect(renderToolsIn(input)).toEqual([]);
      expect(standardUI).toEqual([]);
    },
  );

  test("adds nothing when the runtime turns generative UI off", async () => {
    const { input, standardUI } = await rendererRun(false, "tool");
    expect(renderToolsIn(input)).toEqual([]);
    expect(standardUI).toEqual([]);
  });
});
