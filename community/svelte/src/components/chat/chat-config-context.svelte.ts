import { setContext, getContext } from "svelte";
import { randomUUID } from "@copilotkit/shared";
import { COPILOT_CHAT_CONFIG_KEY } from "../../providers/context";

/**
 * Reactive chat configuration shared by a chat surface and its satellites
 * (threads drawer, modal header, hooks that scope by chat agent/thread).
 *
 * Mirrors React V2's `CopilotChatConfigurationValue`: agent, thread, labels,
 * modal/drawer open state, and imperative thread switching. Thread switching
 * is guarded when the threadId is controlled by a prop, so a parent that owns
 * the thread id is never silently overridden.
 */
export class ChatConfig {
  agentId = $state("");
  threadId = $state<string | undefined>(undefined);
  hasExplicitThreadId = $state(false);
  labels = $state<Record<string, string>>({});
  isModalOpen = $state(false);
  drawerOpen = $state(false);
  drawerRegistered = $state(false);

  #threadIdControlled: boolean;
  #drawerRegistrations = 0;

  constructor(
    agentId: string,
    threadId?: string,
    hasExplicitThreadId?: boolean,
    options: { threadIdControlled?: boolean } = {},
  ) {
    this.agentId = agentId;
    this.threadId = threadId;
    this.hasExplicitThreadId = hasExplicitThreadId ?? false;
    this.#threadIdControlled = options.threadIdControlled ?? false;
    this.labels = {};
  }

  /** Whether a parent controls `threadId` through a prop. */
  get threadIdControlled(): boolean {
    return this.#threadIdControlled;
  }

  /**
   * Marks the thread id as prop-controlled and syncs the new value. Used by
   * the configuration provider when its `threadId` prop changes.
   */
  setControlledThreadId(threadId: string | undefined): void {
    this.#threadIdControlled = threadId !== undefined;
    if (threadId !== undefined) {
      this.threadId = threadId;
      this.hasExplicitThreadId = true;
    }
  }

  /** Releases prop control while keeping the current thread id. */
  releaseControlledThreadId(): void {
    this.#threadIdControlled = false;
  }

  setActiveThreadId(
    threadId: string,
    options: { explicit?: boolean } = {},
  ): void {
    if (this.#threadIdControlled) {
      console.warn(
        "[CopilotKit] Ignoring setActiveThreadId because threadId is controlled by a prop.",
      );
      return;
    }
    this.threadId = threadId;
    this.hasExplicitThreadId = options.explicit ?? true;
  }

  startNewThread(): void {
    if (this.#threadIdControlled) {
      console.warn(
        "[CopilotKit] Ignoring startNewThread because threadId is controlled by a prop.",
      );
      return;
    }
    this.threadId = randomUUID();
    this.hasExplicitThreadId = false;
  }

  setModalOpen(open: boolean): void {
    this.isModalOpen = open;
  }

  setDrawerOpen(open: boolean): void {
    this.drawerOpen = open;
  }

  /**
   * Announces a mounted threads drawer so the chat header can show its
   * launcher. Returns a cleanup that de-registers this drawer.
   */
  registerDrawer(): () => void {
    this.#drawerRegistrations += 1;
    this.drawerRegistered = true;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#drawerRegistrations = Math.max(0, this.#drawerRegistrations - 1);
      this.drawerRegistered = this.#drawerRegistrations > 0;
    };
  }
}

export function setChatConfig(config: ChatConfig): void {
  setContext(COPILOT_CHAT_CONFIG_KEY, config);
}

export function getChatConfig(): ChatConfig | undefined {
  return getContext<ChatConfig | undefined>(COPILOT_CHAT_CONFIG_KEY);
}
