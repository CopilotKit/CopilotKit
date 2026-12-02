<script lang="ts">
  import { getDownloadFilename, getLanguageLabel, highlightCode } from "./highlight";
  import { IconCheck, IconCopy, IconDownload } from "../../icons";

  let {
    lang = "",
    text = "",
  }: {
    lang?: string;
    text?: string;
  } = $props();

  let copied = $state(false);
  let copiedTimeout: ReturnType<typeof setTimeout> | null = null;

  const language = $derived(getLanguageLabel(lang));
  const highlighted = $derived(highlightCode(text, lang));

  async function copyCode() {
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
      if (copiedTimeout) clearTimeout(copiedTimeout);
      copiedTimeout = setTimeout(() => {
        copied = false;
      }, 2000);
    } catch {
      copied = false;
    }
  }

  function downloadCode() {
    if (typeof document === "undefined") return;
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = getDownloadFilename(lang);
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }
</script>

<div data-streamdown="code-block">
  <div data-streamdown="code-block-header">
    <span data-testid="copilot-code-block-language">{language}</span>
    <div class="cpk:flex cpk:items-center cpk:gap-1">
      <button
        type="button"
        data-streamdown="code-block-copy-button"
        data-testid="copilot-code-block-copy"
        aria-label={copied ? "Copied" : "Copy code"}
        title={copied ? "Copied" : "Copy code"}
        onclick={copyCode}
      >
        {#if copied}
          <IconCheck class="cpk:size-4" />
        {:else}
          <IconCopy class="cpk:size-4" />
        {/if}
      </button>
      <button
        type="button"
        data-streamdown="code-block-download-button"
        data-testid="copilot-code-block-download"
        aria-label="Download code"
        title="Download code"
        onclick={downloadCode}
      >
        <IconDownload class="cpk:size-4" />
      </button>
    </div>
  </div>
  <pre data-streamdown="code-block-body"><!-- eslint-disable-next-line svelte/no-at-html-tags -- highlight.js escapes the source before wrapping tokens -->
    <code class="hljs">{@html highlighted}</code></pre>
</div>
