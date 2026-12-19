import { getContext } from "svelte";
import { SvelteMap } from "svelte/reactivity";
import { COPILOT_KIT_KEY } from "../providers/context";
import type { CopilotKitContextValue } from "../providers/context";
import type { SvelteFrontendTool } from "../types";
import type { SvelteToolCallRenderer } from "../types";

/**
 * Registers a list of frontend tools whose length can change between updates
 * (the Svelte equivalent of React's `useFrontendTools`).
 *
 * `registerFrontendTool` registers exactly one tool per call, so it cannot be
 * called in a loop over a runtime-length list. This function takes the whole
 * list — or a getter that returns it — and runs a single effect over it, so it
 * is safe to build the list from state, props, or a server response.
 *
 * Duplicate names for the same agent collapse to the last entry. Tools that
 * disappear from the list are unregistered on the next run, and every tool is
 * unregistered when the calling component is destroyed.
 *
 * @example
 * ```svelte
 * <script lang="ts">
 *   import { registerFrontendTools } from "@copilotkit/svelte";
 *   import { z } from "zod";
 *
 *   let reports = $state([{ id: "q1", title: "Q1" }]);
 *
 *   registerFrontendTools(() =>
 *     reports.map((report) => ({
 *       name: `open_${report.id}`,
 *       description: `Open the ${report.title} report`,
 *       parameters: z.object({}),
 *       handler: async () => openReport(report.id),
 *     })),
 *   );
 * </script>
 * ```
 */
export function registerFrontendTools(
  tools:
    | ReadonlyArray<SvelteFrontendTool>
    | (() => ReadonlyArray<SvelteFrontendTool>),
): void {
  const context = getContext<CopilotKitContextValue | null>(COPILOT_KIT_KEY);
  if (!context) {
    throw new Error(
      "registerFrontendTools must be used within CopilotKitProvider",
    );
  }

  const getTools = typeof tools === "function" ? tools : () => tools;

  $effect(() => {
    const core = context.copilotkit;
    const listed = getTools();

    // Collapse duplicate (agentId, name) pairs: the last entry wins, matching
    // registerFrontendTool's override behavior, and cleanup removes each pair
    // exactly once.
    const deduped = new SvelteMap<string, SvelteFrontendTool>();
    for (const tool of listed) {
      const key = `${tool.agentId ?? ""}:${tool.name}`;
      if (deduped.has(key)) {
        console.warn(
          `Tool '${tool.name}' is listed more than once for agent '${tool.agentId || "global"}'. Using the last entry.`,
        );
      }
      deduped.set(key, tool);
    }

    const registered: {
      tool: SvelteFrontendTool;
      renderer?: SvelteToolCallRenderer<unknown>;
    }[] = [];

    for (const tool of deduped.values()) {
      if (core.getTool({ toolName: tool.name, agentId: tool.agentId })) {
        console.warn(
          `Tool '${tool.name}' already exists for agent '${tool.agentId || "global"}'. Overriding with latest registration.`,
        );
      }
      core.addHookFrontendTool(tool);

      const renderer = tool.render
        ? ({
            name: tool.name,
            args: tool.parameters,
            agentId: tool.agentId,
            render: tool.render,
          } as SvelteToolCallRenderer<unknown>)
        : undefined;
      if (renderer) core.addHookRenderToolCall(renderer);

      registered.push({ tool, renderer });
    }

    return () => {
      for (const { tool, renderer } of registered) {
        core.removeHookFrontendTool(tool.name, tool.agentId, tool);
        if (renderer) {
          core.removeHookRenderToolCall(tool.name, tool.agentId, renderer);
        }
      }
    };
  });
}
