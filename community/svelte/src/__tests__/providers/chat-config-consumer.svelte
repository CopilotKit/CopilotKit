<script lang="ts">
  import { useCopilotChatConfiguration } from "../../providers/useCopilotChatConfiguration";

  const config = useCopilotChatConfiguration();
  const rendered = $derived(
    JSON.stringify(
      config
        ? {
            agentId: config.agentId,
            threadId: config.threadId,
            explicit: config.hasExplicitThreadId,
            labels: config.labels,
            modalOpen: config.isModalOpen,
            drawerOpen: config.drawerOpen,
            drawerRegistered: config.drawerRegistered,
          }
        : null,
    ),
  );

  let releaseDrawer: (() => void) | undefined;
</script>

<output data-testid="config">{rendered}</output>
<button
  data-testid="select"
  onclick={() => config?.setActiveThreadId("thread-b")}
  >Select b</button
>
<button data-testid="new" onclick={() => config?.startNewThread()}
  >New thread</button
>
<button
  data-testid="toggle-modal"
  onclick={() => config?.setModalOpen(!config.isModalOpen)}>Toggle modal</button
>
<button
  data-testid="toggle-drawer"
  onclick={() => config?.setDrawerOpen(!config.drawerOpen)}
  >Toggle drawer</button
>
<button
  data-testid="register-drawer"
  onclick={() => {
    releaseDrawer?.();
    releaseDrawer = config?.registerDrawer();
  }}>Register drawer</button
>
<button
  data-testid="release-drawer"
  onclick={() => {
    releaseDrawer?.();
    releaseDrawer = undefined;
  }}>Release drawer</button
>
