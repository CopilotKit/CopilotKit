<script lang="ts">
  import { tick } from "svelte";
  import type { Message } from "@ag-ui/core";
  import type { Snippet } from "svelte";
  import CopilotChatMessage from "./CopilotChatMessage.svelte";
  import { deduplicateMessages } from "./deduplicate-messages";
  import { normalizeAutoScroll, type AutoScrollMode } from "./types";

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
