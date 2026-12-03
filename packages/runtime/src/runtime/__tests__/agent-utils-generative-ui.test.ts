import { AbstractAgent, EventType } from "@ag-ui/client";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import { RENDER_A2UI_TOOL_NAME } from "@ag-ui/a2ui-middleware";
import { from } from "rxjs";
import type { Observable } from "rxjs";
import { describe, expect, test, vi } from "vitest";
import { GENERATIVE_UI_RENDER_TOOL } from "@copilotkit/shared";
import type { CopilotKitUIEnvelope } from "@copilotkit/shared";
import { CopilotKitRuntime } from "../core/runtime";
import type { CopilotKitRuntimeOptions } from "../core/runtime";
import { configureAgentForRequest } from "../handlers/shared/agent-utils";
import { GenerativeUIMiddleware, a2uiV09, jsonRender } from "../generative-ui";

type RuntimeOption = CopilotKitRuntimeOptions["generativeUI"];
type Transport = "tool" | "markdown" | undefined;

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

/** Runs `configureAgentForRequest` and counts the generative UI middlewares it added. */
function genUICount(generativeUI: RuntimeOption, transport: Transport) {
  const { use } = configure(generativeUI, transport);
  return use.mock.calls.filter(([m]) => m instanceof GenerativeUIMiddleware)
    .length;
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
  ["adds nothing for a markdown envelope", undefined, "markdown", 0],
  [
    "adds nothing for a markdown envelope, even when the runtime option is true",
    true,
    "markdown",
    0,
  ],
  [
    "adds nothing for a markdown envelope, even for a named agent",
    { agents: ["current"] },
    "markdown",
    0,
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

describe("the format of an agent", () => {
  const a2uiTool = { name: "render_ui", args: ["target", "operations"] };
  const jsonRenderTool = {
    name: "render_ui",
    args: ["target", "surfaceId", "patches"],
  };
  const v09Tool = { name: "render_a2ui", args: expect.any(Array) };

  test.each<[string, RuntimeOption, string, object]>([
    ["is a2ui() without the option", undefined, "current", a2uiTool],
    [
      "is the one format for all agents",
      { format: jsonRender() },
      "legacy",
      jsonRenderTool,
    ],
    [
      "is the agent's entry in a format record",
      { format: { current: jsonRender(), legacy: a2uiV09() } },
      "current",
      jsonRenderTool,
    ],
    [
      "is a2uiV09() for the agent's entry in a format record",
      { format: { current: jsonRender(), legacy: a2uiV09() } },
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
      { format: jsonRender(), a2uiVersion: "0.9" },
      "current",
      jsonRenderTool,
    ],
    [
      "comes from a2uiVersion for an agent that is not in the format record",
      { format: { legacy: jsonRender() }, a2uiVersion: "0.9" },
      "current",
      v09Tool,
    ],
    [
      "is a2ui() for an agent in neither the format record nor a2uiVersion",
      { format: { legacy: jsonRender() } },
      "current",
      a2uiTool,
    ],
  ])("%s", async (_case, generativeUI, agentId, expected) => {
    expect(await renderToolsOf(generativeUI, agentId)).toEqual([expected]);
  });
});
