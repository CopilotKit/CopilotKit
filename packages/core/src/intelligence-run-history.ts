import type { AbstractAgent, AgentSubscriber, Message } from "@ag-ui/client";

/** View-only older messages. Live agent state and reconnect positions stay independent. */
export interface IntelligenceRunHistorySnapshot {
  readonly negotiated: boolean;
  readonly hasOlder: boolean;
  readonly loadingOlder: boolean;
  readonly olderMessages: readonly Message[];
}

/** Run paging on an Intelligence agent or a CopilotKit proxy for one. */
export interface IntelligenceRunHistory {
  getSnapshot(): IntelligenceRunHistorySnapshot;
  subscribe(listener: () => void): () => void;
  loadOlder(): Promise<void>;
}

/** Read the agent's paging controller when it uses Intelligence. */
export function getIntelligenceRunHistory(
  agent: AbstractAgent,
): IntelligenceRunHistory | undefined {
  return (
    agent as AbstractAgent & { intelligenceRunHistory?: IntelligenceRunHistory }
  ).intelligenceRunHistory;
}

export interface RunWatermark {
  runId: string;
  eventId: string;
  seq?: number;
}
export interface RunHistoryPage {
  version: 1;
  revision?: string;
  resetView?: boolean;
  olderCursor: string | null;
  newerCursor: string | null;
  watermark: RunWatermark | null;
  hasNewer: boolean;
}

const cursor = (value: unknown): value is string | null =>
  value === null || (typeof value === "string" && value.length > 0);

/** Legacy gateways omit runHistory. Malformed negotiated checkpoints cannot safely advance. */
export function readRunHistoryPage(
  payload: unknown,
): RunHistoryPage | undefined {
  const page = (payload as { runHistory?: Partial<RunHistoryPage> } | null)
    ?.runHistory;
  if (page?.version !== 1) return undefined;
  const { olderCursor, newerCursor, watermark, hasNewer } = page;
  if (
    !cursor(olderCursor) ||
    !cursor(newerCursor) ||
    typeof hasNewer !== "boolean" ||
    (watermark !== null &&
      (!watermark ||
        typeof watermark.runId !== "string" ||
        !watermark.runId ||
        typeof watermark.eventId !== "string" ||
        !watermark.eventId ||
        (watermark.seq !== undefined &&
          (!Number.isSafeInteger(watermark.seq) || watermark.seq < 0))))
  ) {
    throw new Error("Invalid run history checkpoint");
  }
  return {
    version: 1,
    olderCursor,
    newerCursor,
    watermark,
    hasNewer,
    ...(typeof page.revision === "string" && page.revision
      ? { revision: page.revision }
      : {}),
    ...(page.resetView === true ? { resetView: true } : {}),
  };
}

const empty: IntelligenceRunHistorySnapshot = {
  negotiated: false,
  hasOlder: false,
  loadingOlder: false,
  olderMessages: [],
};

/** Owns one displayed thread. Its scroll requests never advance the live checkpoint. */
export class RunHistoryStore implements IntelligenceRunHistory {
  private listeners = new Set<() => void>();
  private snapshot = empty;
  private threadId?: string;
  private older: string | null = null;
  private newer: string | null = null;
  private watermark: RunWatermark | null = null;
  private work?: { controller: AbortController; promise: Promise<void> };
  private truncatedInput = false;
  fromMessageId: string | null = null;
  prefixThroughMessageId?: string | null;
  knownEmptyView = false;
  private revision?: string;

  /** Only generated page snapshots use this reducer. Raw snapshots keep their AG-UI semantics. */
  readonly projection: AgentSubscriber = {
    onMessagesSnapshotEvent: ({ event, messages }) => {
      const mode = event.metadata?.cpki_run_history_page;
      if (mode === "replace") {
        this.knownEmptyView = !event.messages.length;
        this.fromMessageId =
          event.messages.find((message) => message.role !== "activity")?.id ??
          null;
        const tail = event.metadata?.cpki_run_history_model_tail;
        this.prefixThroughMessageId =
          this.fromMessageId === null && cursor(tail) ? tail : undefined;
        return { messages: event.messages, stopPropagation: true };
      }
      if (mode === "append") {
        this.knownEmptyView = !messages.length && !event.messages.length;
        const incoming = new Map(
          event.messages.map((message) => [message.id, message]),
        );
        const merged = messages.map((message) => {
          const next = incoming.get(message.id);
          incoming.delete(message.id);
          return next ?? message;
        });
        return {
          messages: [...merged, ...incoming.values()],
          stopPropagation: true,
        };
      }
    },
  };

  constructor(
    private readonly read: (
      threadId: string,
      before: string,
      signal: AbortSignal,
      revision?: string,
    ) => Promise<{ page: RunHistoryPage; messages: Message[] }>,
    private readonly refresh: (
      threadId: string,
      signal: AbortSignal,
    ) => Promise<void>,
  ) {}

  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  reset(threadId: string) {
    this.work?.controller.abort();
    this.work = undefined;
    this.threadId = threadId;
    this.older = null;
    this.newer = null;
    this.watermark = null;
    this.revision = undefined;
    this.truncatedInput = false;
    this.fromMessageId = null;
    this.prefixThroughMessageId = undefined;
    this.knownEmptyView = false;
    this.publish(empty);
  }

  hasView(threadId: string) {
    return this.threadId === threadId && this.snapshot.negotiated;
  }

  /** Copy cursors together with the rendered data. Each clone advances independently. */
  copyTo(copy: RunHistoryStore) {
    copy.threadId = this.threadId;
    copy.older = this.older;
    copy.newer = this.newer;
    copy.watermark = this.watermark;
    copy.revision = this.revision;
    copy.truncatedInput = this.truncatedInput;
    copy.fromMessageId = this.fromMessageId;
    copy.prefixThroughMessageId = this.prefixThroughMessageId;
    copy.knownEmptyView = this.knownEmptyView;
    copy.snapshot = { ...this.snapshot, loadingOlder: false };
  }

  select(threadId: string) {
    if (this.threadId !== threadId) this.reset(threadId);
  }

  needsModelHistory(threadId: string) {
    return this.threadId === threadId && this.truncatedInput;
  }

  request() {
    return {
      version: 1,
      ...(this.revision ? { revision: this.revision } : {}),
      ...(this.watermark
        ? { watermark: this.watermark }
        : this.newer
          ? { after: this.newer }
          : {}),
    };
  }

  /** A raw AG-UI snapshot replaces the whole canonical message list, including hidden pages. */
  authoritativeMessages(threadId: string, emptyView: boolean) {
    if (!this.hasView(threadId)) return;
    this.work?.controller.abort();
    this.work = undefined;
    this.older = null;
    this.fromMessageId = null;
    this.prefixThroughMessageId = undefined;
    this.truncatedInput = false;
    this.knownEmptyView = emptyView;
    this.publish({
      negotiated: true,
      hasOlder: false,
      loadingOlder: false,
      olderMessages: [],
    });
  }

  delivered(threadId: string, watermark: RunWatermark) {
    if (this.threadId === threadId && this.snapshot.negotiated)
      this.watermark = watermark;
  }

  accept(threadId: string, page: RunHistoryPage) {
    if (this.threadId !== threadId) return;
    if (page.resetView) this.reset(threadId);
    this.revision = page.revision;
    if (!this.snapshot.negotiated) {
      this.older = page.olderCursor;
      this.truncatedInput = this.older !== null;
    }
    this.newer = page.newerCursor ?? this.newer;
    this.watermark = page.watermark;
    if (!this.snapshot.negotiated)
      this.publish({
        ...this.snapshot,
        negotiated: true,
        hasOlder: this.older !== null,
      });
  }

  loadOlder = (): Promise<void> => {
    if (this.work) return this.work.promise;
    const before = this.older;
    const threadId = this.threadId;
    if (!before || !threadId) return Promise.resolve();
    const controller = new AbortController();
    const promise = Promise.resolve().then(async () => {
      try {
        const { page, messages } = await this.read(
          threadId,
          before,
          controller.signal,
          this.revision,
        );
        if (controller.signal.aborted) return;
        if (page.resetView) {
          await this.refresh(threadId, controller.signal);
          return;
        }
        if (page.olderCursor === before)
          throw new Error("Run history page did not advance");
        const ids = new Set(
          this.snapshot.olderMessages.map((message) => message.id),
        );
        this.older = page.olderCursor;
        this.publish({
          ...this.snapshot,
          hasOlder: this.older !== null,
          olderMessages: [
            ...messages.filter((message) => !ids.has(message.id)),
            ...this.snapshot.olderMessages,
          ],
        });
      } finally {
        if (!controller.signal.aborted) {
          this.work = undefined;
          this.publish({ ...this.snapshot, loadingOlder: false });
        }
      }
    });
    this.work = { controller, promise };
    this.publish({ ...this.snapshot, loadingOlder: true });
    return promise;
  };

  private publish(snapshot: IntelligenceRunHistorySnapshot) {
    if (this.snapshot === snapshot) return;
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }
}
