<script lang="ts">
  import { z } from "zod";
  import {
    CopilotChatConfigurationProvider,
    CopilotSidebar,
    CopilotPopup,
    configureSuggestions,
    connectAgentContext,
    registerComponent,
    registerDefaultToolCallRenderer,
    registerFrontendTool,
    registerFrontendTools,
  } from "@copilotkit/svelte";
  import ThreadsChat from "./ThreadsChat.svelte";
  import MemoriesPanel from "./MemoriesPanel.svelte";

  type Tab = "chat" | "sidebar" | "popup" | "memories";
  let activeTab = $state<Tab>("chat");

  connectAgentContext({
    description: "The user is testing the Svelte CopilotKit package on the chat demo page.",
    get value() {
      return activeTab;
    },
  });

  registerFrontendTool({
    name: "showToast",
    description: "Show a toast notification to the user",
    parameters: z.object({
      message: z.string().describe("The message to display"),
      type: z.enum(["success", "error", "info"]).describe("The type of toast"),
    }),
    handler: async ({ message, type }) => {
      alert(`[${type.toUpperCase()}] ${message}`);
      return `Toast shown: ${message}`;
    },
  });

  // Batch registration: the list length changes at runtime, so pass a getter
  // instead of calling registerFrontendTool once per tool.
  const getCurrentTimeTool = {
    name: "getCurrentTime",
    description: "Get the current local time",
    parameters: z.object({}),
    handler: async () => new Date().toLocaleTimeString(),
  };
  const flipCoinTool = {
    name: "flipCoin",
    description: "Flip a coin and return heads or tails",
    parameters: z.object({}),
    handler: async () => (Math.random() < 0.5 ? "heads" : "tails"),
  };

  let extraToolEnabled = $state(false);
  let demoTools = $derived(
    extraToolEnabled
      ? [getCurrentTimeTool, flipCoinTool]
      : [getCurrentTimeTool],
  );

  registerFrontendTools(() => demoTools);

  // Fallback for tool calls without a name-matched renderer. `getCurrentTime`
  // and `flipCoin` above deliberately have no `render`, so their rows go
  // through this renderer.
  registerDefaultToolCallRenderer({
    render: ({ name, status }) => `🛠 ${name} · ${String(status)}`,
  });

  configureSuggestions({
    suggestions: [
      {
        title: "Show a weather card",
        message: "Show me a weather card for San Francisco",
      },
      {
        title: "Test a notification",
        message: "Show an info notification that says the Svelte SDK is working",
      },
      {
        title: "Check the time",
        message: "What time is it right now?",
      },
    ],
  });

  registerComponent({
    name: "showWeatherCard",
    description: "Display a compact weather card for a city",
    parameters: z.object({
      city: z.string().describe("The city to display"),
      temperature: z.number().describe("The current temperature in Celsius"),
      conditions: z.string().describe("A short weather description"),
    }),
    render: ({ city, temperature, conditions }) =>
      `☀️ ${city}: ${temperature}°C · ${conditions}`,
  });

  const tabs: { id: Tab; label: string }[] = [
    { id: "chat", label: "Chat" },
    { id: "sidebar", label: "Sidebar" },
    { id: "popup", label: "Popup" },
    { id: "memories", label: "Memories" },
  ];
</script>

<div class="demo">
  <nav class="tabs">
    {#each tabs as tab (tab.id)}
      <button
        class="tab"
        class:active={activeTab === tab.id}
        onclick={() => activeTab = tab.id}
      >
        {tab.label}
      </button>
    {/each}
  </nav>

  <div class="view">
    {#key activeTab}
      {#if activeTab === "chat"}
        <CopilotChatConfigurationProvider agentId="default">
          <div class="chat-panel">
            <ThreadsChat
              welcomeScreen={true}
              attachments={{ enabled: true }}
            />
          </div>
        </CopilotChatConfigurationProvider>
        <div class="tool-strip">
          <span class="tool-strip-label">Batch-registered tools</span>
          <code>getCurrentTime</code>
          {#if extraToolEnabled}
            <code>flipCoin</code>
          {/if}
          <button
            type="button"
            class="tool-toggle"
            onclick={() => extraToolEnabled = !extraToolEnabled}
          >
            {extraToolEnabled ? "Remove flipCoin" : "Add flipCoin"}
          </button>
        </div>
      {:else if activeTab === "sidebar"}
        <CopilotSidebar
          defaultOpen={true}
          welcomeScreen={true}
          attachments={{ enabled: true }}
        />
      {:else if activeTab === "popup"}
        <CopilotPopup
          defaultOpen={true}
          welcomeScreen={true}
          attachments={{ enabled: true }}
        />
      {:else if activeTab === "memories"}
        <MemoriesPanel />
      {/if}
    {/key}
  </div>
</div>

<style>
  .demo {
    flex: 1;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  .tabs {
    display: flex;
    gap: 4px;
    background: #fff;
    border-bottom: 1px solid #e2e8f0;
    padding: 8px 16px;
    flex-shrink: 0;
  }

  .tab {
    padding: 8px 20px;
    border: 1px solid #e2e8f0;
    border-radius: 8px;
    background: #f8fafc;
    color: #64748b;
    font-size: 14px;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .tab:hover {
    background: #f1f5f9;
    color: #334155;
  }

  .tab.active {
    background: #3b82f6;
    color: #fff;
    border-color: #3b82f6;
  }

  .view {
    flex: 1;
    overflow: hidden;
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .chat-panel {
    flex: 1;
    min-height: 0;
    background: #fff;
    border-radius: 12px;
    border: 1px solid #e2e8f0;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.05);
  }

  .tool-strip {
    flex-shrink: 0;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    border: 1px solid #e2e8f0;
    border-radius: 10px;
    background: #fff;
    font-size: 13px;
    color: #475569;
  }

  .tool-strip-label {
    font-weight: 600;
    color: #334155;
  }

  .tool-strip code {
    padding: 2px 8px;
    border-radius: 999px;
    background: #eff6ff;
    color: #1d4ed8;
    font-size: 12px;
  }

  .tool-toggle {
    margin-left: auto;
    padding: 5px 10px;
    border: 1px solid #cbd5e1;
    border-radius: 8px;
    background: #fff;
    color: #334155;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
  }
</style>
