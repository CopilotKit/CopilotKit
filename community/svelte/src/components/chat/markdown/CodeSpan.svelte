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

  // Some markdown parsers hand over the raw token including the fence
  // backticks. Trim them so inline code renders as plain text.
  function stripFence(value: string): string {
    return value.replace(/^`+/, "").replace(/`+$/, "");
  }

  const content = $derived(
    typeof text === "string" ? stripFence(text) : stripFence(raw ?? ""),
  );
</script>

<code data-streamdown="inline-code">
  {#if typeof text === "string" || raw !== undefined}
    {content}
  {:else if children}
    {@render children()}
  {/if}
</code>
