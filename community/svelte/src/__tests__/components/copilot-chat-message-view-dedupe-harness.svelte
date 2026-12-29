<script lang="ts">
  import type { Message } from "@ag-ui/core";
  import CopilotChatMessageView from "../../components/chat/CopilotChatMessageView.svelte";
  import CopilotKitProvider from "../../providers/CopilotKitProvider.svelte";

  let { messages }: { messages: Message[] } = $props();
</script>

<CopilotKitProvider agents__unsafe_dev_only={{}}>
  <CopilotChatMessageView {messages} isRunning={false} />
</CopilotKitProvider>
