import type {
  AssistantMessage,
  Message,
  ToolCall,
  ToolMessage,
} from "@ag-ui/client";
import { vi } from "vitest";
import type { DynamicSuggestionsConfig, FrontendTool } from "../types";

export interface MessageOverrides {
  id?: string;
  role?: Message["role"];
  content?: string;
  name?: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
}

export interface MockAgentOptions {
  messages?: Message[];
  newMessages?: Message[];
  error?: Error | string;
  runAgentDelay?: number;
  runAgentCallback?: (input: any) => void;
  agentId?: string;
  threadId?: string;
  state?: Record<string, any>;
}

export class MockAgent {
  public messages: Message[] = [];
  public state: Record<string, any> = {};
  public agentId?: string;
  public threadId?: string;
  public addMessages = vi.fn((messages: Message[]) => {
    this.messages.push(...messages);
  });
  public addMessage = vi.fn((message: Message) => {
    this.messages.push(message);
    // Also track on parent if this is a clone
    if (this._parentAgent) {
      this._parentAgent.addMessage(message);
    }
  });
  public abortRun = vi.fn();
  public clone = vi.fn(() => this._cloneImpl());

  setMessages(messages: Message[]): void {
    this.messages = messages;
  }

  setState(state: Record<string, any>): void {
    this.state = state;
  }

  private newMessages: Message[];
  private error?: Error | string;
  private runAgentDelay: number;
  public runAgentCallback?: (input: any) => void;
  public runAgentCalls: any[] = [];
  private _parentAgent?: MockAgent;

  constructor(options: MockAgentOptions = {}) {
    this.messages = options.messages || [];
    this.newMessages = options.newMessages || [];
    this.error = options.error;
    this.runAgentDelay = options.runAgentDelay || 0;
    this.runAgentCallback = options.runAgentCallback;
    this.agentId = options.agentId;
    this.threadId = options.threadId;
    this.state = options.state || {};
  }

  async runAgent(
    input: any,
    subscriber?: any,
  ): Promise<{ newMessages: Message[] }> {
    this.runAgentCalls.push(input);
    // Also track on parent if this is a clone
    if (this._parentAgent) {
      this._parentAgent.runAgentCalls.push(input);
    }

    if (this.runAgentCallback) {
      this.runAgentCallback(input);
    }

    if (this.runAgentDelay > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.runAgentDelay));
    }

    if (this.error) {
      throw this.error;
    }

    // If there's a subscriber with onMessagesChanged, call it with the messages
    if (subscriber?.onMessagesChanged && this.newMessages.length > 0) {
      // Trigger the subscriber callback with messages
      subscriber.onMessagesChanged({
        messages: [...this.messages, ...this.newMessages],
      });
    }

    // Simulate real agent behavior: during runAgent, streamed messages are
    // added to agent.messages before the promise resolves. This ensures
    // processAgentResult can find parent messages via findIndex.
    this.messages.push(...this.newMessages);

    return { newMessages: this.newMessages };
  }

  private _cloneImpl(): MockAgent {
    const cloned = new MockAgent({
      messages: [...this.messages],
      newMessages: [...this.newMessages],
      error: this.error,
      runAgentDelay: this.runAgentDelay,
      runAgentCallback: this.runAgentCallback,
      agentId: this.agentId,
      threadId: this.threadId,
      state: JSON.parse(JSON.stringify(this.state)),
    });
    // Link the clone back to the parent so calls are visible
    cloned._parentAgent = this;
    return cloned;
  }

  // Provide a no-op subscribe API so core can attach state listeners
  // without errors during tests.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  public subscribe(_subscriber?: any): { unsubscribe: () => void } {
    return { unsubscribe: () => {} };
  }

  setNewMessages(messages: Message[]): void {
    this.newMessages = messages;
  }
}

export function createMessage(overrides: MessageOverrides = {}): Message {
  return {
    id: `msg-${Math.random().toString(36).substr(2, 9)}`,
    role: "user",
    content: "Test message",
    ...overrides,
  } as Message;
}

export function createAssistantMessage(
  overrides: MessageOverrides = {},
): Message {
  return createMessage({
    role: "assistant",
    content: "Assistant message",
    ...overrides,
  });
}

export function createToolCallMessage(
  toolCallName: string,
  args: any = {},
  overrides: MessageOverrides = {},
): Message {
  const toolCallId = `tool-call-${Math.random().toString(36).substr(2, 9)}`;
  return createAssistantMessage({
    content: "",
    toolCalls: [
      {
        id: toolCallId,
        type: "function",
        function: {
          name: toolCallName,
          arguments: JSON.stringify(args),
        },
      },
    ],
    ...overrides,
  });
}

export function createToolResultMessage(
  toolCallId: string,
  content: string,
  overrides: MessageOverrides = {},
): Message {
  return createMessage({
    role: "tool",
    content,
    toolCallId,
    ...overrides,
  });
}

export function getAssistantMessage(
  message: Message | undefined,
): AssistantMessage {
  if (message?.role !== "assistant") {
    throw new Error(
      `Expected assistant message, got ${message?.role ?? "undefined"}`,
    );
  }
  return message;
}

export function getToolMessage(message: Message | undefined): ToolMessage {
  if (message?.role !== "tool") {
    throw new Error(
      `Expected tool message, got ${message?.role ?? "undefined"}`,
    );
  }
  return message;
}

export function createTool<T extends Record<string, unknown>>(
  overrides: Partial<FrontendTool<T>> = {},
): FrontendTool<T> {
  return {
    name: `tool-${Math.random().toString(36).substr(2, 9)}`,
    description: "Test tool",
    handler: vi.fn(async () => "Tool result"),
    followUp: false, // Default to false to avoid unexpected recursion in tests
    ...overrides,
  };
}

export function createMultipleToolCallsMessage(
  toolCalls: Array<{ name: string; args?: any }>,
  overrides: MessageOverrides = {},
): Message {
  return createAssistantMessage({
    content: "",
    toolCalls: toolCalls.map((tc) => ({
      id: `tool-call-${Math.random().toString(36).substr(2, 9)}`,
      type: "function",
      function: {
        name: tc.name,
        arguments: JSON.stringify(tc.args || {}),
      },
    })),
    ...overrides,
  });
}

export async function waitForCondition(
  condition: () => boolean,
  timeout: number = 1000,
  interval: number = 10,
): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeout) {
      throw new Error("Timeout waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

/**
 * Helper to create a dynamic suggestions config
 */
export function createSuggestionsConfig(
  overrides: Partial<DynamicSuggestionsConfig> = {},
): DynamicSuggestionsConfig {
  return {
    instructions: "Suggest helpful next actions",
    minSuggestions: 1,
    maxSuggestions: 3,
    available: "always",
    providerAgentId: "default",
    consumerAgentId: "*",
    ...overrides,
  };
}

/**
 * Helper to create a tool call message for copilotkitSuggest
 */
export function createSuggestionToolCall(
  suggestions: Array<{ title: string; message: string }>,
  overrides: MessageOverrides = {},
): Message {
  const toolCallId = `suggest-call-${Math.random().toString(36).substr(2, 9)}`;
  return createAssistantMessage({
    content: "",
    toolCalls: [
      {
        id: toolCallId,
        type: "function",
        function: {
          name: "copilotkitSuggest",
          arguments: JSON.stringify({ suggestions }),
        },
      },
    ],
    ...overrides,
  });
}

/**
 * Helper to create streaming suggestion messages with partial JSON
 * Returns an array of JSON chunks that can be assembled into complete suggestions
 */
export function createStreamingSuggestionChunks(): string[] {
  return [
    '{"suggestions":[',
    '{"title":"First","message":"Do first thing"}',
    ',{"title":"Second",',
    '"message":"Do second thing"}',
    ',{"title":"Third","message":"Do third thing"}',
    "]}",
  ];
}

export class MockPush {
  private callbacks = new Map<string, Function>();

  receive(status: string, callback: Function): MockPush {
    this.callbacks.set(status, callback);
    return this;
  }

  trigger(status: string, response?: unknown): void {
    this.callbacks.get(status)?.(response);
  }
}

export class MockChannel {
  public topic: string;
  /** The raw join params as given: an object, or a function as phoenix.js accepts. */
  public paramsSource: Record<string, any> | (() => Record<string, any>);
  public joinPayload: Record<string, any> | null = null;
  /** Params sampled when join() sends the request, as Phoenix does on the wire. */
  public sentJoinParams: Record<string, any> | null = null;
  /** Number of times `join()` was invoked — proves the consumer actually joined. */
  public joinCount = 0;
  public pushLog: Array<{ event: string; payload: any; push: MockPush }> = [];
  public left = false;

  private handlers = new Map<
    string,
    Array<{ ref: number; callback: (payload: any) => void }>
  >();
  private joinPush = new MockPush();
  private errorHandlers: Array<(reason?: any) => void> = [];
  private nextRef = 1;

  constructor(
    topic: string = "",
    params: Record<string, any> | (() => Record<string, any>) = {},
  ) {
    this.topic = topic;
    this.paramsSource = params;
  }

  /**
   * The params the next join or rejoin sends. Like phoenix.js, a function is
   * evaluated each time, so this reflects any state it closes over.
   */
  get params(): Record<string, any> {
    return typeof this.paramsSource === "function"
      ? this.paramsSource()
      : this.paramsSource;
  }

  on(event: string, callback: (payload: any) => void): number {
    if (!this.handlers.has(event)) {
      this.handlers.set(event, []);
    }
    const ref = this.nextRef++;
    this.handlers.get(event)!.push({ ref, callback });
    return ref;
  }

  off(event: string, ref?: number): void {
    if (!this.handlers.has(event)) return;
    if (ref === undefined) {
      this.handlers.delete(event);
    } else {
      const filtered = this.handlers.get(event)!.filter((h) => h.ref !== ref);
      this.handlers.set(event, filtered);
    }
  }

  onError(callback: (reason?: any) => void): void {
    this.errorHandlers.push(callback);
  }

  join(payload?: Record<string, any>): MockPush {
    this.joinCount += 1;
    this.joinPayload = payload ?? null;
    this.sentJoinParams = this.params;
    return this.joinPush;
  }

  push(event: string, payload: any): MockPush {
    const mockPush = new MockPush();
    this.pushLog.push({ event, payload, push: mockPush });
    return mockPush;
  }

  leave(): void {
    this.left = true;
  }

  /** Test helper — simulate the server acknowledging, rejecting, or timing out the join. */
  triggerJoin(status: "ok" | "error" | "timeout", response?: unknown): void {
    this.joinPush.trigger(status, response);
  }

  /** Test helper — simulate the server pushing an event. */
  serverPush(eventType: string, payload: any): void {
    for (const { callback } of this.handlers.get(eventType) ?? []) {
      callback(payload);
    }
  }

  /** Test helper — simulate the channel crashing server-side. */
  triggerError(reason?: string): void {
    for (const handler of this.errorHandlers) handler(reason);
  }
}

export class MockSocket {
  public url: string;
  public opts: Record<string, any>;
  public connected = false;
  public disconnected = false;
  public channels: MockChannel[] = [];

  private errorHandlers: Array<(error?: any) => void> = [];
  private openHandlers: Array<() => void> = [];
  private closeHandlers: Array<(event?: { code?: number }) => void> = [];

  constructor(url: string = "", opts: Record<string, any> = {}) {
    this.url = url;
    this.opts = opts;
  }

  connect(): void {
    this.connected = true;
  }

  disconnect(): void {
    this.disconnected = true;
  }

  onError(callback: (error?: any) => void): void {
    this.errorHandlers.push(callback);
  }

  onOpen(callback: () => void): void {
    this.openHandlers.push(callback);
  }

  onClose(callback: (event?: { code?: number }) => void): void {
    this.closeHandlers.push(callback);
  }

  channel(
    topic: string,
    params: Record<string, any> | (() => Record<string, any>) = {},
  ): MockChannel {
    const ch = new MockChannel(topic, params);
    this.channels.push(ch);
    return ch;
  }

  /** Test helper — simulate the WebSocket transport erroring. */
  triggerError(error?: any): void {
    for (const handler of this.errorHandlers) handler(error);
  }

  /** Test helper — simulate a successful (re)connection. */
  triggerOpen(): void {
    for (const handler of this.openHandlers) handler();
  }

  /** Test helper — simulate the WebSocket transport closing. */
  triggerClose(event?: { code?: number }): void {
    for (const handler of this.closeHandlers) handler(event);
  }
}
