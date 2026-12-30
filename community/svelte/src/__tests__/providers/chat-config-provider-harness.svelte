<script lang="ts">
  import CopilotChatConfigurationProvider from "../../providers/CopilotChatConfigurationProvider.svelte";
  import Consumer from "./chat-config-consumer.svelte";

  let {
    agentId,
    threadId,
    labels,
  }: {
    agentId?: string;
    threadId?: string;
    labels?: Record<string, string>;
  } = $props();
</script>

<CopilotChatConfigurationProvider {agentId} {threadId} {labels}>
  <Consumer />
</CopilotChatConfigurationProvider>
