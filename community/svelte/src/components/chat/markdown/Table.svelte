<script lang="ts">
  import type { Snippet } from "svelte";

  let { children }: { children?: Snippet } = $props();
</script>

<div data-streamdown="table-wrapper">
  <div class="cpk:overflow-x-auto">
    <table data-streamdown="table">
      {#if children}
        {@render children()}
      {/if}
    </table>
  </div>
</div>
