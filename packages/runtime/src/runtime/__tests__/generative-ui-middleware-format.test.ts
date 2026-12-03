import { AbstractAgent, EventType } from "@ag-ui/client";
import type {
  ActivityDeltaEvent,
  ActivitySnapshotEvent,
  BaseEvent,
  RunAgentInput,
  ToolCallResultEvent,
} from "@ag-ui/client";
import { firstValueFrom, from, toArray } from "rxjs";
import type { Observable } from "rxjs";
import { describe, expect, it } from "vitest";
import { GENERATIVE_UI_CONTEXT_DESCRIPTION } from "@copilotkit/shared";
import type { CopilotKitUIEnvelope } from "@copilotkit/shared";
import { jsonRender } from "@copilotkit/shared/generative-ui";
import type { GenerativeUIFormat } from "@copilotkit/shared/generative-ui";
import { GenerativeUIMiddleware } from "../generative-ui";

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

/** A format 3 envelope with the tool transport and one small catalog. */
const envelope: CopilotKitUIEnvelope = {
  "1.0": {
    supportedCatalogIds: ["shop"],
    inlineCatalogs: [
      {
        catalogId: "shop",
        protocolVersion: "1.0",
        components: {
          Card: {
            props: {
              type: "object",
              properties: { title: { type: "string" } },
            },
            slots: { children: "multiple" },
          },
          Text: {
            props: {
              type: "object",
              properties: { text: { type: "string" } },
              required: ["text"],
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

/** The json-render args of one render_ui call: a card with a text, and a bad patch. */
const renderArgs = {
  target: "chat",
  surfaceId: "s1",
  patches: [
    { op: "add", path: "/root", value: "main" },
    {
      op: "add",
      path: "/elements/main",
      value: { type: "Card", props: { title: "Hi" }, children: ["note"] },
    },
    {
      op: "add",
      path: "/elements/note",
      value: { type: "Text", props: { text: "Hello" } },
    },
    { op: "move", from: "/elements/note", path: "/elements/other" },
  ],
};

const MOVE_REJECTION = {
  index: 3,
  reason:
    'patch "/elements/other": op "move" is not supported; use "add", "replace" or "remove"',
};

/** The script of one render_ui call, with its args sent in 9-character deltas. */
function renderCall(args: unknown): BaseEvent[] {
  const text = JSON.stringify(args);
  const deltas: BaseEvent[] = [];
  for (let i = 0; i < text.length; i += 9) {
    deltas.push({
      type: EventType.TOOL_CALL_ARGS,
      toolCallId: "call-1",
      delta: text.slice(i, i + 9),
    });
  }
  return [
    {
      type: EventType.TOOL_CALL_START,
      toolCallId: "call-1",
      toolCallName: "render_ui",
      parentMessageId: "msg-1",
    },
    ...deltas,
    { type: EventType.TOOL_CALL_END, toolCallId: "call-1" },
  ];
}

async function run(format: GenerativeUIFormat, script: BaseEvent[]) {
  const agent = new ScriptedAgent([
    { type: EventType.RUN_STARTED, threadId: "t1", runId: "r1" },
    ...script,
    { type: EventType.RUN_FINISHED, threadId: "t1", runId: "r1" },
  ]);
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
    new GenerativeUIMiddleware({ format }).run(input, agent).pipe(toArray()),
  );
  return { output, input: agent.lastInput! };
}

type ActivityEvent = ActivitySnapshotEvent | ActivityDeltaEvent;

const activity = (events: BaseEvent[]) =>
  events.filter(
    (e): e is ActivityEvent =>
      e.type === EventType.ACTIVITY_SNAPSHOT ||
      e.type === EventType.ACTIVITY_DELTA,
  );

function toolResultOf(output: BaseEvent[]) {
  const result = output.find(
    (e): e is ToolCallResultEvent => e.type === EventType.TOOL_CALL_RESULT,
  );
  if (!result) throw new Error("the run has no TOOL_CALL_RESULT event");
  if (typeof result.content !== "string") {
    throw new Error("the render_ui tool result is not a JSON string");
  }
  return JSON.parse(result.content);
}

describe("GenerativeUIMiddleware with the json-render format", () => {
  it("gives the agent the json-render tool and guide", async () => {
    const { input } = await run(jsonRender(), []);

    const tool = input.tools.find((t) => t.name === "render_ui");
    expect(tool?.parameters.required).toEqual([
      "target",
      "surfaceId",
      "patches",
    ]);
    expect(tool?.parameters.properties.patches.type).toBe("array");
    const guide = input.context.find(
      (c) => c.description === GENERATIVE_UI_CONTEXT_DESCRIPTION,
    );
    expect(guide?.value).toContain("json-render");
    expect(guide?.value).not.toContain("A2UI");
  });

  it("streams the translated A2UI operations to the surface", async () => {
    const { output } = await run(jsonRender(), renderCall(renderArgs));

    const events = activity(output).map((e) =>
      e.type === EventType.ACTIVITY_SNAPSHOT
        ? { snapshot: e.content }
        : { delta: e.patch },
    );
    expect(events).toEqual([
      {
        snapshot: {
          surfaceId: "s1",
          target: "chat",
          catalogId: "shop",
          operations: [
            {
              version: "1.0",
              createSurface: { surfaceId: "s1", catalogId: "shop" },
            },
          ],
          status: "streaming",
          rejected: [],
        },
      },
      {
        delta: [
          {
            op: "add",
            path: "/operations/-",
            value: {
              version: "1.0",
              updateComponents: {
                surfaceId: "s1",
                components: [
                  {
                    id: "root",
                    component: "Card",
                    title: "Hi",
                    children: ["note"],
                  },
                ],
              },
            },
          },
        ],
      },
      {
        delta: [
          {
            op: "add",
            path: "/operations/-",
            value: {
              version: "1.0",
              updateComponents: {
                surfaceId: "s1",
                components: [{ id: "note", component: "Text", text: "Hello" }],
              },
            },
          },
        ],
      },
      { delta: [{ op: "replace", path: "/status", value: "ready" }] },
    ]);
  });

  it("reports a patch it cannot translate in the tool result", async () => {
    const { output } = await run(jsonRender(), renderCall(renderArgs));

    expect(toolResultOf(output)).toEqual({
      status: "rendered",
      applied: 3,
      calls: 0,
      rejected: [MOVE_REJECTION],
    });
  });
});

describe("GenerativeUIMiddleware with a format that has no tool", () => {
  it("passes the run through untouched", async () => {
    const fenceOnly: GenerativeUIFormat = {
      id: "fence-only",
      fence: "fence-only",
      prompt: () => "fence guide",
      createTranslator: jsonRender().createTranslator,
    };
    const script = renderCall(renderArgs);

    const { output, input } = await run(fenceOnly, script);

    expect(input.tools).toEqual([]);
    expect(input.context).toEqual([]);
    expect(output.map((e) => e.type)).toEqual([
      EventType.RUN_STARTED,
      ...script.map((e) => e.type),
      EventType.RUN_FINISHED,
    ]);
  });
});
