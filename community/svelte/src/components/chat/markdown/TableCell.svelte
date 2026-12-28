<script lang="ts">
  import type { Snippet } from "svelte";

  let {
    header = false,
    align = null,
    children,
  }: {
    header?: boolean;
    align?: "left" | "center" | "right" | null;
    children?: Snippet;
  } = $props();

  const style = $derived(align ? `text-align: ${align};` : undefined);
</script>

{#if header}
  <th data-streamdown="table-header-cell" {style}>
    {#if children}
      {@render children()}
    {/if}
  </th>
{:else}
  <td data-streamdown="table-cell" {style}>
    {#if children}
      {@render children()}
    {/if}
  </td>
{/if}
