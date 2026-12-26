import { randomUUID } from "node:crypto";
import type { AbstractAgent } from "@ag-ui/client";
import type {
  ConversationStore,
  StateStore,
  AgentSession,
  ReplyTarget,
} from "@copilotkit/channels-core";
import type { ThreadMessage, AgentContentPart } from "@copilotkit/channels-ui";

interface StoredMessage {
  id: string;
  role: "user" | "assistant";
  /**
   * Plain text, or AG-UI multimodal content parts when the user's message
   * carried files (e.g. an uploaded CSV). AG-UI types `content` as `string`,
   * but multimodal works at runtime by setting it to an `AgentContentPart[]`;
   * we keep the parts in the transcript so a follow-up turn ("now make it a bar
   * chart") still sees the data, then cast when seeding the agent.
   */
  content: string | AgentContentPart[];
}

/** Collapse stored content (text or multimodal parts) to a display string. */
function contentToText(content: string | AgentContentPart[]): string {
  if (typeof content === "string") return content;
  return content
    .map((p) =>
      p.type === "text"
        ? p.text
        : `[${p.type} attachment: ${p.source.mimeType}]`,
    )
    .join("\n");
}

function positive(
  name: string,
  value: number | undefined,
  fallback: number,
): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result <= 0) {
    throw new Error(`history.${name} must be a positive safe integer`);
  }
  return result;
}

/**
 * Validate history limits as positive safe integers (0, negatives, NaN and
 * fractions would mean different things per store mode, or disable the cap).
 */
export function resolveHistoryLimits(history?: {
  maxMessages?: number;
  ttlMs?: number;
}): { maxMessages: number; ttlMs: number } {
  return {
    maxMessages: positive("maxMessages", history?.maxMessages, 200),
    ttlMs: positive("ttlMs", history?.ttlMs, 2_592_000_000),
  };
}

/**
 * Teams conversation store.
 *
 * Unlike Slack, Teams does not hand the bot a free, queryable history of a
 * conversation, so the adapter keeps the transcript itself: the listener
 * records each incoming user message, and the run renderer records the agent's
 * reply. Each turn builds a fresh AG-UI thread id (the history is held here, not
 * server-side) and seeds the agent with the accumulated transcript.
 *
 * The transcript retains a message's multimodal content (an uploaded file's
 * decoded contents), not just its text, so a follow-up turn can still act on
 * data the user only sent once. This grows context for long file-bearing
 * conversations; a production {@link ConversationStore} can cap or summarize it.
 *
 * Where the transcript lives, and so how long it lasts:
 * - Without `state`, in this process's memory. It is lost on restart and not
 *   shared between replicas.
 * - With `state`, in the {@link StateStore} `list` facet. It is durable and
 *   shared by replicas only if that `list` is. `MemoryStore` and the managed
 *   `IntelligenceStateStore` (whose `list` is a per-process in-memory store;
 *   only its `kv` is durable) keep it per process. A custom `StateStore` with a
 *   `list` backed by a shared datastore (for example Redis) makes it durable and
 *   shared.
 *
 * The limits `maxMessages` and `ttlMs` must be positive integers.
 */
export class TeamsConversationStore implements ConversationStore {
  readonly seedsInboundTurn = true;
  private readonly history = new Map<string, StoredMessage[]>();
  private readonly state?: StateStore;
  private readonly maxMessages: number;
  private readonly ttlMs: number;
  /** Tail of the write chain per conversation, so appends land in call order. */
  private readonly writeTails = new Map<string, Promise<void>>();

  /**
   * Without `state` the transcript lives in process memory (capped to the
   * newest `maxMessages` per conversation). With `state` it is written to the
   * {@link StateStore} `list` facet; it is durable and shared by replicas only
   * if that `list` is (see the class doc).
   */
  constructor(opts?: {
    state?: StateStore;
    maxMessages?: number;
    ttlMs?: number;
  }) {
    this.state = opts?.state;
    ({ maxMessages: this.maxMessages, ttlMs: this.ttlMs } =
      resolveHistoryLimits(opts));
  }

  /**
   * Append a user message to the conversation transcript. Accepts plain text or
   * multimodal content parts (uploaded files); empty content is ignored.
   */
  recordUser(
    conversationKey: string,
    content: string | AgentContentPart[],
  ): Promise<void> {
    if (typeof content === "string" ? !content : content.length === 0) {
      return Promise.resolve();
    }
    return this.append(conversationKey, {
      id: randomUUID(),
      role: "user",
      content,
    });
  }

  /** Append an assistant message to the conversation transcript. */
  recordAssistant(conversationKey: string, content: string): Promise<void> {
    if (!content) return Promise.resolve();
    return this.append(conversationKey, {
      id: randomUUID(),
      role: "assistant",
      content,
    });
  }

  /**
   * The accumulated transcript as bot-ui `ThreadMessage`s (backs
   * `thread.getMessages()`). Synchronous, so only available without a state store.
   */
  getTranscript(conversationKey: string): ThreadMessage[] {
    if (this.state) {
      throw new Error(
        "[bot-teams] getTranscript is unavailable with a state store; use transcript()",
      );
    }
    return this.toThreadMessages(this.history.get(conversationKey) ?? []);
  }

  /** The accumulated transcript, in either mode. */
  async transcript(conversationKey: string): Promise<ThreadMessage[]> {
    await this.writeTails.get(conversationKey)?.catch(() => {});
    return this.toThreadMessages(await this.load(conversationKey));
  }

  private toThreadMessages(messages: StoredMessage[]): ThreadMessage[] {
    return messages.map((m) => ({
      text: contentToText(m.content),
      isBot: m.role === "assistant",
    }));
  }

  private load(
    conversationKey: string,
  ): Promise<StoredMessage[]> | StoredMessage[] {
    if (this.state) {
      return this.state.list.range<StoredMessage>(
        `teams:history:${conversationKey}`,
      );
    }
    return this.history.get(conversationKey) ?? [];
  }

  /**
   * Serialize durable writes per conversation: the assistant append is
   * fire-and-forget, so on an async StateStore it could otherwise land after
   * the next user append and reorder the stored history. A failed earlier
   * write does not block later ones (its error goes to its own caller).
   */
  private append(
    conversationKey: string,
    message: StoredMessage,
  ): Promise<void> {
    const state = this.state;
    if (!state) return this.appendLocal(conversationKey, message);
    const prev = this.writeTails.get(conversationKey) ?? Promise.resolve();
    const write = prev
      .catch(() => {})
      .then(() =>
        state.list.append(`teams:history:${conversationKey}`, message, {
          maxLen: this.maxMessages,
          ttlMs: this.ttlMs,
        }),
      )
      .then(() => {});
    const tail = write.catch(() => {});
    this.writeTails.set(conversationKey, tail);
    void tail.then(() => {
      if (this.writeTails.get(conversationKey) === tail) {
        this.writeTails.delete(conversationKey);
      }
    });
    return write;
  }

  private async appendLocal(
    conversationKey: string,
    message: StoredMessage,
  ): Promise<void> {
    const existing = this.history.get(conversationKey) ?? [];
    existing.push(message);
    if (existing.length > this.maxMessages) {
      existing.splice(0, existing.length - this.maxMessages);
    }
    this.history.set(conversationKey, existing);
  }

  async getOrCreate(
    conversationKey: string,
    _replyTarget: ReplyTarget,
    makeAgent: (threadId: string) => AbstractAgent,
  ): Promise<AgentSession> {
    // Fresh AG-UI thread per turn. The transcript store is the durable record, so
    // the server-side thread only needs to live for this turn (mirrors the
    // Slack adapter's rationale for not reusing a stable thread id).
    const threadId = `teams-${conversationKey}-${randomUUID()}`;
    const agent = makeAgent(threadId);
    await this.writeTails.get(conversationKey)?.catch(() => {});
    const transcript = await this.load(conversationKey);
    (agent as unknown as { messages: StoredMessage[] }).messages = [
      ...transcript,
    ];
    return { agent };
  }
}
