<script lang="ts">
  import { setContext } from "svelte";
  import CopilotChatConfigurationProvider from "../../providers/CopilotChatConfigurationProvider.svelte";
  import {
    COPILOT_KIT_KEY,
    type CopilotKitContextValue,
  } from "../../providers/context";
  import CopilotThreadsDrawer from "../../components/chat/CopilotThreadsDrawer.svelte";
  import Consumer from "../providers/chat-config-consumer.svelte";

  let {
    context,
    onLicensed,
    onCollapseChange,
  }: {
    context: CopilotKitContextValue;
    onLicensed?: () => void;
    onCollapseChange?: (collapsed: boolean) => void;
  } = $props();

  // svelte-ignore state_referenced_locally
  setContext(COPILOT_KIT_KEY, context);
</script>

<CopilotChatConfigurationProvider agentId="agent-a">
  <Consumer />
  <CopilotThreadsDrawer
    recentLabel="Recent"
    licenseUrl="https://example.com/upgrade"
    {onLicensed}
    {onCollapseChange}
  />
</CopilotChatConfigurationProvider>
