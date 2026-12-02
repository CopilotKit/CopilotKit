<script lang="ts">
  let {
    text,
    raw,
    children,
  }: {
    text?: string;
    raw?: string;
    children?: import("svelte").Snippet;
  } = $props();

  const content = $derived(
    typeof text === "string" ? text : (raw ?? "").replace(/`/g, ""),
  );
</script>

<code data-streamdown="inline-code">
  {#if typeof text === "string" || raw !== undefined}
    {content}
  {:else if children}
    {@render children()}
  {/if}
</code>
