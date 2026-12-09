<script lang="ts">
  import type { AbstractAgent } from "@ag-ui/client";
  import type { AssistantMessage, Message } from "@ag-ui/core";
  import { CopilotKitCoreRuntimeConnectionStatus } from "@copilotkit/core";
  import { setContext } from "svelte";
  import CopilotChat from "../../components/chat/CopilotChat.svelte";
  import type { CopilotKitCoreSvelte } from "../../lib/svelte-core";
  import {
    COPILOT_KIT_KEY,
    type CopilotKitContextValue,
  } from "../../providers/context";

  class TestAgent {
    agentId = "default";
    messages: Message[] = [
      {
        id: "assistant-1",
        role: "assistant",
        content: "First occurrence",
      } satisfies AssistantMessage,
      {
        id: "assistant-1",
        role: "assistant",
        content: "Second occurrence",
      } satisfies AssistantMessage,
    ];
    state = {};
    isRunning = false;
    threadId?: string;

    clone() {
      return new TestAgent();
    }

    setMessages() {}
    setState() {}
    subscribe() {
      return { unsubscribe() {} };
    }
  }

  const agents = { default: new TestAgent() } as unknown as Record<
    string,
    AbstractAgent
  >;
  const core = {
    agents,
    runtimeConnectionStatus: CopilotKitCoreRuntimeConnectionStatus.Connected,
    runtimeUrl: undefined,
    runtimeTransport: "auto",
    headers: {},
    getAgent: (id: string) => agents[id],
    subscribeToAgentWithOptions: (agent: AbstractAgent, subscriber: object) =>
      agent.subscribe(subscriber),
    getSuggestions: () => ({ suggestions: [], isLoading: false }),
    subscribe: () => ({ unsubscribe() {} }),
  } as unknown as CopilotKitCoreSvelte;
  const context = {
    copilotkit: core,
    executingToolCallIds: new Set<string>(),
    agents,
    runtimeConnectionStatus: core.runtimeConnectionStatus,
    runtimeUrl: core.runtimeUrl,
    runtimeTransport: core.runtimeTransport,
    headers: core.headers,
    threadEndpoints: undefined,
    intelligence: undefined,
    licenseStatus: undefined,
  } as CopilotKitContextValue;

  setContext(COPILOT_KIT_KEY, context);
</script>

<CopilotChat welcomeScreen={false} />
