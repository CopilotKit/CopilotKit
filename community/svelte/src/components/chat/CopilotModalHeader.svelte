<script lang="ts">
  import { useCopilotChatConfiguration } from "../../providers/useCopilotChatConfiguration";
  import { IconList, IconX } from "../icons";

  let {
    title,
    titleId,
    labels,
    onClose,
    onOpenThreads,
    showThreadsButton,
  }: {
    title?: string;
    titleId?: string;
    labels?: Record<string, string>;
    onClose?: () => void;
    onOpenThreads?: () => void;
    showThreadsButton?: boolean;
  } = $props();

  const configuration = useCopilotChatConfiguration();
  const mergedLabels = $derived({
    ...configuration?.labels,
    ...labels,
  } as Record<string, string>);

  const resolvedTitle = $derived(
    title ?? mergedLabels.modalHeaderTitle ?? "CopilotKit Chat",
  );
  const threadsVisible = $derived(
    showThreadsButton ?? configuration?.drawerRegistered ?? false,
  );

  function close() {
    if (onClose) {
      onClose();
    } else {
      configuration?.setModalOpen(false);
    }
  }

  function openThreads() {
    if (onOpenThreads) {
      onOpenThreads();
    } else {
      configuration?.setDrawerOpen(true);
    }
  }
</script>

<header class="copilotkit-modal-header">
  {#if threadsVisible}
    <button
      type="button"
      class="copilotkit-modal-header-icon-button"
      aria-label={mergedLabels.modalHeaderThreadsButtonLabel ?? "Open threads"}
      onclick={openThreads}
    >
      <IconList class="cpk:size-4" />
    </button>
  {/if}
  <h3 id={titleId} class="copilotkit-modal-header-title">{resolvedTitle}</h3>
  <button
    type="button"
    class="copilotkit-modal-header-icon-button"
    aria-label={mergedLabels.modalHeaderCloseButtonLabel ?? "Close"}
    onclick={close}
  >
    <IconX class="cpk:size-4" />
  </button>
</header>

<style>
  .copilotkit-modal-header {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 12px 16px;
    border-bottom: 1px solid #e5e7eb;
    background: #fff;
  }

  .copilotkit-modal-header-title {
    flex: 1;
    margin: 0;
    font-size: 14px;
    font-weight: 600;
    color: #111827;
  }

  .copilotkit-modal-header-icon-button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 30px;
    height: 30px;
    padding: 0;
    border: none;
    border-radius: 8px;
    background: transparent;
    color: #4b5563;
    cursor: pointer;
  }

  .copilotkit-modal-header-icon-button:hover {
    background: #f3f4f6;
    color: #111827;
  }
</style>
