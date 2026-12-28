import { nextTick } from "vue";
import type {
  VueActivityMessageRenderer,
  VueToolCallRenderer,
  VueCustomMessageRenderer,
} from "../types";
import type { InterruptRenderProps } from "../types/interrupt";
import { CopilotKitCore } from "@copilotkit/core";
import type {
  CopilotKitCoreConfig,
  CopilotKitCoreSubscriber,
  CopilotKitCoreSubscription,
  FrontendTool,
} from "@copilotkit/core";

export interface CopilotKitCoreVueConfig extends CopilotKitCoreConfig {
  renderToolCalls?: VueToolCallRenderer<unknown>[];
  renderActivityMessages?: VueActivityMessageRenderer<unknown>[];
  renderCustomMessages?: VueCustomMessageRenderer[];
}

export interface CopilotKitCoreVueSubscriber extends CopilotKitCoreSubscriber {
  onRenderToolCallsChanged?: (event: {
    copilotkit: CopilotKitCoreVue;
    renderToolCalls: VueToolCallRenderer<unknown>[];
  }) => void | Promise<void>;
  onRenderCustomMessagesChanged?: (event: {
    copilotkit: CopilotKitCoreVue;
    renderCustomMessages: VueCustomMessageRenderer[];
  }) => void | Promise<void>;
  onInterruptStateChanged?: (event: {
    copilotkit: CopilotKitCoreVue;
    interruptState: InterruptRenderProps<unknown, unknown> | null;
  }) => void | Promise<void>;
}

function createHookToolKey(name: string, agentId?: string): string {
  return `${agentId ?? ""}\u0000${name}`;
}

export class CopilotKitCoreVue extends CopilotKitCore {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private _propFrontendTools: FrontendTool<any>[] = [];
  private _hookToolRegistrations: Map<string, symbol> = new Map();
  private _renderToolCalls: VueToolCallRenderer<unknown>[] = [];
  private _hookRenderToolCalls: Map<string, VueToolCallRenderer<unknown>> =
    new Map();
  private _cachedMergedRenderToolCalls: VueToolCallRenderer<unknown>[] | null =
    null;
  private _renderCustomMessages: VueCustomMessageRenderer[] = [];
  private _renderActivityMessages: VueActivityMessageRenderer<unknown>[] = [];
  private _interruptState: InterruptRenderProps<unknown, unknown> | null = null;

  constructor(config: CopilotKitCoreVueConfig) {
    super(config);
    this._propFrontendTools = [...(config.tools ?? [])];
    this._renderToolCalls = config.renderToolCalls ?? [];
    this._renderCustomMessages = config.renderCustomMessages ?? [];
    this._renderActivityMessages = config.renderActivityMessages ?? [];
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  override setTools(tools: FrontendTool<any>[]): void {
    this._propFrontendTools = [...tools];
    super.setTools(tools);
  }

  override removeTool(name: string, agentId?: string): void {
    this._propFrontendTools = this._propFrontendTools.filter(
      (tool) =>
        tool.name !== name ||
        (agentId === undefined ? !!tool.agentId : tool.agentId !== agentId),
    );
    this._hookToolRegistrations.delete(createHookToolKey(name, agentId));
    super.removeTool(name, agentId);
  }

  addHookFrontendTool<T extends Record<string, unknown>>(
    tool: FrontendTool<T>,
  ): () => void {
    const { name, agentId } = tool;
    const key = createHookToolKey(name, agentId);
    const registration = Symbol(name);

    // getTool reads the live agentId, so it misses a tool that is about to move off this key.
    this.removeHookFrontendTool(name, agentId);
    this.addTool(tool);
    this._hookToolRegistrations.set(key, registration);

    return () => {
      if (this._hookToolRegistrations.get(key) !== registration) return;
      this.removeHookFrontendTool(name, agentId);
    };
  }

  removeHookFrontendTool(name: string, agentId?: string): void {
    this._hookToolRegistrations.delete(createHookToolKey(name, agentId));
    super.removeTool(name, agentId);
    super.setTools(this._propFrontendTools);
  }

  get renderCustomMessages(): Readonly<VueCustomMessageRenderer[]> {
    return this._renderCustomMessages;
  }

  get renderActivityMessages(): Readonly<
    VueActivityMessageRenderer<unknown>[]
  > {
    return this._renderActivityMessages;
  }

  setRenderActivityMessages(
    renderers: VueActivityMessageRenderer<unknown>[],
  ): void {
    this._renderActivityMessages = [...renderers];
  }

  setRenderCustomMessages(renderers: VueCustomMessageRenderer[]): void {
    this._renderCustomMessages = [...renderers];
    void this.notifySubscribers((subscriber) => {
      const vueSubscriber = subscriber as CopilotKitCoreVueSubscriber;
      vueSubscriber.onRenderCustomMessagesChanged?.({
        copilotkit: this,
        renderCustomMessages: [...this.renderCustomMessages],
      });
    }, "Subscriber onRenderCustomMessagesChanged error:");
  }

  get propRenderToolCalls(): Readonly<VueToolCallRenderer<unknown>[]> {
    return this._renderToolCalls;
  }

  get renderToolCalls(): Readonly<VueToolCallRenderer<unknown>[]> {
    if (this._hookRenderToolCalls.size === 0) {
      return this._renderToolCalls;
    }
    if (this._cachedMergedRenderToolCalls) {
      return this._cachedMergedRenderToolCalls;
    }
    const merged = new Map<string, VueToolCallRenderer<unknown>>();
    for (const rc of this._renderToolCalls) {
      merged.set(`${rc.agentId ?? ""}:${rc.name}`, rc);
    }
    for (const [key, rc] of this._hookRenderToolCalls) {
      merged.set(key, rc);
    }
    this._cachedMergedRenderToolCalls = Array.from(merged.values());
    return this._cachedMergedRenderToolCalls;
  }

  get interruptState(): InterruptRenderProps<unknown, unknown> | null {
    return this._interruptState;
  }

  setRenderToolCalls(renderToolCalls: VueToolCallRenderer<unknown>[]): void {
    this._renderToolCalls = [...renderToolCalls];
    this._cachedMergedRenderToolCalls = null;
    this._notifyRenderToolCallsChanged();
  }

  addHookRenderToolCall(entry: VueToolCallRenderer<unknown>): void {
    const key = `${entry.agentId ?? ""}:${entry.name}`;
    this._hookRenderToolCalls.set(key, entry);
    this._cachedMergedRenderToolCalls = null;
    this._notifyRenderToolCallsChanged();
  }

  removeHookRenderToolCall(name: string, agentId?: string): void {
    const key = `${agentId ?? ""}:${name}`;
    if (this._hookRenderToolCalls.delete(key)) {
      this._cachedMergedRenderToolCalls = null;
      this._notifyRenderToolCallsChanged();
    }
  }

  private _notifyRenderToolCallsChanged(): void {
    void this.notifySubscribers((subscriber) => {
      const vueSubscriber = subscriber as CopilotKitCoreVueSubscriber;
      if (vueSubscriber.onRenderToolCallsChanged) {
        vueSubscriber.onRenderToolCallsChanged({
          copilotkit: this,
          renderToolCalls: [...this.renderToolCalls],
        });
      }
    }, "Subscriber onRenderToolCallsChanged error:");
  }

  setInterruptState(
    interruptState: InterruptRenderProps<unknown, unknown> | null,
  ): void {
    this._interruptState = interruptState;
    void this.notifySubscribers((subscriber) => {
      const vueSubscriber = subscriber as CopilotKitCoreVueSubscriber;
      vueSubscriber.onInterruptStateChanged?.({
        copilotkit: this,
        interruptState: this._interruptState,
      });
    }, "Subscriber onInterruptStateChanged error:");
  }

  subscribe(
    subscriber: CopilotKitCoreVueSubscriber,
  ): CopilotKitCoreSubscription {
    return super.subscribe(subscriber);
  }

  async waitForPendingFrameworkUpdates(): Promise<void> {
    await nextTick();
  }
}
