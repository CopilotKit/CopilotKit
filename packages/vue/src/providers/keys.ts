import type { ComputedRef, InjectionKey, Ref, ShallowRef } from "vue";
import type { CopilotKitCoreVue } from "../lib/vue-core";
import type { CopilotChatConfigurationValue } from "./types";
import type { SandboxFunction } from "../types";
import type { MCPAppsOptions } from "./CopilotKitProvider.types";

export interface CopilotKitContextValue {
  copilotkit: ShallowRef<CopilotKitCoreVue>;
  executingToolCallIds: Ref<ReadonlySet<string>>;
  /**
   * Host-side MCP Apps options from `<CopilotKitProvider :mcp-apps="...">`.
   * Optional, so a custom provider (tests, other hosts) may leave it out.
   */
  mcpApps?: ComputedRef<MCPAppsOptions | undefined>;
}

export const CopilotKitKey: InjectionKey<CopilotKitContextValue> =
  Symbol("CopilotKit");

export const CopilotChatConfigurationKey: InjectionKey<
  ComputedRef<CopilotChatConfigurationValue>
> = Symbol("CopilotChatConfiguration");

export const SandboxFunctionsKey: InjectionKey<
  Ref<readonly SandboxFunction[]>
> = Symbol("SandboxFunctions");

export type VueInspectorOpenRequest = {
  messageId: string;
  threadId?: string;
  agentId?: string;
};

export type VueInspectorContextValue = {
  isInspectorEnabled: ComputedRef<boolean>;
  openInspector: (request: VueInspectorOpenRequest) => void;
};

export const InspectorKey: InjectionKey<VueInspectorContextValue> = Symbol(
  "CopilotKitInspector",
);

export interface CopilotStyleOptions {
  /** CSP nonce for the `<style>` tag. */
  nonce?: string;
  /** `false` when the app loads `@copilotkit/core/styles.css` itself. */
  inject: boolean;
}

/** Passes the provider's style options to `<CopilotKitStyles>`. */
export const CopilotStyleOptionsKey: InjectionKey<
  ComputedRef<CopilotStyleOptions>
> = Symbol("CopilotStyleOptions");
