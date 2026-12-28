<script lang="ts">
  import type { Snippet } from "svelte";

  let { children }: { children?: Snippet } = $props();
</script>

<tr data-streamdown="table-row">
  {#if children}
    {@render children()}
  {/if}
</tr>
