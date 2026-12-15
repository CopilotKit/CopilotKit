import { createA2uiAdapter, toA2uiCatalog } from "@standard_ui/a2ui";
import type { StandardUIV1 } from "@standard_ui/ag-ui";
import type { GenerativeUIManifest } from "@copilotkit/shared";
import {
  exportA2UICatalogFromManifest,
  hasOwnKey,
} from "@copilotkit/shared/generative-ui";
import type { CopilotKitRuntimeOptions } from "../core/runtime";

/** The id of the {@link a2uiV09} format. */
export const A2UI_V09_FORMAT_ID = "a2ui-0.9";

/**
 * @experimental Runtime-only: the agent speaks A2UI v0.9; the runtime
 * converts it with the existing v0.9 bridge.
 *
 * The agent gets the `render_a2ui` tool of `@ag-ui/a2ui-middleware`, its
 * guide, and the v0.9 component schema of the client's catalog. The runtime
 * converts the v0.9 surfaces to A2UI 1.0 for the client, and converts a click
 * on a surface back to a v0.9 action for the agent. Make it with
 * {@link a2uiV09}.
 */
export interface A2UIV09Format {
  readonly id: typeof A2UI_V09_FORMAT_ID;
  readonly kind: "a2ui-v09-bridge";
}

/**
 * @experimental Makes the Standard UI adapter of one run from the catalog
 * that the client sent. Use it when the adapter needs the components of the
 * app, as the A2UI adapter does.
 *
 * @param manifest - The catalog, functions and targets of the client.
 */
export type GenerativeUIAdapterFactory = (
  manifest: GenerativeUIManifest,
) => StandardUIV1 | Promise<StandardUIV1>;

/**
 * @experimental A format that the runtime option `generativeUI.format`
 * accepts:
 *
 * - A Standard UI adapter (`StandardUIV1`), for example `createOpenUI(...)`
 *   of `@standard_ui/openui`.
 * - A {@link GenerativeUIAdapterFactory}, which makes the adapter of each run
 *   from the client's catalog, for example {@link a2uiFromCatalog}.
 * - {@link a2uiV09}, for an agent that speaks A2UI v0.9.
 */
export type GenerativeUIRuntimeFormat =
  | StandardUIV1
  | GenerativeUIAdapterFactory
  | A2UIV09Format;

/**
 * @experimental The default format: an A2UI 1.0 adapter over the catalog
 * that the client sent. The agent writes A2UI 1.0 messages. The client gets
 * Standard UI documents. Set `inferenceFormat: "express"` for A2UI Express.
 * The runtime gives the model the positional signatures of this catalog
 * and compiles its program to A2UI 1.0 before validation.
 *
 * @example
 * ```ts
 * new CopilotKitRuntime({
 *   agents: { default: agent },
 *   generativeUI: { format: a2uiFromCatalog() },
 * });
 * ```
 */
export function a2uiFromCatalog(options?: {
  inferenceFormat?: "json";
}): (manifest: GenerativeUIManifest) => StandardUIV1;
export function a2uiFromCatalog(options: {
  inferenceFormat: "express";
}): (manifest: GenerativeUIManifest) => Promise<StandardUIV1>;
export function a2uiFromCatalog(options: {
  inferenceFormat?: "json" | "express";
}): GenerativeUIAdapterFactory;
export function a2uiFromCatalog(
  options: { inferenceFormat?: "json" | "express" } = {},
): GenerativeUIAdapterFactory {
  return (manifest) => {
    const catalog = exportA2UICatalogFromManifest(manifest);
    const adapter = createA2uiAdapter({ catalogs: [toA2uiCatalog(catalog)] });
    if (options.inferenceFormat === "express") {
      return expressAdapter(catalog, adapter);
    }
    return adapter;
  };
}

/**
 * Only the model writes Express. The SDK compiles and validates each block
 * against the client's catalog. The JSON adapter converts the messages.
 */
async function expressAdapter(
  catalog: Record<string, unknown>,
  adapter: StandardUIV1,
): Promise<StandardUIV1> {
  const { Catalog, ExpressFormat } = await import("@a2ui/agent");
  const format = new ExpressFormat([Catalog.fromJson(catalog)], {
    allowedMessages: ["createSurface"],
  });
  const prompt = format.promptGenerator;
  const parser = format.createParser();
  const json = adapter["~standard-ui"];

  // Each call or fence owns one stream, including concurrent calls on a run.
  function openStream() {
    const stream = parser.openStream({ wrapped: false });
    const messages: unknown[] = [];
    const issues: StandardUIV1.Issue[] = [];
    function read(chunk?: string) {
      if (issues.length) return;
      try {
        const parts = chunk === undefined ? stream.close() : stream.feed(chunk);
        for (const part of parts) {
          if (part.type === "a2ui") messages.push(...part.a2ui);
        }
      } catch (error) {
        issues.push({
          code: "PARSE_ERROR",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return {
      push(chunk: string) {
        const before = messages.length;
        read(chunk);
        return messages.length > before
          ? { partial: true, document: messages.slice() }
          : { partial: true };
      },
      end() {
        read();
        if (issues.length) return { issues };
        if (!messages.length)
          return {
            issues: [
              {
                code: "PARSE_ERROR",
                message: "Expected an A2UI Express program.",
              },
            ],
          };
        return { value: messages };
      },
    };
  }

  return {
    "~standard-ui": {
      version: 1,
      vendor: "a2ui",
      language: "text/vnd.a2ui-express",
      catalog: json.catalog,
      // The tool or fence delimits the program. The SDK's free-text
      // preamble would tell the model to use sentinel tags instead.
      instructions: () => {
        const grammar = prompt
          .generateBaseRules()
          .replace(/^[\s\S]*?(?=## Grammar Rules)/, "");
        return [
          "Write one A2UI Express program with a root component. Use bare statements without <a2ui> tags.",
          grammar,
          prompt.generateCatalogInstructions(),
        ].join("\n\n");
      },
      parser: openStream,
      validate(value) {
        const stream = openStream();
        if (typeof value === "string") stream.push(value);
        return stream.end();
      },
      toCore: (document, options) => json.toCore(document, options),
    },
  };
}

/**
 * @experimental The format of an agent that speaks A2UI v0.9. Only the
 * runtime knows this format: the client always gets A2UI 1.0 surfaces.
 *
 * Use it in `generativeUI.format` for an agent that calls `render_a2ui` or
 * returns v0.9 operations. The v0.9-only options of `generativeUI` (`schema`,
 * `recovery`, `injectA2UITool`, `a2uiToolNames`, `a2uiGenerationToolNames`,
 * `defaultCatalogId`) apply to the agents with this format.
 *
 * @returns The A2UI v0.9 format.
 *
 * @example
 * ```ts
 * new CopilotKitRuntime({
 *   agents: { legacy: legacyAgent, current: currentAgent },
 *   generativeUI: { format: { legacy: a2uiV09() } },
 * });
 * ```
 */
export function a2uiV09() {
  const format: A2UIV09Format = {
    id: A2UI_V09_FORMAT_ID,
    kind: "a2ui-v09-bridge",
  };
  return format;
}

/**
 * True when `format` is the {@link a2uiV09} format.
 *
 * @param format - A format of the runtime option `generativeUI.format`.
 */
export function isA2UIV09Format(
  format: GenerativeUIRuntimeFormat,
): format is A2UIV09Format {
  return (
    typeof format === "object" &&
    "kind" in format &&
    format.kind === "a2ui-v09-bridge"
  );
}

/** True for one format. False for a record of agent id to format. */
function isSingleFormat(
  value: GenerativeUIRuntimeFormat | Record<string, GenerativeUIRuntimeFormat>,
): value is GenerativeUIRuntimeFormat {
  if (typeof value === "function") return true;
  const isAdapter = "~standard-ui" in value;
  const isV09Bridge = "kind" in value && value.kind === "a2ui-v09-bridge";
  return isAdapter || isV09Bridge;
}

/**
 * The generative UI format of one agent, from the runtime's `generativeUI`
 * option. The runtime looks in this order:
 *
 * 1. `format`: one format for all agents, or the agent's entry in a record of
 *    agent id to format.
 * 2. The deprecated `a2uiVersion`: `"0.9"` gives {@link a2uiV09}.
 * 3. {@link a2uiFromCatalog}.
 *
 * @param generativeUI - The runtime's `generativeUI` option.
 * @param agentId - The id of the agent.
 */
export function resolveGenerativeUIFormat(
  generativeUI: CopilotKitRuntimeOptions["generativeUI"],
  agentId: string,
) {
  const options = typeof generativeUI === "object" ? generativeUI : undefined;
  const format = options?.format;
  if (format) {
    if (isSingleFormat(format)) return format;
    if (hasOwnKey(format, agentId)) return format[agentId];
  }
  const versionOption = options?.a2uiVersion;
  const version =
    typeof versionOption === "object" && versionOption !== null
      ? versionOption[agentId]
      : versionOption;
  return version === "0.9" ? a2uiV09() : a2uiFromCatalog();
}
