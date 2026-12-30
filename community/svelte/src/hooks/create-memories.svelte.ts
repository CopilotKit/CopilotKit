import { getContext } from "svelte";
import {
  ɵselectMemories,
  ɵselectMemoriesAvailable,
  ɵselectMemoriesError,
  ɵselectMemoriesIsLoading,
  ɵselectMemoriesRealtimeStatus,
} from "@copilotkit/core";
import type {
  Memory,
  MemoryChanges,
  MemoryRealtimeStatus,
  MemoryScope,
  NewMemory,
  ɵMemoryStore,
} from "@copilotkit/core";
import { COPILOT_KIT_KEY } from "../providers/context";
import type { CopilotKitContextValue } from "../providers/context";

export type {
  Memory,
  MemoryChanges,
  MemoryKind,
  MemoryScope,
  MemoryRealtimeStatus,
  NewMemory,
} from "@copilotkit/core";

export interface CreateMemoriesResult {
  /** Memories for the current user, newest first. */
  memories: Memory[];
  /** True while the initial memory snapshot is being fetched. */
  isLoading: boolean;
  /** Most recent fetch or mutation error, or null. */
  error: Error | null;
  /** True when the platform memory routes are available. */
  isAvailable: boolean;
  /** Health of the realtime `memory_metadata` channel. */
  realtimeStatus: MemoryRealtimeStatus;
  /** Re-fetch the memory snapshot. */
  refresh: () => Promise<void>;
  /** Create a memory. Resolves to the server-authoritative record. */
  addMemory: (input: NewMemory) => Promise<Memory>;
  /** Supersede a memory (full replacement; the id changes). */
  updateMemory: (id: string, changes: MemoryChanges) => Promise<Memory>;
  /** Retire a memory (non-lossy delete). */
  removeMemory: (id: string) => Promise<void>;
  /** Recall memories by semantic query without mutating the snapshot. */
  recallMemories: (
    query: string,
    options?: { limit?: number; scope?: MemoryScope },
  ) => Promise<Memory[]>;
}

/**
 * Lists and manages platform memories (the Svelte equivalent of React's
 * `useMemories`).
 *
 * The core owns the store: it hydrates a REST snapshot for the current user
 * and keeps it current through the store's realtime channel. Mutations are
 * server-authoritative and resolve once the platform confirms them.
 */
export function createMemories(): CreateMemoriesResult {
  const context = getContext<CopilotKitContextValue | null>(COPILOT_KIT_KEY);
  if (!context) {
    throw new Error("createMemories must be used within CopilotKitProvider");
  }

  const store: ɵMemoryStore = context.copilotkit.getMemoryStore();

  let memories = $state<Memory[]>([]);
  let isLoading = $state(false);
  let error = $state<Error | null>(null);
  let isAvailable = $state(false);
  let realtimeStatus = $state<MemoryRealtimeStatus>("connecting");

  $effect(() => {
    const subscriptions = [
      store.select(ɵselectMemories).subscribe((value) => {
        memories = value;
      }),
      store.select(ɵselectMemoriesIsLoading).subscribe((value) => {
        isLoading = value;
      }),
      store.select(ɵselectMemoriesError).subscribe((value) => {
        error = value;
      }),
      store.select(ɵselectMemoriesAvailable).subscribe((value) => {
        isAvailable = value;
      }),
      store.select(ɵselectMemoriesRealtimeStatus).subscribe((value) => {
        realtimeStatus = value;
      }),
    ];

    return () => {
      for (const subscription of subscriptions) {
        subscription.unsubscribe();
      }
    };
  });

  return {
    get memories() {
      return memories;
    },
    get isLoading() {
      return isLoading;
    },
    get error() {
      return error;
    },
    get isAvailable() {
      return isAvailable;
    },
    get realtimeStatus() {
      return realtimeStatus;
    },
    refresh: () => store.refresh(),
    addMemory: (input) => store.addMemory(input),
    updateMemory: (id, changes) => store.updateMemory(id, changes),
    removeMemory: (id) => store.removeMemory(id),
    recallMemories: (query, options) => store.recall(query, options),
  };
}
