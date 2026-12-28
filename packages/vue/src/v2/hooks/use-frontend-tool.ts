import { watch } from "vue";
import type { WatchSource } from "vue";
import { useCopilotKit } from "../providers/useCopilotKit";
import type { VueFrontendTool } from "../types";
import type { VueToolCallRenderer } from "../types";

const EMPTY_DEPS: WatchSource<unknown>[] = [];

const registrationsByCore = new WeakMap<object, Map<string, symbol>>();

function getRegistrations(core: object) {
  const registrations =
    registrationsByCore.get(core) ?? new Map<string, symbol>();
  registrationsByCore.set(core, registrations);
  return registrations;
}

/**
 * Registers a frontend tool and optional renderer with CopilotKit core.
 *
 * The tool registration is reactive to provided dependencies and is cleaned up
 * automatically when the current scope is disposed.
 *
 * @example
 * ```ts
 * useFrontendTool({
 *   name: "sayHello",
 *   parameters: z.object({ name: z.string() }),
 *   handler: async ({ name }) => `Hello ${name}`,
 * });
 * ```
 */
export function useFrontendTool<T extends Record<string, unknown>>(
  tool: VueFrontendTool<T>,
  deps?: WatchSource<unknown>[],
) {
  const { copilotkit } = useCopilotKit();
  const extraDeps = deps ?? EMPTY_DEPS;

  watch(
    [
      () => tool.name,
      () => tool.agentId,
      () => tool.available,
      // webmcp is commonly an object literal, so compare it by value to avoid
      // re-registering on identity churn while still reacting to real changes.
      () => JSON.stringify(tool.webmcp ?? null),
      () => extraDeps.length,
      ...extraDeps,
    ],
    (_newValues, _old, onCleanup) => {
      const core = copilotkit.value;
      const { name, agentId } = tool;
      const registrations = getRegistrations(core);
      const key = `${agentId ?? ""}\u0000${name}`;
      const registration = Symbol(name);

      if (core.getTool({ toolName: name, agentId })) {
        console.warn(
          `Tool '${name}' already exists for agent '${agentId || "global"}'. Overriding with latest registration.`,
        );
      }
      // getTool reads the live agentId, so it misses a tool that is about to move off this key.
      core.removeHookFrontendTool(name, agentId);
      core.addTool(tool);
      registrations.set(key, registration);

      // The render function is registered even when tool.parameters is
      // undefined — tools like HITL confirm dialogs have no parameters
      // but still need their UI rendered in the chat.
      if (tool.render) {
        core.addHookRenderToolCall({
          name,
          args: tool.parameters,
          agentId,
          render: tool.render,
        } as VueToolCallRenderer<unknown>);
      }

      onCleanup(() => {
        if (registrations.get(key) !== registration) return;
        registrations.delete(key);
        core.removeHookFrontendTool(name, agentId);
      });
    },
    { immediate: true },
  );
}
