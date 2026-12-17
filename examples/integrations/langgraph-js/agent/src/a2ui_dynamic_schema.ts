import { z } from "zod";
import { tool } from "@langchain/core/tools";
import type { ToolRuntime } from "@langchain/core/tools";
import { SystemMessage } from "@langchain/core/messages";
import {
  createSurface,
  render,
  updateComponents,
  updateDataModel,
} from "./a2ui.js";
import { createChatModel } from "./model.js";

const CUSTOM_CATALOG_ID = "copilotkit://app-dashboard-catalog";

const renderA2uiSchema = z.object({
  surfaceId: z.string(),
  catalogId: z.string(),
  // JSON strings, not free-form objects: Gemini's function schema drops
  // additionalProperties, so `record(any)` reaches it as an empty object.
  components: z
    .string()
    .describe("JSON array of A2UI components; each needs a string 'id' and 'component'"),
  data: z.string().optional().describe("JSON object for the data model"),
});

const renderA2ui = tool(async () => "rendered", {
  name: "render_a2ui",
  description:
    "Render a dynamic A2UI v0.9 surface. components must be a flat array whose root id is 'root'.",
  schema: renderA2uiSchema,
});

const DynamicStateSchema = z.object({
  messages: z.array(z.any()).default(() => []),
  copilotkit: z
    .object({
      context: z
        .array(z.object({ value: z.string().optional() }).passthrough())
        .optional(),
    })
    .passthrough()
    .optional(),
});

export const generate_a2ui = tool(
  async (
    _input: Record<string, never>,
    runtime: ToolRuntime<typeof DynamicStateSchema>,
  ) => {
    const messages = (runtime.state.messages ?? []).slice(0, -1);
    const contextEntries = runtime.state.copilotkit?.context ?? [];
    const contextText = contextEntries
      .map((e) => (e && typeof e === "object" ? (e.value ?? "") : ""))
      .filter(Boolean)
      .join("\n\n");

    // COPILOTKIT_AGENT_MODEL overrides this site too; unset, it uses gpt-6-luna.
    const model = createChatModel("openai:gpt-6-luna");
    const modelWithTool = model.bindTools!([renderA2ui], {
      tool_choice: "render_a2ui",
    });

    const response = await modelWithTool.invoke([
      new SystemMessage({ content: contextText }),
      ...(messages as never[]),
    ]);

    const toolCalls = (
      response as { tool_calls?: Array<{ args: Record<string, unknown> }> }
    ).tool_calls;
    if (!toolCalls || toolCalls.length === 0) {
      return JSON.stringify({ error: "LLM did not call render_a2ui" });
    }

    const args = toolCalls[0].args as {
      surfaceId?: string;
      catalogId?: string;
      components?: string;
      data?: string;
    };

    const parse = (text: string | undefined, fallback: unknown) => {
      try {
        return text ? JSON.parse(text) : fallback;
      } catch {
        return undefined;
      }
    };
    const surfaceId = args.surfaceId ?? "dynamic-surface";
    const catalogId = args.catalogId ?? CUSTOM_CATALOG_ID;
    const components = parse(args.components, []);
    const data = (parse(args.data, {}) ?? {}) as Record<string, unknown>;

    // Tell the agent when the surface is unusable instead of reporting success.
    const broken = Array.isArray(components)
      ? components.filter(
          (c) => !c || typeof (c as { id?: unknown }).id !== "string",
        ).length
      : -1;
    if (broken !== 0 || !components.some((c: { id?: string }) => c.id === "root")) {
      return JSON.stringify({
        error:
          broken === -1
            ? "components was not a JSON array"
            : `${broken} component(s) have no string id, or there is no 'root'`,
      });
    }

    const ops = [
      createSurface(surfaceId, catalogId),
      updateComponents(surfaceId, components),
    ];
    if (Object.keys(data).length > 0) {
      ops.push(updateDataModel(surfaceId, data));
    }
    return render(ops);
  },
  {
    name: "generate_a2ui",
    description:
      "Generate dynamic A2UI components based on the conversation. " +
      "A secondary LLM designs the UI schema and data.",
    schema: z.object({}),
  },
);
