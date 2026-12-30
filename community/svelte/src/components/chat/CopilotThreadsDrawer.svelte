<script lang="ts">
  import { onMount } from "svelte";
  import type { Snippet } from "svelte";
  import { DEFAULT_AGENT_ID } from "@copilotkit/shared";
  import {
    defineCopilotKitThreadsDrawer,
  } from "@copilotkit/web-components/threads-drawer";
  import type {
    CopilotKitThreadsDrawer as ThreadsDrawerElement,
    DrawerThread,
    OpenChangeDetail,
    RetryDetail,
    ThreadSelectedDetail,
    ArchiveDetail,
    UnarchiveDetail,
    DeleteDetail,
    CollapseChangeDetail,
  } from "@copilotkit/web-components/threads-drawer";
  import { createThreads } from "../../hooks/create-threads.svelte";
  import { useCopilotKit } from "../../providers/useCopilotKit";
  import { useCopilotChatConfiguration } from "../../providers/useCopilotChatConfiguration";
  import type { Thread } from "../../hooks/create-threads.svelte";

  interface Props {
    /** Agent whose threads to list. Defaults to the chat configuration agent. */
    agentId?: string;
    /** Override thread selection. When omitted the surrounding chat switches threads. */
    onThreadSelect?: (threadId: string) => void;
    /** Override "+ New". When omitted the surrounding chat starts a new thread. */
    onNewThread?: () => void;
    /** Called when the locked view's Upgrade CTA is clicked. */
    onLicensed?: () => void;
    /** Destination for the locked view's Upgrade CTA. */
    licenseUrl?: string;
    /** Per-row content, projected through `slot="row:{id}"`. */
    renderRow?: Snippet<[Thread]>;
    /** Accessible + default-header label for the drawer region. */
    label?: string;
    /** Heading for the "Recent Conversations" section. */
    recentLabel?: string;
    /** Whether the drawer offers a collapse toggle. */
    collapsible?: boolean;
    /** Reports the drawer's collapsed state. */
    onCollapseChange?: (collapsed: boolean) => void;
    /** Page size for thread pagination. */
    limit?: number;
    class?: string;
    "data-testid"?: string;
  }

  let {
    agentId,
    onThreadSelect,
    onNewThread,
    onLicensed,
    licenseUrl,
    renderRow,
    label,
    recentLabel,
    collapsible,
    onCollapseChange,
    limit,
    class: className = "",
    "data-testid": dataTestId = "copilot-threads-drawer",
  }: Props = $props();

  const context = useCopilotKit();
  const configuration = useCopilotChatConfiguration();

  const licenseStatus = $derived(context.licenseStatus);
  const licensePending = $derived(licenseStatus === undefined);
  const licensed = $derived(
    licenseStatus !== "none" &&
      licenseStatus !== "expired" &&
      licenseStatus !== "invalid",
  );

  const resolvedAgentId = $derived(
    agentId ?? configuration?.agentId ?? DEFAULT_AGENT_ID,
  );
  const activeThreadId = $derived(configuration?.threadId ?? null);

  const threadStore = createThreads({
    get agentId() {
      return resolvedAgentId;
    },
    includeArchived: true,
    get enabled() {
      return licensed;
    },
    get limit() {
      return limit;
    },
  });

  let mounted = $state(false);
  let localDrawerOpen = $state(false);
  let element = $state<ThreadsDrawerElement | null>(null);

  const drawerOpen = $derived(
    configuration ? configuration.drawerOpen : localDrawerOpen,
  );

  onMount(() => {
    defineCopilotKitThreadsDrawer();
    mounted = true;
  });

  $effect(() => {
    if (!configuration) return;
    return configuration.registerDrawer();
  });

  function toDrawerThread(thread: Thread): DrawerThread {
    return {
      id: thread.id,
      name: thread.name,
      archived: thread.archived,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
      ...(thread.lastRunAt !== undefined
        ? { lastRunAt: thread.lastRunAt }
        : {}),
    };
  }

  function findChatInput(origin: Element | null): HTMLElement | null {
    if (typeof document === "undefined") return null;
    const container = origin?.closest("[data-copilotkit]");
    const scoped = container?.querySelector<HTMLElement>("textarea");
    if (scoped) return scoped;
    return document.querySelector<HTMLElement>("textarea");
  }

  function selectThread(threadId: string) {
    if (onThreadSelect) {
      onThreadSelect(threadId);
    } else {
      configuration?.setActiveThreadId(threadId, { explicit: true });
    }
    findChatInput(element)?.focus();
  }

  function newThread() {
    threadStore.startNewThread();
    if (onNewThread) {
      onNewThread();
    } else {
      configuration?.startNewThread();
    }
  }

  function deleteThread(threadId: string) {
    const deletingActive = threadId === activeThreadId;
    void threadStore
      .deleteThread(threadId)
      .then(() => {
        if (deletingActive) newThread();
      })
      .catch((error: unknown) => {
        console.error("CopilotThreadsDrawer: deleteThread failed", error);
      });
  }

  $effect(() => {
    if (!element) return;

    element.threads = threadStore.threads.map(toDrawerThread);
    element.loading = threadStore.isLoading || licensePending;
    element.error = threadStore.listError?.message ?? null;
    element.activeThreadId = activeThreadId;
    element.licensed = licensed || licensePending;
    element.hasMore = threadStore.hasMoreThreads;
    element.fetchingMore = threadStore.isFetchingMoreThreads;
    element.fetchMoreError = threadStore.fetchMoreError?.message ?? null;
    element.open = drawerOpen;
    if (label !== undefined) element.label = label;
    if (licenseUrl !== undefined) element.licenseUrl = licenseUrl;
    if (collapsible !== undefined) element.collapsible = collapsible;
  });

  $effect(() => {
    if (!element) return;

    const handleThreadSelected = (event: Event) =>
      selectThread((event as CustomEvent<ThreadSelectedDetail>).detail.threadId);
    const handleNewThread = () => newThread();
    const handleArchive = (event: Event) => {
      const { threadId } = (event as CustomEvent<ArchiveDetail>).detail;
      void threadStore.archiveThread(threadId).catch((error: unknown) => {
        console.error("CopilotThreadsDrawer: archiveThread failed", error);
      });
    };
    const handleUnarchive = (event: Event) => {
      const { threadId } = (event as CustomEvent<UnarchiveDetail>).detail;
      void threadStore.unarchiveThread(threadId).catch((error: unknown) => {
        console.error("CopilotThreadsDrawer: unarchiveThread failed", error);
      });
    };
    const handleDelete = (event: Event) =>
      deleteThread((event as CustomEvent<DeleteDetail>).detail.threadId);
    const handleOpenChange = (event: Event) => {
      const { open } = (event as CustomEvent<OpenChangeDetail>).detail;
      if (configuration) {
        configuration.setDrawerOpen(open);
      } else {
        localDrawerOpen = open;
      }
    };
    const handleFilterChange = () => threadStore.refetchThreads();
    const handleRetry = (event: Event) => {
      const { scope } = (event as CustomEvent<RetryDetail>).detail;
      if (scope === "fetch-more") {
        threadStore.fetchMoreThreads();
      } else {
        threadStore.refetchThreads();
      }
    };
    const handleLicensed = () => onLicensed?.();
    const handleLoadMore = () => threadStore.fetchMoreThreads();
    const handleCollapseChange = (event: Event) =>
      onCollapseChange?.(
        (event as CustomEvent<CollapseChangeDetail>).detail.collapsed,
      );

    element.addEventListener("thread-selected", handleThreadSelected);
    element.addEventListener("new-thread", handleNewThread);
    element.addEventListener("archive", handleArchive);
    element.addEventListener("unarchive", handleUnarchive);
    element.addEventListener("delete", handleDelete);
    element.addEventListener("open-change", handleOpenChange);
    element.addEventListener("filter-change", handleFilterChange);
    element.addEventListener("retry", handleRetry);
    element.addEventListener("licensed", handleLicensed);
    element.addEventListener("load-more", handleLoadMore);
    element.addEventListener("collapse-change", handleCollapseChange);

    return () => {
      element?.removeEventListener("thread-selected", handleThreadSelected);
      element?.removeEventListener("new-thread", handleNewThread);
      element?.removeEventListener("archive", handleArchive);
      element?.removeEventListener("unarchive", handleUnarchive);
      element?.removeEventListener("delete", handleDelete);
      element?.removeEventListener("open-change", handleOpenChange);
      element?.removeEventListener("filter-change", handleFilterChange);
      element?.removeEventListener("retry", handleRetry);
      element?.removeEventListener("licensed", handleLicensed);
      element?.removeEventListener("load-more", handleLoadMore);
      element?.removeEventListener("collapse-change", handleCollapseChange);
    };
  });
</script>

{#if mounted}
  <copilotkit-threads-drawer
    bind:this={element}
    class={className}
    data-testid={dataTestId}
    {...(recentLabel !== undefined ? { "recent-label": recentLabel } : {})}
  >
    {#if renderRow}
      {#each threadStore.threads as thread (thread.id)}
        <div slot={`row:${thread.id}`}>
          {@render renderRow(thread)}
        </div>
      {/each}
    {/if}
  </copilotkit-threads-drawer>
{/if}
