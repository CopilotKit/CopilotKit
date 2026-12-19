import {
  ChatConfig,
  getChatConfig,
} from "../components/chat/chat-config-context.svelte";

/**
 * Reads the surrounding chat configuration.
 *
 * Returns `null` when there is no `CopilotChatConfigurationProvider` and no
 * `CopilotChat` above the caller. Prefer this over requiring a provider so
 * satellite components (threads drawer, custom headers) stay optional.
 */
export function useCopilotChatConfiguration(): ChatConfig | null {
  return getChatConfig() ?? null;
}
