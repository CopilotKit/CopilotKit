import { authoritativeActivityTypes } from "@ag-ui/client";
import type {
  AbstractAgent,
  AgentSubscriber,
  Message,
  MessagesSnapshotEvent,
} from "@ag-ui/client";

/** View-only older messages. Live agent state and reconnect positions stay independent. */
export interface IntelligenceRunHistorySnapshot {
  readonly negotiated: boolean;
  readonly hasOlder: boolean;
  readonly loadingOlder: boolean;
  /** Most recent older-page failure. Call loadOlder again to retry the same page. */
  readonly olderError: Error | null;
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

/**
 * Combine view-only older rows with current agent messages without changing either list.
 * A live replacement keeps the historical position of its ID.
 */
export function mergeIntelligenceRunHistoryMessages(
  olderMessages: readonly Message[],
  currentMessages: Message[],
): Message[];
export function mergeIntelligenceRunHistoryMessages(
  olderMessages: readonly Message[],
  currentMessages: readonly Message[],
): readonly Message[];
export function mergeIntelligenceRunHistoryMessages(
  olderMessages: readonly Message[],
  currentMessages: readonly Message[],
): readonly Message[] {
  if (olderMessages.length === 0) return currentMessages;
  const current = new Map(
    currentMessages.map((message) => [message.id, message]),
  );
  const merged = olderMessages.map((message) => {
    const replacement = current.get(message.id);
    current.delete(message.id);
    return replacement ?? message;
  });
  return [...merged, ...current.values()];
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
  olderError: null,
  olderMessages: [],
};

/** Keep subscriptions made before a proxy discovers its transport. */
export class ProxyRunHistory implements IntelligenceRunHistory {
  private readonly listeners = new Set<() => void>();
  private bound?: IntelligenceRunHistory;
  private unsubscribe?: () => void;

  constructor(
    private readonly current: () => IntelligenceRunHistory | undefined,
  ) {}

  getSnapshot = () => this.current()?.getSnapshot() ?? empty;
  loadOlder = () => this.current()?.loadOlder() ?? Promise.resolve();

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    this.bind();
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
        this.bound = undefined;
      }
    };
  };

  bind() {
    const source = this.current();
    if (this.bound === source || !this.listeners.size) return;
    this.unsubscribe?.();
    this.bound = source;
    this.unsubscribe = source?.subscribe(this.notify);
    this.notify();
  }

  private notify = () => {
    for (const listener of this.listeners) listener();
  };
}

type HiddenRoleScope = {
  ordinary: boolean;
  reasoning: boolean;
  ownedActivities: Set<string> | null;
};

/**
 * Apply the same snapshot authority as AG-UI to rows outside the live reducer.
 * A matching ID updates at its old position. A deleted row cannot reclaim that
 * position if a later snapshot adds the same ID as a new message.
 */
class HiddenSnapshotRows {
  private untouched: HiddenRoleScope = {
    ordinary: true,
    reasoning: true,
    ownedActivities: new Set(),
  };
  private touched = new Map<
    string,
    { original: HiddenRoleScope; current?: Message }
  >();

  private retained(message: Message, scope: HiddenRoleScope) {
    if (message.role === "reasoning") return scope.reasoning;
    if (message.role === "activity")
      return (
        scope.ownedActivities !== null &&
        !scope.ownedActivities.has(message.activityType)
      );
    return scope.ordinary;
  }

  snapshot(event: MessagesSnapshotEvent) {
    const owned = authoritativeActivityTypes(event);
    const ownsAll =
      owned === null ||
      (owned === undefined &&
        event.messages.some((m) => m.role === "activity"));
    const scope = {
      ordinary: false,
      reasoning: !event.messages.some((m) => m.role === "reasoning"),
      ownedActivities: ownsAll ? null : new Set(owned),
    };
    const incoming = new Map(event.messages.map((m) => [m.id, m]));
    for (const [id, position] of this.touched) {
      if (position.current) {
        position.current =
          incoming.get(id) ??
          (this.retained(position.current, scope)
            ? position.current
            : undefined);
      }
    }
    for (const message of event.messages) {
      if (!this.touched.has(message.id))
        this.touched.set(message.id, {
          original: this.untouched,
          current: message,
        });
    }
    this.untouched = {
      ordinary: false,
      reasoning: this.untouched.reasoning && scope.reasoning,
      ownedActivities:
        this.untouched.ownedActivities && scope.ownedActivities
          ? new Set([
              ...this.untouched.ownedActivities,
              ...scope.ownedActivities,
            ])
          : null,
    };
    return (message: Message) =>
      incoming.get(message.id) ??
      (this.retained(message, scope) ? message : undefined);
  }

  page(messages: Message[]): Message[] {
    return messages.flatMap((message) => {
      const position = this.touched.get(message.id);
      if (position)
        return position.current && this.retained(message, position.original)
          ? [position.current]
          : [];
      return this.retained(message, this.untouched) ? [message] : [];
    });
  }

  clone() {
    const copy = new HiddenSnapshotRows();
    copy.untouched = this.untouched;
    copy.touched = new Map(
      Array.from(this.touched, ([id, position]) => [id, { ...position }]),
    );
    return copy;
  }
}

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
  private catchupIncomplete = false;
  private hiddenRows?: HiddenSnapshotRows;
  private reasoningOnly = false;
  private visibleReasoning = new Set<string>();
  // Only the server can establish this boundary. Client edits and older-page
  // loads must never move it. Undefined denotes an older or ambiguous view.
  private observedThroughMessageId?: string | null;
  private observedRoles = new Map<string, Message["role"] | undefined>();
  fromMessageId: string | null = null;
  prefixThroughMessageId?: string | null;
  knownEmptyView = false;
  private revision?: string;

  /** Only generated page snapshots use this reducer. Raw snapshots keep their AG-UI semantics. */
  readonly projection: AgentSubscriber = {
    onMessagesSnapshotEvent: ({ event, messages }) => {
      const mode = event.metadata?.cpki_run_history_page;
      if (mode === "replace" || mode === "append") {
        const tail = event.metadata?.cpki_run_history_model_tail;
        if (mode === "replace") this.observedRoles.clear();
        if (cursor(tail)) {
          this.observedThroughMessageId = tail;
        } else if (mode === "replace") {
          this.observedThroughMessageId = undefined;
        }
        if (this.observedThroughMessageId !== undefined) {
          for (const message of event.messages)
            if (message.role !== "activity")
              this.observedRoles.set(message.id, message.role);
          // A state-only window can prove the ID without revealing its role.
          if (this.observedThroughMessageId !== null) {
            const id = this.observedThroughMessageId;
            const role = this.observedRoles.get(id);
            this.observedRoles.delete(id);
            this.observedRoles.set(id, role);
          }
        }
      }
      if (mode === "replace") {
        this.knownEmptyView = !event.messages.length;
        this.visibleReasoning.clear();
        this.rememberReasoning(event.messages);
        this.reasoningOnly = false;
        this.hiddenRows = undefined;
        this.fromMessageId =
          event.messages.find((message) => message.role !== "activity")?.id ??
          null;
        const tail = event.metadata?.cpki_run_history_model_tail;
        this.prefixThroughMessageId =
          this.fromMessageId === null && cursor(tail) ? tail : undefined;
        return { messages: event.messages, stopPropagation: true };
      }
      if (mode === "append") {
        this.rememberReasoning(event.messages);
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
    private readonly currentThread: () => string,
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

  getSnapshot = () =>
    this.threadId === this.currentThread() ? this.snapshot : empty;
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
    this.catchupIncomplete = false;
    this.hiddenRows = undefined;
    this.reasoningOnly = false;
    this.visibleReasoning.clear();
    this.observedThroughMessageId = undefined;
    this.observedRoles.clear();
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
    copy.catchupIncomplete = this.catchupIncomplete;
    copy.hiddenRows = this.hiddenRows?.clone();
    copy.reasoningOnly = this.reasoningOnly;
    copy.visibleReasoning = new Set(this.visibleReasoning);
    copy.observedThroughMessageId = this.observedThroughMessageId;
    copy.observedRoles = new Map(this.observedRoles);
    copy.fromMessageId = this.fromMessageId;
    copy.prefixThroughMessageId = this.prefixThroughMessageId;
    copy.knownEmptyView = this.knownEmptyView;
    copy.snapshot = { ...this.snapshot, loadingOlder: false };
  }

  select(threadId: string) {
    if (this.threadId !== threadId) this.reset(threadId);
  }

  private rememberReasoning(messages: readonly Message[]) {
    for (const message of messages)
      if (message.role === "reasoning") this.visibleReasoning.add(message.id);
  }

  /** A persisted RUN_STARTED carries the newly stored input. A repeated ID keeps its place. */
  deliveredInput(threadId: string, messages: readonly Message[] | undefined) {
    if (!this.hasView(threadId) || this.observedThroughMessageId === undefined)
      return;
    for (const message of messages ?? []) {
      if (message.role !== "activity")
        this.deliveredNewId(threadId, message.id, message.role);
    }
  }

  /** A streamed message starts once. Updating one already in the view does not append it. */
  deliveredNewId(
    threadId: string,
    id: string,
    role: Message["role"] = "assistant",
  ) {
    if (
      !this.hasView(threadId) ||
      this.observedThroughMessageId === undefined ||
      this.observedRoles.has(id)
    )
      return;
    this.observedRoles.set(id, role);
    this.observedThroughMessageId = id;
  }

  /** AG-UI positions tool results after their parent, which can be earlier than the tail. */
  deliveredToolResult(
    threadId: string,
    message: Message,
    messages: readonly Message[],
  ) {
    if (
      !this.hasView(threadId) ||
      this.observedThroughMessageId === undefined ||
      this.observedRoles.has(message.id)
    )
      return;
    const prior = this.observedThroughMessageId;
    const end = messages.findIndex((item) => item.id === prior);
    const inserted = messages.findIndex((item) => item.id === message.id);
    if (prior === null || (end >= 0 && inserted > end)) {
      this.deliveredNewId(threadId, message.id, message.role);
      return;
    }
    // Preserve the tool's actual position for later raw snapshots. A local
    // edit may have removed the tail, so it cannot prove a new final row.
    const successor = messages
      .slice(inserted + 1)
      .find((row) => this.observedRoles.has(row.id));
    const order = new Map<string, Message["role"] | undefined>();
    for (const [id, role] of this.observedRoles) {
      if (id === (successor?.id ?? prior)) order.set(message.id, message.role);
      order.set(id, role);
    }
    this.observedRoles = order;
  }

  deliveredReasoning(id: string) {
    this.visibleReasoning.add(id);
  }

  /** A missed checkpoint leaves the previous cursor usable but the model input unconfirmed. */
  awaitCatchup(threadId: string): void {
    if (this.threadId === threadId) this.catchupIncomplete = true;
  }

  hasPendingCatchup(threadId: string): boolean {
    return this.threadId === threadId && this.catchupIncomplete;
  }

  hasTruncatedInput(threadId: string): boolean {
    return this.threadId === threadId && this.truncatedInput;
  }

  modelHistory(threadId: string, messages: Message[]) {
    if (!this.hasView(threadId)) return undefined;
    if (!this.truncatedInput) {
      return this.observedThroughMessageId === undefined
        ? undefined
        : {
            version: 1,
            fromMessageId: null,
            prefixThroughMessageId: null,
            observedThroughMessageId: this.observedThroughMessageId,
          };
    }
    this.rememberReasoning(messages);
    const present = new Set(messages.map((message) => message.id));
    return {
      version: 1,
      fromMessageId: this.fromMessageId,
      ...(this.observedThroughMessageId !== undefined && {
        observedThroughMessageId: this.observedThroughMessageId,
      }),
      prefixThroughMessageId: this.prefixThroughMessageId,
      ...(this.reasoningOnly && {
        deletedReasoningIds: Array.from(this.visibleReasoning).filter(
          (id) => !present.has(id),
        ),
      }),
    };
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

  /** Reconcile live snapshots with rows held outside the AG-UI reducer. */
  authoritativeMessages(
    threadId: string,
    event: MessagesSnapshotEvent,
    visible: readonly Message[],
  ) {
    if (!this.hasView(threadId)) return;
    this.work?.controller.abort();
    this.work = undefined;
    const rows = this.hiddenRows ?? new HiddenSnapshotRows();
    const apply = rows.snapshot(event);
    this.hiddenRows = this.older ? rows : undefined;
    const olderMessages = this.snapshot.olderMessages.flatMap(
      (message) => apply(message) ?? [],
    );
    this.rememberReasoning(visible);
    const hasReasoning = event.messages.some(
      (message) => message.role === "reasoning",
    );
    if (this.observedThroughMessageId !== undefined) {
      // AG-UI keeps matching IDs in their previous order and appends new
      // IDs. A model-only snapshot also keeps earlier reasoning in place.
      // Use server-confirmed roles and order, independently of local edits.
      const supplied = new Map(
        event.messages.map((message) => [message.id, message]),
      );
      for (const [id, role] of this.observedRoles) {
        const next = supplied.get(id);
        if (
          next?.role === "activity" ||
          (!next && (hasReasoning || role !== "reasoning"))
        )
          this.observedRoles.delete(id);
      }
      for (const message of event.messages) {
        if (message.role !== "activity")
          this.observedRoles.set(message.id, message.role);
      }
      let last: string | undefined;
      for (const id of this.observedRoles.keys()) last = id;
      if (last !== undefined) this.observedThroughMessageId = last;
      else if (!this.truncatedInput || hasReasoning)
        this.observedThroughMessageId = null;
      // With an unseen prefix, an empty snapshot can retain hidden reasoning.
      // Keep the last proved value so the runtime checks it under the lease.
    }
    if (hasReasoning) {
      this.truncatedInput = false;
      this.visibleReasoning.clear();
    }
    this.rememberReasoning(event.messages);
    this.reasoningOnly = this.truncatedInput;
    this.fromMessageId =
      event.messages.find((message) => message.role !== "activity")?.id ?? null;
    this.prefixThroughMessageId = undefined;
    this.knownEmptyView =
      !event.messages.length && !visible.some((message) => apply(message));
    this.publish({ ...this.snapshot, loadingOlder: false, olderMessages });
  }

  /** Commit a reduced older activity only while its page and original value remain displayed. */
  replaceOlderMessage(threadId: string, original: Message, next: Message) {
    if (!this.hasView(threadId) || threadId !== this.currentThread()) return;
    const messages = this.snapshot.olderMessages;
    const index = messages.indexOf(original);
    if (index < 0) return;
    const updated = [...messages];
    updated[index] = next;
    this.publish({ ...this.snapshot, olderMessages: updated });
  }

  delivered(threadId: string, watermark: RunWatermark) {
    if (this.threadId === threadId && this.snapshot.negotiated)
      this.watermark = watermark;
  }

  accept(threadId: string, page: RunHistoryPage) {
    if (this.threadId !== threadId) return;
    this.revision = page.revision;
    this.catchupIncomplete = page.hasNewer;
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
    if (!before || !threadId || threadId !== this.currentThread())
      return Promise.resolve();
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
        const olderRows = (this.hiddenRows?.page(messages) ?? messages).filter(
          (message) => !ids.has(message.id),
        );
        if (this.observedThroughMessageId !== undefined) {
          const order = new Map<string, Message["role"] | undefined>();
          for (const m of olderRows)
            if (m.role !== "activity" && !this.observedRoles.has(m.id))
              order.set(m.id, m.role);
          for (const [id, role] of this.observedRoles) order.set(id, role);
          this.observedRoles = order;
        }
        this.older = page.olderCursor;
        this.publish({
          ...this.snapshot,
          hasOlder: this.older !== null,
          olderMessages: [...olderRows, ...this.snapshot.olderMessages],
        });
        if (!this.older) this.hiddenRows = undefined;
      } catch (cause) {
        if (controller.signal.aborted) return;
        const olderError =
          cause instanceof Error ? cause : new Error(String(cause));
        this.publish({ ...this.snapshot, olderError });
        throw olderError;
      } finally {
        if (!controller.signal.aborted) {
          this.work = undefined;
          this.publish({ ...this.snapshot, loadingOlder: false });
        }
      }
    });
    this.work = { controller, promise };
    this.publish({ ...this.snapshot, loadingOlder: true, olderError: null });
    return promise;
  };

  private publish(snapshot: IntelligenceRunHistorySnapshot) {
    if (this.snapshot === snapshot) return;
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }
}
