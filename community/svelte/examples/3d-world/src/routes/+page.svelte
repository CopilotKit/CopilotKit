<script lang="ts">
  import { CopilotKitProvider } from "@copilotkit/svelte";
  import WorldExperience from "$lib/WorldExperience.svelte";
</script>

<CopilotKitProvider runtimeUrl="/api/copilotkit" showDevConsole={false}>
  <WorldExperience />
</CopilotKitProvider>

<style>
  :global(html, body) {
    height: 100%;
  }

  :global(body) {
    margin: 0;
    overflow: hidden;
    background: #0b1220;
    font-family:
      -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
</style>
