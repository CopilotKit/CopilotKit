import { render, waitFor } from "@testing-library/svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import Harness from "./threads-drawer-harness.svelte";
import type { CopilotKitContextValue } from "../../providers/context";

const mocks = vi.hoisted(() => {
  const store = {
    threads: [
      {
        id: "thread-1",
        agentId: "agent-a",
        name: "First thread",
        archived: false,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-02T00:00:00.000Z",
      },
    ],
    isLoading: false,
    error: null,
    listError: null,
    fetchMoreError: null,
    hasMoreThreads: false,
    isFetchingMoreThreads: false,
    isMutating: false,
    fetchMoreThreads: vi.fn(),
    refetchThreads: vi.fn(),
    startNewThread: vi.fn(),
    renameThread: vi.fn(),
    archiveThread: vi.fn(async () => {}),
    unarchiveThread: vi.fn(async () => {}),
    deleteThread: vi.fn(async () => {}),
  };
  return { store };
});

vi.mock("../../hooks/create-threads.svelte", () => ({
  createThreads: () => mocks.store,
}));

vi.mock("@copilotkit/web-components/threads-drawer", () => {
  class FakeThreadsDrawer extends HTMLElement {
    threads: unknown[] = [];
    loading = false;
    error: string | null = null;
    activeThreadId: string | null = null;
    licensed = true;
    licenseUrl: string | undefined;
    hasMore = false;
    fetchingMore = false;
    fetchMoreError: string | null = null;
    open = false;
    label = "";
    recentLabel = "";
    collapsible = true;
  }
  return {
    COPILOTKIT_THREADS_DRAWER_TAG: "copilotkit-threads-drawer",
    defineCopilotKitThreadsDrawer: () => {
      if (!customElements.get("copilotkit-threads-drawer")) {
        customElements.define("copilotkit-threads-drawer", FakeThreadsDrawer);
      }
    },
  };
});

function mockContext(overrides?: Partial<CopilotKitContextValue>) {
  const core = {
    agents: {},
    runtimeConnectionStatus: "disconnected",
    runtimeUrl: undefined,
    runtimeTransport: "auto" as const,
    headers: {},
    getAgent: vi.fn(),
    subscribeToAgentWithOptions: vi.fn(() => ({ unsubscribe: vi.fn() })),
    getTool: vi.fn(),
    addTool: vi.fn(),
    removeTool: vi.fn(),
    subscribe: vi.fn(() => ({ unsubscribe: vi.fn() })),
    addContext: vi.fn(),
    removeContext: vi.fn(),
  };
  return {
    copilotkit: core,
    executingToolCallIds: new Set<string>(),
    agents: core.agents,
    runtimeConnectionStatus: core.runtimeConnectionStatus,
    runtimeUrl: core.runtimeUrl,
    runtimeTransport: core.runtimeTransport,
    headers: core.headers,
    threadEndpoints: undefined,
    intelligence: undefined,
    licenseStatus: "valid",
    ...overrides,
  } as unknown as CopilotKitContextValue;
}

function readConfig(container: HTMLElement) {
  return JSON.parse(container.querySelector("output")?.textContent ?? "null");
}

function getDrawer(container: HTMLElement) {
  return container.querySelector(
    "copilotkit-threads-drawer",
  ) as unknown as HTMLElement & Record<string, unknown>;
}

function dispatchDrawerEvent(
  drawer: HTMLElement,
  name: string,
  detail: unknown,
) {
  drawer.dispatchEvent(new CustomEvent(name, { detail }));
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("CopilotThreadsDrawer", () => {
  it("mounts the web component and feeds it controller state", async () => {
    const view = render(Harness, { props: { context: mockContext() } });

    await waitFor(() => expect(getDrawer(view.container)).not.toBeNull());
    const drawer = getDrawer(view.container);

    expect(drawer.threads).toEqual([
      expect.objectContaining({ id: "thread-1", name: "First thread" }),
    ]);
    expect(drawer.loading).toBe(false);
    expect(drawer.licensed).toBe(true);
    expect(drawer.getAttribute("recent-label")).toBe("Recent");
    expect(drawer.licenseUrl).toBe("https://example.com/upgrade");
    expect(readConfig(view.container).drawerRegistered).toBe(true);
  });

  it("switches threads on thread-selected", async () => {
    const view = render(Harness, { props: { context: mockContext() } });
    await waitFor(() => expect(getDrawer(view.container)).not.toBeNull());

    dispatchDrawerEvent(getDrawer(view.container), "thread-selected", {
      threadId: "thread-2",
    });

    await waitFor(() =>
      expect(readConfig(view.container).threadId).toBe("thread-2"),
    );
  });

  it("starts a new thread on new-thread", async () => {
    const view = render(Harness, { props: { context: mockContext() } });
    await waitFor(() => expect(getDrawer(view.container)).not.toBeNull());

    dispatchDrawerEvent(getDrawer(view.container), "new-thread", {});

    expect(mocks.store.startNewThread).toHaveBeenCalledOnce();
    await waitFor(() =>
      expect(readConfig(view.container).threadId).not.toBe("thread-1"),
    );
  });

  it("delegates archive, unarchive, retry, and load-more to the store", async () => {
    const view = render(Harness, { props: { context: mockContext() } });
    await waitFor(() => expect(getDrawer(view.container)).not.toBeNull());
    const drawer = getDrawer(view.container);

    dispatchDrawerEvent(drawer, "archive", { threadId: "thread-1" });
    dispatchDrawerEvent(drawer, "unarchive", { threadId: "thread-1" });
    dispatchDrawerEvent(drawer, "filter-change", {});
    dispatchDrawerEvent(drawer, "retry", { scope: "fetch-more" });
    dispatchDrawerEvent(drawer, "retry", { scope: "initial" });
    dispatchDrawerEvent(drawer, "load-more", {});

    expect(mocks.store.archiveThread).toHaveBeenCalledWith("thread-1");
    expect(mocks.store.unarchiveThread).toHaveBeenCalledWith("thread-1");
    expect(mocks.store.refetchThreads).toHaveBeenCalledTimes(2);
    expect(mocks.store.fetchMoreThreads).toHaveBeenCalledTimes(2);
  });

  it("updates drawer open state from open-change", async () => {
    const view = render(Harness, { props: { context: mockContext() } });
    await waitFor(() => expect(getDrawer(view.container)).not.toBeNull());

    dispatchDrawerEvent(getDrawer(view.container), "open-change", {
      open: true,
    });

    await waitFor(() =>
      expect(readConfig(view.container).drawerOpen).toBe(true),
    );
  });

  it("forwards drawer callbacks", async () => {
    const onLicensed = vi.fn();
    const onCollapseChange = vi.fn();
    const view = render(Harness, {
      props: { context: mockContext(), onLicensed, onCollapseChange },
    });
    await waitFor(() => expect(getDrawer(view.container)).not.toBeNull());

    dispatchDrawerEvent(getDrawer(view.container), "licensed", {});
    dispatchDrawerEvent(getDrawer(view.container), "collapse-change", {
      collapsed: true,
    });

    expect(onLicensed).toHaveBeenCalledOnce();
    expect(onCollapseChange).toHaveBeenCalledWith(true);
  });
});
