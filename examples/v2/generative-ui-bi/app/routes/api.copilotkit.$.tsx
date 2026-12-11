import { chat, maxIterations } from "@tanstack/ai";
import {
  BuiltInAgent,
  CopilotRuntime,
  InMemoryAgentRunner,
  convertInputToTanStackAI,
  createCopilotRuntimeHandler,
} from "@copilotkit/runtime/v2";
import { openaiText } from "#app/lib/openai-text.ts";
import { BI_ASSISTANT_PROMPT } from "#app/prompts/system.ts";
import { BI_TOOLS } from "#app/tools/bi.ts";
import type { Route } from "./+types/api.copilotkit.$";

/** A field of nested records, or undefined. */
function field(value: unknown, path: string[]): unknown {
  let at = value;
  for (const key of path) {
    if (typeof at !== "object" || at === null || !Object.hasOwn(at, key)) {
      return undefined;
    }
    at = (at as Record<string, unknown>)[key];
  }
  return at;
}

/**
 * When a FilterBar change started this run, the surface it is on. The user
 * message of the change has only the filter values, so with two answers that
 * have a FilterBar the model can't tell which one changed. The client sends
 * the event's surface in the generative UI envelope; it is used only when it
 * names a surface of this conversation.
 */
function filterSurfaceId(forwardedProps: unknown) {
  const extensions = field(forwardedProps, [
    "copilotkit",
    "ui",
    "metadata",
    "extensions",
  ]);
  const action = field(extensions, ["copilotkit_action", "action"]);
  const surfaceId = field(action, ["surfaceId"]);
  const surfaces = field(extensions, ["copilotkit_surfaces"]);
  return field(action, ["name"]) === "filter" &&
    typeof surfaceId === "string" &&
    field(surfaces, [surfaceId]) !== undefined
    ? surfaceId
    : undefined;
}

// The BI assistant: a TanStack AI agent with the warehouse tools.
// `convertInputToTanStackAI` adds the render_ui tool of generative UI and
// the catalog of the page (biUI) to the run.
const biAssistant = new BuiltInAgent({
  type: "tanstack",
  factory: ({ input, abortController }) => {
    const { messages, systemPrompts, tools } = convertInputToTanStackAI(input);
    const filtered = filterSurfaceId(input.forwardedProps);
    return chat({
      adapter: openaiText(process.env.OPENAI_MODEL || "gpt-5.4-mini"),
      messages,
      systemPrompts: [
        BI_ASSISTANT_PROMPT,
        ...systemPrompts,
        ...(filtered
          ? [
              `The last user message is a FilterBar change on surface ${JSON.stringify(filtered)}: update that surface.`,
            ]
          : []),
      ],
      tools: [...tools, ...BI_TOOLS],
      // A data answer takes several turns: list_metrics, one or more
      // queries, render_ui, then the takeaway. TanStack AI stops after 5
      // model turns by default, before the answer is drawn.
      agentLoopStrategy: maxIterations(12),
      // One tool call at a time, so the model sees the rows of a query
      // before it draws them. In parallel it can call query_metric and
      // render_ui together and draw figures it has not seen yet.
      // Some reasoning: without it (the default of recent models) the model
      // skips the query and draws figures from memory, or picks the wrong
      // tool and gives up.
      modelOptions: {
        parallel_tool_calls: false,
        reasoning: { effort: "low" },
      },
      abortController,
    });
  },
});

// generativeUI: true gives every run the render_ui tool.
const runtime = new CopilotRuntime({
  agents: { default: biAssistant },
  runner: new InMemoryAgentRunner(),
  generativeUI: true,
});

const handler = createCopilotRuntimeHandler({
  runtime,
  basePath: "/api/copilotkit",
});

export const loader = ({ request }: Route.LoaderArgs) => handler(request);
export const action = ({ request }: Route.ActionArgs) => handler(request);
