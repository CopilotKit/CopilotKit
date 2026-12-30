import type { Memory, ɵMemoryState } from "@copilotkit/core";
import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import Harness from "./create-memories-harness.svelte";
import type { CopilotKitContextValue } from "../../providers/context";

function memory(id: string, content: string): Memory {
  return {
    id,
    content,
    kind: "topical",
    scope: "user" as Memory["scope"],
    sourceThreadIds: [],
    invalidatedAt: null,
  };
}

interface FakeStore {
  start: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
  setContext: ReturnType<typeof vi.fn>;
  refresh: ReturnType<typeof vi.fn>;
  recall: ReturnType<typeof vi.fn>;
  addMemory: ReturnType<typeof vi.fn>;
  updateMemory: ReturnType<typeof vi.fn>;
  removeMemory: ReturnType<typeof vi.fn>;
  getState: () => ɵMemoryState;
  getServerState: () => ɵMemoryState;
  select: (selector: (state: ɵMemoryState) => unknown) => {
    subscribe: (
      observer:
        | ((value: unknown) => void)
        | { next: (value: unknown) => void; error?: (error: unknown) => void },
    ) => { unsubscribe: () => void };
  };
  setState: (next: ɵMemoryState) => void;
}

function createFakeStore(initial: Partial<ɵMemoryState> = {}): FakeStore {
  let state: ɵMemoryState = {
    memories: [],
    isLoading: false,
    inFlightMutationCount: 0,
    error: null,
    context: null,
    sessionId: 0,
    available: false,
    realtimeStatus: "connecting",
    ...initial,
  };
  const listeners = new Set<() => void>();

  const store: FakeStore = {
    start: vi.fn(),
    stop: vi.fn(),
    setContext: vi.fn(),
    refresh: vi.fn(async () => {}),
    recall: vi.fn(async () => []),
    addMemory: vi.fn(async () => memory("memory-new", "created")),
    updateMemory: vi.fn(async () => memory("memory-updated", "updated")),
    removeMemory: vi.fn(async () => {}),
    getState: () => state,
    getServerState: () => state,
    select: (selector) => ({
      subscribe: (observer) => {
        const emit = () => {
          const value = selector(state);
          if (typeof observer === "function") {
            observer(value);
            return;
          }
          observer.next(value);
        };
        emit();
        listeners.add(emit);
        return {
          unsubscribe: () => {
            listeners.delete(emit);
          },
        };
      },
    }),
    setState: (next) => {
      state = next;
      for (const listener of listeners) listener();
    },
  };
  return store;
}

function mockContext(store: FakeStore): CopilotKitContextValue {
  const core = {
    agents: {},
    runtimeConnectionStatus: "disconnected",
    runtimeUrl: "https://runtime.example",
    runtimeTransport: "auto" as const,
    headers: {},
    getMemoryStore: vi.fn(() => store),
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
    licenseStatus: undefined,
  } as unknown as CopilotKitContextValue;
}

describe("createMemories", () => {
  it("reads the memory store from the core and renders its state", async () => {
    const store = createFakeStore({
      memories: [memory("memory-1", "likes coffee")],
      available: true,
      realtimeStatus: "connected",
    });
    const view = render(Harness, { props: { context: mockContext(store) } });

    await waitFor(() => {
      const rendered = JSON.parse(
        view.getByTestId("memories").textContent ?? "{}",
      );
      expect(rendered.memories).toEqual([
        expect.objectContaining({ id: "memory-1", content: "likes coffee" }),
      ]);
      expect(rendered.isAvailable).toBe(true);
      expect(rendered.realtimeStatus).toBe("connected");
    });
  });

  it("updates reactively when the store state changes", async () => {
    const store = createFakeStore();
    const view = render(Harness, { props: { context: mockContext(store) } });

    store.setState({
      ...store.getState(),
      memories: [memory("memory-2", "new memory")],
      isLoading: true,
    });

    await waitFor(() => {
      const rendered = JSON.parse(
        view.getByTestId("memories").textContent ?? "{}",
      );
      expect(rendered.memories).toEqual([
        expect.objectContaining({ id: "memory-2" }),
      ]);
      expect(rendered.isLoading).toBe(true);
    });
  });

  it("forwards refresh, addMemory, and removeMemory to the store", async () => {
    const store = createFakeStore();
    const view = render(Harness, { props: { context: mockContext(store) } });

    await fireEvent.click(view.getByTestId("refresh"));
    await fireEvent.click(view.getByTestId("add"));
    await fireEvent.click(view.getByTestId("remove"));

    expect(store.refresh).toHaveBeenCalledOnce();
    expect(store.addMemory).toHaveBeenCalledWith(
      expect.objectContaining({ content: "remember this" }),
    );
    expect(store.removeMemory).toHaveBeenCalledWith("memory-1");
  });

  it("surfaces store errors", async () => {
    const store = createFakeStore();
    const view = render(Harness, { props: { context: mockContext(store) } });

    store.setState({ ...store.getState(), error: new Error("boom") });

    await waitFor(() => {
      const rendered = JSON.parse(
        view.getByTestId("memories").textContent ?? "{}",
      );
      expect(rendered.error).toBe("boom");
    });
  });

  it("throws if used outside CopilotKitProvider", () => {
    expect(() => {
      render(Harness, {
        props: { context: undefined as unknown as CopilotKitContextValue },
      });
    }).toThrow("createMemories must be used within CopilotKitProvider");
  });
});
