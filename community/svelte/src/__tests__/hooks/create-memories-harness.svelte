<script lang="ts">
  import { setContext } from "svelte";
  import { createMemories } from "../../hooks/create-memories.svelte";
  import {
    COPILOT_KIT_KEY,
    type CopilotKitContextValue,
  } from "../../providers/context";

  let { context }: { context: CopilotKitContextValue } = $props();

  // svelte-ignore state_referenced_locally
  setContext(COPILOT_KIT_KEY, context);

  const memoriesResult = createMemories();
  const rendered = $derived(
    JSON.stringify({
      memories: memoriesResult.memories,
      isLoading: memoriesResult.isLoading,
      error: memoriesResult.error?.message ?? null,
      isAvailable: memoriesResult.isAvailable,
      realtimeStatus: memoriesResult.realtimeStatus,
    }),
  );
</script>

<output data-testid="memories">{rendered}</output>
<button data-testid="refresh" onclick={() => void memoriesResult.refresh()}
  >Refresh</button
>
<button
  data-testid="add"
  onclick={() =>
    void memoriesResult.addMemory({
      content: "remember this",
      kind: "topical",
    })}
  >Add</button
>
<button
  data-testid="remove"
  onclick={() => void memoriesResult.removeMemory("memory-1")}
  >Remove</button
>
