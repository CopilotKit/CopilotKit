<script lang="ts">
  import {
    CopilotChat,
    CopilotThreadsDrawer,
    useCopilotChatConfiguration,
  } from "@copilotkit/svelte";
  import type { CopilotChatProps } from "@copilotkit/svelte";

  let { ...chatProps }: CopilotChatProps = $props();

  // Reads the configuration exposed by the surrounding
  // CopilotChatConfigurationProvider — the same object the drawer mutates when
  // a thread is picked or a new one starts.
  const configuration = useCopilotChatConfiguration();

  function toggleDrawer() {
    configuration?.setDrawerOpen(!configuration.drawerOpen);
  }
</script>

<div class="threads-chat">
  <CopilotThreadsDrawer
    label="Conversations"
    recentLabel="Recent conversations"
    collapsible={true}
  />
  <div class="chat-column">
    <div class="chat-toolbar">
      <button
        type="button"
        class="threads-button"
        aria-pressed={configuration?.drawerOpen ?? false}
        onclick={toggleDrawer}
      >
        Threads
      </button>
      <span class="agent-label">
        Agent: {configuration?.agentId ?? "default"}
      </span>
    </div>
    <div class="chat-body">
      <CopilotChat {...chatProps} />
    </div>
  </div>
</div>

<style>
  .threads-chat {
    flex: 1;
    min-height: 0;
    display: flex;
    overflow: hidden;
    background: #fff;
    border-radius: 12px;
    border: 1px solid #e2e8f0;
  }

  .chat-column {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }

  .chat-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 8px 12px;
    border-bottom: 1px solid #e2e8f0;
    background: #f8fafc;
  }

  .threads-button {
    padding: 6px 12px;
    border: 1px solid #cbd5e1;
    border-radius: 8px;
    background: #fff;
    color: #334155;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
  }

  .threads-button[aria-pressed="true"] {
    background: #3b82f6;
    border-color: #3b82f6;
    color: #fff;
  }

  .agent-label {
    font-size: 12px;
    color: #64748b;
  }

  .chat-body {
    flex: 1;
    min-height: 0;
    overflow: hidden;
    display: flex;
    flex-direction: column;
  }
</style>
