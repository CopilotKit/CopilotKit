<script lang="ts">
  import { createAgent, createAttachments, createSuggestions } from "../../hooks";
  import {
    DEFAULT_AGENT_ID,
    createAttachmentContent,
    randomUUID,
  } from "@copilotkit/shared";
  import type { AttachmentsConfig, InputContent } from "@copilotkit/shared";
  import type { Suggestion } from "@copilotkit/core";
  import type { AbstractAgent } from "@ag-ui/client";
  import type { UserMessage } from "@ag-ui/core";
  import { useCopilotKit } from "../../providers/useCopilotKit";
  import { setChatConfig, getChatConfig, ChatConfig } from "./chat-config-context.svelte";
  import CopilotChatView from "./CopilotChatView.svelte";
  import { dispatchAfterActiveRunSettles } from "./dispatch-after-active-run";
  import type { CopilotChatProps, CopilotChatInputMode, ToolsMenuItem } from "./types";

  function normalizeAttachmentsConfig(
    value: CopilotChatProps["attachments"],
  ): AttachmentsConfig | undefined {
    if (value === undefined || value === false) return undefined;
    if (value === true) return { enabled: true };
    return {
      ...value,
      enabled: value.enabled ?? true,
    };
  }

  let {
    agentId,
    threadId: explicitThreadId,
    throttleMs,
    autoScroll = true,
    welcomeScreen = true,
    inputValue: controlledInputValue,
    onInputChange,
    inputMode = "input" as CopilotChatInputMode,
    inputToolsMenu = [] as (ToolsMenuItem | "-")[],
    attachments: attachmentsProp,
    className = "",
  }: CopilotChatProps = $props();

  let generatedThreadId = $state(randomUUID());
  // A surrounding CopilotChatConfigurationProvider owns the agent/thread and
  // exposes imperative switching for satellites like the threads drawer. With
  // no provider, CopilotChat owns the configuration for its own subtree.
  const parentConfig = getChatConfig();
  // svelte-ignore state_referenced_locally
  const chatConfig =
    parentConfig ??
    new ChatConfig(
      agentId ?? DEFAULT_AGENT_ID,
      explicitThreadId ?? generatedThreadId,
      explicitThreadId !== undefined,
    );
  if (!parentConfig) {
    setChatConfig(chatConfig);
  }
  let resolvedThreadId = $derived(
    explicitThreadId ?? chatConfig.threadId ?? generatedThreadId,
  );
  let hasExplicitThreadId = $derived(
    explicitThreadId !== undefined || chatConfig.hasExplicitThreadId,
  );
  let resolvedAgentId = $derived(
    agentId ?? (chatConfig.agentId || DEFAULT_AGENT_ID),
  );
  let attachmentsConfig = $derived(normalizeAttachmentsConfig(attachmentsProp));

  let agentHandle = $state<ReturnType<typeof createAgent> | null>(null);
  let suggestionsHandle = $state<ReturnType<typeof createSuggestions> | null>(null);

  $effect.pre(() => {
    const id = resolvedAgentId;
    // Bind to the shared agent, as React's CopilotChat does, so every
    // createAgent({ agentId }) in the app sees this chat's conversation.
    // The chat's thread is written onto that agent below.
    agentHandle = createAgent({ agentId: id, throttleMs });
    suggestionsHandle = createSuggestions({ agentId: id });
  });

  // Keep a self-owned configuration in sync with props. A parent provider owns
  // its own agent/thread state, so the chat never clobbers it.
  $effect.pre(() => {
    if (parentConfig) return;
    chatConfig.agentId = resolvedAgentId;
    chatConfig.threadId = resolvedThreadId;
    chatConfig.hasExplicitThreadId = hasExplicitThreadId;
  });

  let { copilotkit } = useCopilotKit();
  let agent = $derived(agentHandle?.agent ?? null);

  // Keep the shared agent on this chat's thread. When the thread changes on
  // the same agent, detach the old thread's run and clear what it left behind,
  // so the new thread does not show the previous conversation.
  let boundThread: { agent: AbstractAgent; threadId: string } | null = null;
  $effect.pre(() => {
    const activeAgent = agent;
    const threadId = resolvedThreadId;
    if (!activeAgent) return;
    const previous = boundThread;
    boundThread = { agent: activeAgent, threadId };
    if (activeAgent.threadId === threadId) return;
    activeAgent.threadId = threadId;
    if (previous?.agent === activeAgent && previous.threadId !== threadId) {
      void activeAgent.detachActiveRun().catch((error: unknown) => {
        console.error("CopilotChat: detachActiveRun failed", error);
      });
      activeAgent.setMessages([]);
      activeAgent.setState({});
    }
  });
  let messages = $derived(agentHandle?.messages ?? []);
  let isRunning = $derived(agentHandle?.isRunning ?? false);
  let suggestions = $derived(suggestionsHandle?.suggestions ?? []);
  let sendError = $state<string | null>(null);
  let sentMessageId = $state<string | null>(null);

  // Reactive config via getter so prop updates flow into the hook without
  // re-creating it. Refs bind through Svelte actions (see markup below).
  const attachmentsHandle = createAttachments({
    config: () => attachmentsConfig,
  });
  let selectedAttachments = $derived(attachmentsHandle.attachments);
  let attachmentsEnabled = $derived(attachmentsHandle.enabled);
  let dragOver = $derived(attachmentsHandle.dragOver);

  function handleAddFile() {
    if (!attachmentsEnabled) return;
    // Defer one tick so any open menu closes before the picker opens.
    setTimeout(() => {
      attachmentsHandle.fileInputRef?.click();
    }, 100);
  }

  async function sendMessage(value: string, includeAttachments = false) {
    const activeAgent = agent;
    if (!activeAgent) return;
    sendError = null;

    try {
      await dispatchAfterActiveRunSettles(activeAgent, async () => {
        if (includeAttachments && selectedAttachments.some((a) => a.status === "uploading")) {
          sendError = "Wait for attachments to finish uploading before sending.";
          return;
        }

        const ready = includeAttachments
          ? attachmentsHandle.consumeAttachments()
          : [];
        const messageId = randomUUID();
        if (ready.length > 0) {
          const contentParts: InputContent[] = [];
          if (value.trim()) {
            contentParts.push({ type: "text", text: value });
          }
          for (const attachment of ready) {
            contentParts.push(createAttachmentContent(attachment));
          }
          activeAgent.addMessage({
            id: messageId,
            role: "user",
            content: contentParts,
          } as UserMessage);
        } else {
          activeAgent.addMessage({
            id: messageId,
            role: "user",
            content: value,
          } as UserMessage);
        }

        sentMessageId = messageId;
        await copilotkit.runAgent({ agent: activeAgent });
      });
    } catch (error) {
      console.error("CopilotChat: runAgent failed after sending a message", error);
      sendError = "The message could not be sent. Please try again.";
    }
  }

  function handleSubmitMessage(value: string) {
    return sendMessage(value, true);
  }

  function handleStop() {
    if (agent) {
      copilotkit.stopAgent({ agent });
    }
  }

  function handleInputChange(value: string) {
    onInputChange?.(value);
  }

  function handleSelectSuggestion(suggestion: Suggestion) {
    return sendMessage(suggestion.message);
  }
</script>

<div
  data-copilotkit
  class="copilotkit-chat {className}"
  use:attachmentsHandle.containerAction
>
  {#if sendError}
    <p class="copilotkit-chat-error" role="alert">{sendError}</p>
  {/if}
  {#if attachmentsEnabled}
    <input
      type="file"
      multiple
      use:attachmentsHandle.fileInputAction
      onchange={(e) => void attachmentsHandle.handleFileUpload(e)}
      accept={attachmentsConfig?.accept ?? "*/*"}
      style="display: none"
      data-testid="copilot-file-input"
    />
  {/if}
  <CopilotChatView
    messages={messages}
    {isRunning}
    {autoScroll}
    {sentMessageId}
    {welcomeScreen}
    suggestions={suggestions}
    attachments={selectedAttachments}
    {dragOver}
    inputValue={controlledInputValue}
    {inputMode}
    inputToolsMenu={inputToolsMenu}
    onSubmitMessage={handleSubmitMessage}
    onStop={handleStop}
    onInputChange={handleInputChange}
    onSelectSuggestion={handleSelectSuggestion}
    onRemoveAttachment={attachmentsEnabled ? attachmentsHandle.removeAttachment : undefined}
    onAddFile={attachmentsEnabled ? handleAddFile : undefined}
    onDragOver={attachmentsEnabled ? attachmentsHandle.handleDragOver : undefined}
    onDragLeave={attachmentsEnabled ? attachmentsHandle.handleDragLeave : undefined}
    onDrop={attachmentsEnabled ? attachmentsHandle.handleDrop : undefined}
  />
</div>

<style>
  .copilotkit-chat {
    display: flex;
    flex-direction: column;
    height: 100%;
    overflow: hidden;
  }

  .copilotkit-chat-error {
    margin: 0;
    padding: 8px 12px;
    color: #b91c1c;
    background: #fef2f2;
    font-size: 0.875rem;
  }
</style>
