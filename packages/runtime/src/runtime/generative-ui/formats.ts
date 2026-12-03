import { a2ui, hasOwnKey } from "@copilotkit/shared/generative-ui";
import type { GenerativeUIFormat } from "@copilotkit/shared/generative-ui";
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
 * A format that the runtime option `generativeUI.format` accepts: a
 * generative UI format (`a2ui()`, `jsonRender()`, or your own), or
 * {@link a2uiV09} for an agent that speaks A2UI v0.9.
 *
 * @experimental
 */
export type GenerativeUIRuntimeFormat = GenerativeUIFormat | A2UIV09Format;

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
  return "kind" in format && format.kind === "a2ui-v09-bridge";
}

/** True for one format. False for a record of agent id to format. */
function isSingleFormat(
  value: GenerativeUIRuntimeFormat | Record<string, GenerativeUIRuntimeFormat>,
): value is GenerativeUIRuntimeFormat {
  const hasId = "id" in value && typeof value.id === "string";
  const hasTranslator =
    "createTranslator" in value && typeof value.createTranslator === "function";
  const isV09Bridge = "kind" in value && value.kind === "a2ui-v09-bridge";
  return hasId && (hasTranslator || isV09Bridge);
}

/**
 * The generative UI format of one agent, from the runtime's `generativeUI`
 * option. The runtime looks in this order:
 *
 * 1. `format`: one format for all agents, or the agent's entry in a record of
 *    agent id to format.
 * 2. The deprecated `a2uiVersion`: `"0.9"` gives {@link a2uiV09}.
 * 3. `a2ui()`.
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
  return version === "0.9" ? a2uiV09() : a2ui();
}
