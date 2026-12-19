<script lang="ts">
  import { setContext } from "svelte";
  import { registerFrontendTools } from "../../hooks/register-frontend-tools.svelte";
  import {
    COPILOT_KIT_KEY,
    type CopilotKitContextValue,
  } from "../../providers/context";
  import type { SvelteFrontendTool } from "../../types";

  let { context }: { context: CopilotKitContextValue } = $props();

  // svelte-ignore state_referenced_locally
  setContext(COPILOT_KIT_KEY, context);

  let tools = $state<SvelteFrontendTool[]>([
    { name: "alpha", description: "Alpha", handler: async () => "a" },
    {
      name: "beta",
      description: "Beta",
      handler: async () => "b",
      render: () => "rendered",
    },
  ]);

  registerFrontendTools(() => tools);
</script>

<button
  data-testid="remove-alpha"
  onclick={() => {
    tools = tools.filter((tool) => tool.name !== "alpha");
  }}>Remove alpha</button
>
<button
  data-testid="add-gamma"
  onclick={() => {
    tools = [
      ...tools,
      { name: "gamma", description: "Gamma", handler: async () => "g" },
    ];
  }}>Add gamma</button
>
<button
  data-testid="duplicate"
  onclick={() => {
    tools = [
      ...tools,
      { name: "alpha", description: "Alpha 2", handler: async () => "a2" },
    ];
  }}>Duplicate alpha</button
>
<button data-testid="clear" onclick={() => (tools = [])}>Clear</button>
