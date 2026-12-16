<script lang="ts">
  import { tick, getContext } from "svelte";
  import type { Message } from "@ag-ui/core";
  import type { Snippet } from "svelte";
  import CopilotChatMessage from "./CopilotChatMessage.svelte";
  import { deduplicateMessages } from "./deduplicate-messages";
  import { normalizeAutoScroll, type AutoScrollMode } from "./types";
  import {
    COPILOT_KIT_KEY,
    type CopilotKitContextValue,
  } from "../../providers/context";
  import { getChatConfig } from "./chat-config-context.svelte";
  import type {
    SvelteActivityMessageRenderer,
    SvelteCustomMessageRenderer,
  } from "../../types";

  let {
    messages = [] as Message[],
    isRunning = false,
    autoScroll = true as AutoScrollMode | boolean,
    sentMessageId = null,
    footer,
  }: {
    messages?: Message[];
    isRunning?: boolean;
    autoScroll?: AutoScrollMode | boolean;
    sentMessageId?: string | null;
    footer?: Snippet;
  } = $props();

  // Renderer lists are subscribed once per view (not per message) so mounting
  // new messages never adds core subscriptions.
  const context = getContext<CopilotKitContextValue | null>(COPILOT_KIT_KEY);
  const copilotkit = context?.copilotkit;
  const chatConfig = getChatConfig();

  let renderCustomMessages = $state<SvelteCustomMessageRenderer[]>([]);
  let renderActivityMessages = $state<
    SvelteActivityMessageRenderer<unknown>[]
  >([]);
  // Bumped when the chat agent emits state/run updates so custom renderers
  // re-resolve stateSnapshot. One view-level agent subscription (not per
  // message), switched reactively as the chat agent changes.
  let stateVersion = $state(0);

  $effect(() => {
    if (!copilotkit || typeof copilotkit.subscribe !== "function") return;
    const core = copilotkit;
    renderCustomMessages = [...(core.renderCustomMessages ?? [])];
    renderActivityMessages = [...(core.renderActivityMessages ?? [])];
    const subCustom = core.subscribe({
      onRenderCustomMessagesChanged: (event) => {
        renderCustomMessages = [...(event.renderCustomMessages ?? [])];
      },
    });
    const subActivity = core.subscribe({
      onRenderActivityMessagesChanged: (event) => {
        renderActivityMessages = [...(event.renderActivityMessages ?? [])];
      },
    });
    return () => {
      subCustom.unsubscribe();
      subActivity.unsubscribe();
    };
  });

  // View-level agent subscription so stateSnapshot-dependent custom renderers
  // refresh on state changes. Tracks the reactive chat agent id, so switching
  // chats re-subscribes exactly once; per-message components never subscribe.
  $effect(() => {
    const agentId = chatConfig?.agentId;
    if (!copilotkit || !agentId) return;
    const agent =
      typeof copilotkit.getAgent === "function"
        ? copilotkit.getAgent(agentId)
        : undefined;
    if (!agent || typeof agent.subscribe !== "function") return;
    const subscription = agent.subscribe({
      onStateChanged: () => {
        stateVersion += 1;
      },
    });
    return () => subscription.unsubscribe();
  });

  let container: HTMLDivElement | undefined = $state();
  const autoScrollMode = $derived(normalizeAutoScroll(autoScroll));
  const deduplicatedMessages = $derived(deduplicateMessages(messages));
  let handledSentMessageId: string | null = null;

  $effect(() => {
    const messageCount = messages.length;
    const deduplicatedCount = deduplicatedMessages.length;
    if (
      typeof process !== "undefined" &&
      process.env?.NODE_ENV === "development" &&
      deduplicatedCount < messageCount
    ) {
      console.warn(
        `CopilotChatMessageView: Deduplicated ${messageCount - deduplicatedCount} message(s) with duplicate IDs.`,
      );
    }
  });

  $effect(() => {
    if (!container) return;
    if (autoScrollMode === "pin-to-bottom") {
      void deduplicatedMessages;
      void isRunning;
      queueMicrotask(() => {
        if (!container) return;
        container.scrollTop = container.scrollHeight;
      });
    } else if (
      autoScrollMode === "pin-to-send" &&
      sentMessageId &&
      sentMessageId !== handledSentMessageId
    ) {
      handledSentMessageId = sentMessageId;
      void tick().then(() => {
        const sentMessage = [...(container?.querySelectorAll<HTMLElement>(
          "[data-message-id]",
        ) ?? [])].find((element) => element.dataset.messageId === sentMessageId);
        if (sentMessage && container) {
          const containerTop = container.getBoundingClientRect().top;
          const messageTop = sentMessage.getBoundingClientRect().top;
          container.scrollTop += messageTop - containerTop;
        }
      });
    }
  });
</script>

<div bind:this={container} class="copilotkit-message-list">
  <div class="copilotkit-message-list-padding cpk:px-4">
    <div class="copilotkit-message-list-inner cpk:w-full cpk:max-w-3xl cpk:mx-auto">
      {#each deduplicatedMessages as msg (msg.id)}
        <CopilotChatMessage
          message={msg}
          messages={deduplicatedMessages}
          {isRunning}
          {renderCustomMessages}
          {renderActivityMessages}
          stateVersion={stateVersion}
        />
      {/each}
      {#if footer}
        <div class="copilotkit-message-list-footer cpk:mt-4">
          {@render footer()}
        </div>
      {/if}
    </div>
  </div>
</div>

<style>
  .copilotkit-message-list {
    flex: 1;
    overflow-y: auto;
    padding: 8px 0;
  }
</style>
