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
  // JSON strings, not free-form objects: generate_a2ui forces this call with
  // tool_choice, which puts Gemini in ANY mode with controlled generation, and
  // an item schema without properties (additionalProperties is stripped for
  // Gemini) leaves it nowhere to write `id`. The tool still accepts native
  // values, since the shared A2UI guideline shows `data` as an object.
  components: z
    .string()
    .describe(
      "JSON-encoded string of the A2UI component array; each component needs a string 'id' and 'component'",
    ),
  data: z
    .string()
    .optional()
    .describe("JSON-encoded string of the data model object"),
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
      components?: unknown;
      data?: unknown;
    };

    const surfaceId = args.surfaceId ?? "dynamic-surface";
    const catalogId = args.catalogId ?? CUSTOM_CATALOG_ID;
    const fail = (error: string) => JSON.stringify({ error });

    // Accept a JSON string (what the schema asks for) or a native value (what
    // the shared guideline shows), and tell the agent when neither works.
    const decode = (
      value: unknown,
    ): { ok: true; value: unknown } | { ok: false } => {
      if (typeof value !== "string") return { ok: true, value };
      try {
        return { ok: true, value: JSON.parse(value) };
      } catch {
        return { ok: false };
      }
    };

    const decodedComponents = decode(args.components ?? "[]");
    if (!decodedComponents.ok || !Array.isArray(decodedComponents.value)) {
      return fail("components must be a JSON array of A2UI components");
    }
    const components = decodedComponents.value as Array<{ id?: unknown }>;
    const missingId = components.filter(
      (c) => !c || typeof c !== "object" || typeof c.id !== "string",
    ).length;
    if (missingId > 0) {
      return fail(`${missingId} component(s) have no string id`);
    }
    if (!components.some((c) => c.id === "root")) {
      return fail("components must include a component with id 'root'");
    }

    let data: Record<string, unknown> = {};
    if (args.data !== undefined && args.data !== null && args.data !== "") {
      const decodedData = decode(args.data);
      if (
        !decodedData.ok ||
        typeof decodedData.value !== "object" ||
        decodedData.value === null ||
        Array.isArray(decodedData.value)
      ) {
        return fail("data must be a JSON object");
      }
      data = decodedData.value as Record<string, unknown>;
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
