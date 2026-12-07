<script lang="ts">
  import type { Snippet } from "svelte";

  let { children }: { children?: Snippet } = $props();
</script>

<thead data-streamdown="table-header">
  {#if children}
    {@render children()}
  {/if}
</thead>
