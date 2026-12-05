import React, {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import {
  defaultRangeExtractor,
  elementScroll,
  observeElementOffset,
  observeElementRect,
  useVirtualizer,
} from "@tanstack/react-virtual";
import type {
  Range,
  ReactVirtualizer,
  VirtualItem,
  Virtualizer,
} from "@tanstack/react-virtual";
import { ScrollElementContext } from "./scroll-element-context";
import {
  ScrollPinnedContext,
  ScrollPinnedReaderContext,
} from "./scroll-pinned-context";
import type { WithSlots } from "../../lib/slots";
import { renderSlot, isReactComponentType } from "../../lib/slots";
import { prefersReducedMotion } from "../../lib/prefers-reduced-motion";
import CopilotChatAssistantMessage from "./CopilotChatAssistantMessage";
import type { CopilotChatFeedbackMessage } from "./CopilotChatAssistantMessage";
import CopilotChatUserMessage from "./CopilotChatUserMessage";
import CopilotChatReasoningMessage from "./CopilotChatReasoningMessage";
import {
  MessageFeedbackScopeContext,
  useLearningFeedbackEnabled,
} from "./message-feedback";
import type { MessageFeedbackScope } from "./message-feedback";
import CopilotChatWorkSummary from "./CopilotChatWorkSummary";
import { Collapsible } from "./CopilotChatToolCallGroup";
import { ToolCallDisplayContext } from "./tool-call-display-context";
import type { ToolCallDisplayContextValue } from "./tool-call-display-context";
import { getToolCallLayouts, getTurnWork } from "./tool-call-layout";
import type {
  CopilotChatToolCallDisplay,
  ToolCallEntry,
  TurnWork,
} from "./tool-call-layout";
import { useToolCallRendererNames } from "../../hooks/use-render-tool-call";
import type {
  ActivityMessage,
  AssistantMessage,
  Message,
  ReasoningMessage,
  ToolMessage,
  UserMessage,
} from "@ag-ui/core";
import { twMerge } from "tailwind-merge";
import { useRenderActivityMessage, useRenderCustomMessages } from "../../hooks";
import { useCopilotKit } from "../../providers/CopilotKitProvider";
import { useCopilotChatConfiguration } from "../../providers/CopilotChatConfigurationProvider";
import {
  IntelligenceIndicator,
  getIntelligenceTurnAnchors,
} from "../intelligence-indicator";
import type { IntelligenceIndicatorView } from "../intelligence-indicator";
import {
  DEFAULT_AGENT_ID,
  commitRowKeyStore,
  createRowKeyStore,
  resolveRowRenderKeysById,
} from "@copilotkit/shared";
import type { RowKeyStore } from "@copilotkit/shared";

/**
 * Resolves a slot value into a { Component, slotProps } pair, handling the three
 * slot forms: a component type, a className string, or a partial-props object.
 */
function resolveSlotComponent<T extends React.ComponentType<any>>(
  slot: unknown,
  DefaultComponent: T,
): { Component: T; slotProps: Partial<React.ComponentProps<T>> | undefined } {
  if (isReactComponentType(slot)) {
    return { Component: slot as T, slotProps: undefined };
  }
  if (typeof slot === "string") {
    return {
      Component: DefaultComponent,
      slotProps: { className: slot } as unknown as Partial<
        React.ComponentProps<T>
      >,
    };
  }
  if (slot && typeof slot === "object") {
    return {
      Component: DefaultComponent,
      slotProps: slot as Partial<React.ComponentProps<T>>,
    };
  }
  return { Component: DefaultComponent, slotProps: undefined };
}

/**
 * Memoized wrapper for assistant messages to prevent re-renders when other messages change.
 */
const MemoizedAssistantMessage = React.memo(
  function MemoizedAssistantMessage({
    message,
    messages,
    isRunning,
    isLatest,
    AssistantMessageComponent,
    slotProps,
  }: {
    message: AssistantMessage;
    messages: Message[];
    isRunning: boolean;
    isLatest: boolean;
    AssistantMessageComponent: typeof CopilotChatAssistantMessage;
    slotProps?: Partial<
      React.ComponentProps<typeof CopilotChatAssistantMessage>
    >;
  }) {
    return (
      <AssistantMessageComponent
        message={message}
        messages={messages}
        isRunning={isRunning}
        isLatest={isLatest}
        {...slotProps}
      />
    );
  },
  (prevProps, nextProps) => {
    // Only re-render if this specific message changed
    if (prevProps.message.id !== nextProps.message.id) return false;
    if (prevProps.message.content !== nextProps.message.content) return false;

    // Compare tool calls if present
    const prevToolCalls = prevProps.message.toolCalls;
    const nextToolCalls = nextProps.message.toolCalls;
    if (prevToolCalls?.length !== nextToolCalls?.length) return false;
    if (prevToolCalls && nextToolCalls) {
      for (let i = 0; i < prevToolCalls.length; i++) {
        const prevTc = prevToolCalls[i]!;
        const nextTc = nextToolCalls[i]!;
        if (prevTc.id !== nextTc.id) return false;
        if (prevTc.function.arguments !== nextTc.function.arguments)
          return false;
      }
    }

    // Check if tool results changed for this message's tool calls.
    // Tool results are separate messages with role="tool" that reference tool call IDs.
    if (prevToolCalls && prevToolCalls.length > 0) {
      const toolCallIds = new Set(prevToolCalls.map((tc) => tc.id));

      const prevToolResults = prevProps.messages.filter(
        (m): m is ToolMessage =>
          m.role === "tool" && toolCallIds.has(m.toolCallId),
      );
      const nextToolResults = nextProps.messages.filter(
        (m): m is ToolMessage =>
          m.role === "tool" && toolCallIds.has(m.toolCallId),
      );

      if (prevToolResults.length !== nextToolResults.length) return false;

      for (let i = 0; i < prevToolResults.length; i++) {
        if (prevToolResults[i]!.content !== nextToolResults[i]!.content)
          return false;
      }
    }

    // A message renders as in-progress (toolbar hidden) only while it is the
    // latest one and the run is going. Re-render when that flips, including a
    // message that stops being the latest mid-run; not for every change in
    // either flag, so earlier messages stay put while a new one streams in.
    if (
      (prevProps.isRunning && prevProps.isLatest) !==
      (nextProps.isRunning && nextProps.isLatest)
    )
      return false;

    // Check if component reference changed
    if (
      prevProps.AssistantMessageComponent !==
      nextProps.AssistantMessageComponent
    )
      return false;

    // Check if slot props changed
    if (prevProps.slotProps !== nextProps.slotProps) return false;

    return true;
  },
);

/**
 * Memoized wrapper for user messages to prevent re-renders when other messages change.
 */
const MemoizedUserMessage = React.memo(
  function MemoizedUserMessage({
    message,
    UserMessageComponent,
    slotProps,
  }: {
    message: UserMessage;
    UserMessageComponent: typeof CopilotChatUserMessage;
    slotProps?: Partial<React.ComponentProps<typeof CopilotChatUserMessage>>;
  }) {
    return <UserMessageComponent message={message} {...slotProps} />;
  },
  (prevProps, nextProps) => {
    // Only re-render if this specific message changed
    if (prevProps.message.id !== nextProps.message.id) return false;
    if (prevProps.message.content !== nextProps.message.content) return false;
    if (prevProps.UserMessageComponent !== nextProps.UserMessageComponent)
      return false;
    // Check if slot props changed
    if (prevProps.slotProps !== nextProps.slotProps) return false;
    return true;
  },
);

/**
 * Memoized wrapper for activity messages to prevent re-renders when other messages change.
 */
const MemoizedActivityMessage = React.memo(
  function MemoizedActivityMessage({
    message,
    renderActivityMessage,
  }: {
    message: ActivityMessage;
    renderActivityMessage: (
      message: ActivityMessage,
    ) => React.ReactElement | null;
  }) {
    return renderActivityMessage(message);
  },
  (prevProps, nextProps) => {
    // Message ID changed = different message, must re-render
    if (prevProps.message.id !== nextProps.message.id) return false;

    // Activity type changed = must re-render
    if (prevProps.message.activityType !== nextProps.message.activityType)
      return false;

    // Compare content using JSON.stringify (native code, handles deep comparison)
    if (
      JSON.stringify(prevProps.message.content) !==
      JSON.stringify(nextProps.message.content)
    )
      return false;

    return true;
  },
);

/**
 * Memoized wrapper for reasoning messages to prevent re-renders when other messages change.
 */
const MemoizedReasoningMessage = React.memo(
  function MemoizedReasoningMessage({
    message,
    messages,
    isRunning,
    isLatest,
    ReasoningMessageComponent,
    slotProps,
  }: {
    message: ReasoningMessage;
    messages: Message[];
    isRunning: boolean;
    isLatest: boolean;
    ReasoningMessageComponent: typeof CopilotChatReasoningMessage;
    slotProps?: Partial<
      React.ComponentProps<typeof CopilotChatReasoningMessage>
    >;
  }) {
    return (
      <ReasoningMessageComponent
        message={message}
        messages={messages}
        isRunning={isRunning}
        isLatest={isLatest}
        {...slotProps}
      />
    );
  },
  (prevProps, nextProps) => {
    // Only re-render if this specific message changed
    if (prevProps.message.id !== nextProps.message.id) return false;
    if (prevProps.message.content !== nextProps.message.content) return false;

    // Re-render when "latest" status changes (e.g. reasoning message is no longer the last message
    // because a text message was added after it — this transitions isStreaming from true to false)
    if (prevProps.isLatest !== nextProps.isLatest) return false;

    // Only care about isRunning if this message is CURRENTLY the latest
    if (nextProps.isLatest && prevProps.isRunning !== nextProps.isRunning)
      return false;

    // Check if component reference changed
    if (
      prevProps.ReasoningMessageComponent !==
      nextProps.ReasoningMessageComponent
    )
      return false;

    // Check if slot props changed
    if (prevProps.slotProps !== nextProps.slotProps) return false;

    return true;
  },
);

/**
 * Memoized wrapper for custom messages to prevent re-renders when other messages change.
 */
const MemoizedCustomMessage = React.memo(
  function MemoizedCustomMessage({
    message,
    position,
    renderCustomMessage,
  }: {
    message: Message;
    position: "before" | "after";
    renderCustomMessage: (params: {
      message: Message;
      position: "before" | "after";
    }) => React.ReactElement | null;
    stateSnapshot?: unknown;
  }) {
    return renderCustomMessage({ message, position });
  },
  (prevProps, nextProps) => {
    // Only re-render if the message or position changed
    if (prevProps.message.id !== nextProps.message.id) return false;
    if (prevProps.position !== nextProps.position) return false;
    // Compare message content - for assistant messages this is a string, for others may differ
    if (prevProps.message.content !== nextProps.message.content) return false;
    if (prevProps.message.role !== nextProps.message.role) return false;
    // Compare state snapshot - custom renderers may depend on state
    if (
      JSON.stringify(prevProps.stateSnapshot) !==
      JSON.stringify(nextProps.stateSnapshot)
    )
      return false;
    // Note: We don't compare renderCustomMessage function reference because it changes
    // frequently. The message and state comparison is sufficient to determine if a re-render is needed.
    return true;
  },
);

/**
 * Collapse tool calls that share an id, keeping first-seen order.
 *
 * Older AG-UI clients appended to the parent message's `toolCalls` without
 * checking whether that id was already present. So whenever a start event was
 * applied twice — which the human-in-the-loop flow triggers when the run syncs
 * after `respond()` — the message ended up carrying the same call twice. The
 * second copy has EMPTY `arguments`, because a start event carries none; the
 * args arrive later as TOOL_CALL_ARGS deltas addressed to the first copy.
 *
 * Left alone that renders the same tool call twice: once populated and once
 * blank (an approval card with no transaction id, offering live buttons for an
 * action already taken), and React warns "Encountered two children with the
 * same key" because the call id is the render key.
 *
 * The empty copy is the redundant one, so prefer whichever entry actually
 * carries arguments rather than blindly taking the first.
 */
function dedupeToolCalls(
  toolCalls: NonNullable<AssistantMessage["toolCalls"]>,
): NonNullable<AssistantMessage["toolCalls"]> {
  const byId = new Map<string, (typeof toolCalls)[number]>();
  for (const toolCall of toolCalls) {
    const existing = byId.get(toolCall.id);
    if (!existing) {
      byId.set(toolCall.id, toolCall);
      continue;
    }
    if (!existing.function?.arguments && toolCall.function?.arguments) {
      byId.set(toolCall.id, toolCall);
    }
  }
  return byId.size === toolCalls.length ? toolCalls : [...byId.values()];
}

/**
 * Unite the tool calls of two occurrences of the same assistant message,
 * keeping first-seen order. Each occurrence can hold only some of the calls,
 * so neither list may replace the other.
 *
 * For an id present in both, the later occurrence wins when it carries
 * arguments: it is the newer streaming update. A blank later copy never
 * replaces a populated one.
 */
function mergeToolCalls(
  earlier: NonNullable<AssistantMessage["toolCalls"]>,
  later: NonNullable<AssistantMessage["toolCalls"]>,
): NonNullable<AssistantMessage["toolCalls"]> {
  const byId = new Map(earlier.map((toolCall) => [toolCall.id, toolCall]));
  for (const toolCall of later) {
    const existing = byId.get(toolCall.id);
    if (
      !existing ||
      toolCall.function?.arguments ||
      !existing.function?.arguments
    ) {
      byId.set(toolCall.id, toolCall);
    }
  }
  return [...byId.values()];
}

/**
 * Deduplicates messages by ID. For assistant messages, merges occurrences:
 * recovers non-empty content from any earlier occurrence if the latest wiped it
 * (empty string means the streaming update cleared the field, not blank text).
 * Tool calls from every occurrence are kept: a copy can hold only some of the
 * calls, so when two occurrences both carry tool calls they are united by id.
 * If the latest has undefined toolCalls they are recovered from earlier
 * occurrences; an explicit empty array [] is treated as intentional and kept.
 * For all other roles, keeps the last entry.
 *
 * @internal Exported for unit testing only — not part of the public API.
 */
export function deduplicateMessages(messages: Message[]): Message[] {
  const acc = new Map<string, Message>();
  for (const message of messages) {
    const existing = acc.get(message.id);
    if (
      existing &&
      message.role === "assistant" &&
      existing.role === "assistant"
    ) {
      // Empty string means the streaming update cleared the field — fall back to
      // any non-empty content seen earlier. Use { ...existing, ...message } so
      // fields present only in an earlier occurrence are not silently dropped.
      const content = message.content || existing.content;
      // Each occurrence may hold only some of the calls, so when both
      // carry tool calls, unite them. Each list is collapsed on its own first,
      // so duplicates within one occurrence keep the first populated copy.
      // undefined toolCalls means this chunk had no tool call activity — recover
      // from earlier occurrences. An explicit [] means all tool calls completed.
      const toolCalls =
        message.toolCalls?.length && existing.toolCalls?.length
          ? mergeToolCalls(
              dedupeToolCalls(existing.toolCalls),
              dedupeToolCalls(message.toolCalls),
            )
          : (message.toolCalls ?? existing.toolCalls);
      acc.set(message.id, {
        ...existing,
        ...message,
        content,
        toolCalls: toolCalls ? dedupeToolCalls(toolCalls) : toolCalls,
      } as AssistantMessage);
    } else if (message.role === "assistant" && message.toolCalls) {
      // Duplicate call ids also arrive on a message that was never itself
      // duplicated, so this cannot live in the merge branch above.
      acc.set(message.id, {
        ...message,
        toolCalls: dedupeToolCalls(message.toolCalls),
      } as AssistantMessage);
    } else {
      acc.set(message.id, message);
    }
  }
  return [...acc.values()];
}

/** What the view passes the wrapper of a message group. */
export interface MessageGroupWrapperProps<S = unknown> {
  /** The group's key, as returned by `groupMessages`. */
  groupKey: string;
  /** The messages in the group, in order. */
  messages: Message[];
  /** The default rendering of the group's messages. */
  children: React.ReactNode;
  /**
   * State the view keeps for this group, keyed by `groupKey`. It survives the
   * row leaving the window and the wrapper remounting, is dropped once the key
   * no longer appears, and is cleared when the thread changes. `undefined`
   * until first set.
   */
  state: S | undefined;
  setState: (next: S) => void;
}

/** Several messages rendered as one row, inside an app-provided wrapper. */
export interface MessageGroup<S = unknown> {
  type: "group";
  /**
   * Identifies the group across renders: its React key and the key its state
   * is held under. Keep it stable while the thread streams, e.g. the id of the
   * group's first message.
   */
  key: string;
  messages: Message[];
  /**
   * Define it once at module level. A component created inside
   * `groupMessages` is a new type on every call and remounts each time.
   */
  wrapper: React.ComponentType<MessageGroupWrapperProps<S>>;
}

/** One row of the message list: a single message, or a group of them. */
export type MessageRow = { type: "message"; message: Message } | MessageGroup;

/** At most this many rows are rendered beyond the viewport on either side. */
const MAX_OVERSCAN_ROWS = 400;

/** A row holding a single message, rendered as it would be ungrouped. */
export function messageRow(message: Message): MessageRow {
  return { type: "message", message };
}

/** A row holding a group of messages, rendered inside `wrapper`. */
export function messageGroup<S>(
  group: Omit<MessageGroup<S>, "type">,
): MessageRow {
  // A group's state type is between it and its own wrapper; the row list only
  // hands back what that wrapper set. Erased once here so groups with
  // different state types can share one array.
  return { type: "group", ...group } as unknown as MessageGroup;
}

// Row keys are shared by React, the virtualizer and the scroll anchor. Each row
// type has its own prefix, so a message ID can never equal a group's key.
const GROUP_ROW_KEY_PREFIX = "copilotkit-group:";
const MESSAGE_ROW_KEY_PREFIX = "copilotkit-message:";

export type CopilotChatMessageViewProps = Omit<
  WithSlots<
    {
      assistantMessage: typeof CopilotChatAssistantMessage;
      userMessage: typeof CopilotChatUserMessage;
      reasoningMessage: typeof CopilotChatReasoningMessage;
      cursor: typeof CopilotChatMessageView.Cursor;
      intelligenceIndicator: typeof IntelligenceIndicatorView;
      /** The "Working… / Worked for 9s" line of the `"turn"` tool-call display. */
      workSummary: typeof CopilotChatWorkSummary;
    },
    {
      isRunning?: boolean;
      messages?: Message[];
      /**
       * Reshapes the message list before it renders: drop, replace or reorder
       * messages with the whole list in view. Receives the list after duplicate
       * ids are merged. Row keys, virtualization and rendering all work off
       * the returned list, so a dropped message takes no row.
       *
       * Tool-call cards still look up their results in the full list, so
       * hiding tool-result messages here does not strip results from them.
       *
       * Memoized on the input list and this function — pass a stable function
       * (e.g. `useCallback`) or it reruns on every render.
       */
      transformMessages?: (messages: Message[]) => Message[];
      /**
       * Splits the message list into rows. Return `messageRow(message)` for a
       * message that renders on its own, and `messageGroup({ key, messages,
       * wrapper })` for messages that render together inside `wrapper` — a
       * collapsible block of tool calls, say. Receives the list after
       * `transformMessages`. Each row is one virtualized row.
       *
       * Return each message in at most one row. Tool-call cards still find
       * their results in the full list.
       *
       * Memoized on its input and this function — pass a stable function.
       */
      groupMessages?: (messages: Message[]) => MessageRow[];
      /**
       * Whether reply thumbs record ratings for Automatic Learning once a
       * Trajectory has started. Defaults to `true`; set `false` to keep the
       * thumbs to your own `onThumbsUp` / `onThumbsDown` handlers and slots.
       */
      messageFeedback?: boolean;
      /**
       * How tool calls show. Defaults to `"grouped"`: calls made in a row
       * share one card that opens to a row per call. `"line"` and `"stacked"`
       * group them too; `"turn"` folds a reply's whole working phase into
       * "Worked for 9s" once it's done; `"separate"` gives every call its own
       * card. Calls with a renderer of their own always show on their own.
       */
      toolCallDisplay?: CopilotChatToolCallDisplay;
    } & React.HTMLAttributes<HTMLDivElement>
  >,
  "children"
> & {
  children?: (props: {
    isRunning: boolean;
    messages: Message[];
    messageElements: React.ReactElement[];
    interruptElement: React.ReactElement | null;
  }) => React.ReactElement;
};

// Above this many messages, activate TanStack Virtual to avoid mounting the
// full DOM tree. Below the threshold the overhead of virtualization isn't
// worth it and the simpler flat render is faster.
const VIRTUALIZE_THRESHOLD = 50;

/**
 * How long the scroll position must stay still, with no wheel or touch input,
 * before a correction held back during scrolling is written to `scrollTop`.
 */
const SCROLL_SETTLE_MS = 250;

/**
 * The most a held correction moves per frame once it is written. Safari can
 * still drop a write when a new gesture starts in the same frame; a small
 * step keeps that from showing.
 */
const SETTLE_STEP_PX = 4;

/**
 * A virtual row. Positioned by the virtualizer, which writes its `transform`
 * itself (`directDomUpdates`), so the row's style never carries a position.
 */
const VIRTUAL_ROW_STYLE: React.CSSProperties = {
  position: "absolute",
  top: 0,
  left: 0,
  width: "100%",
};

/**
 * What the list keeps in view while its layout changes. `ready` once the
 * change it was taken for has been applied: from then on, the next frame
 * releases it.
 */
type ScrollAnchor =
  | {
      /**
       * The row the reader is on, `offset` px above the view's top. `width`
       * for a width change; otherwise a row changed height (a content anchor),
       * taken at `scrollTop`.
       */
      bottom?: false;
      index: number;
      offset: number;
      width?: boolean;
      scrollTop?: number;
      ready: boolean;
    }
  | {
      /** The bottom, for a width change while the view follows it. */
      bottom: true;
      width: true;
      ready: boolean;
    };

/**
 * The rows' current positions. `getMeasurements` is private on the type, but
 * `measurementsCache` can still lag a resize the virtualizer has not applied
 * yet, and `getOffsetForIndex` clamps to the scroll range, which near the end
 * is not yet the new one.
 */
const measurementsOf = (instance: Virtualizer<HTMLElement, Element>) =>
  (
    instance as unknown as { getMeasurements: () => VirtualItem[] }
  ).getMeasurements();

/**
 * A row below the virtualization threshold: in normal flow, and a block
 * formatting context like the absolutely positioned virtual row, so its height
 * (margins included) is the same on both paths.
 */
const PLAIN_ROW_STYLE: React.CSSProperties = { display: "flow-root" };

/** Entrance fades in the message list: opacity only, no layout change. */
const ROW_ENTER_FADE: Keyframe[] = [{ opacity: 0 }, { opacity: 1 }];
const ROW_ENTER_TIMING: KeyframeAnimationOptions = {
  duration: 180,
  easing: "ease-out",
};
// From 40 %, so the swap from placeholder to content has no blank moment.
const PLACEHOLDER_REVEAL_FADE: Keyframe[] = [{ opacity: 0.4 }, { opacity: 1 }];
const PLACEHOLDER_REVEAL_TIMING: KeyframeAnimationOptions = {
  duration: 150,
  easing: "ease-out",
};

/** A placeholder's look: skeleton lines, themable with `--cpk-message-placeholder`. */
const PLACEHOLDER_BACKGROUND =
  "var(--cpk-message-placeholder, repeating-linear-gradient(transparent 0 12px, rgb(127 127 127 / 0.1) 12px 24px, transparent 24px 36px))";

/**
 * One row of the list, on both paths, so a conversation crossing the
 * virtualization threshold keeps its rows (one element type, one key).
 *
 * A virtual row (`index` set) mounted while the reader seeks with the
 * scrollbar (`deferred`) shows a placeholder of the row's known size until the
 * view rests, then renders its content as deferred, interruptible work, so a
 * fast drag across the history stays smooth. Rows that come into view by
 * continuous scrolling render at once, and a row keeps its content once shown.
 * React 18 ignores `useDeferredValue`'s initial value: no placeholders.
 */
function ListRow({
  index,
  anchorKey,
  deferred = false,
  resting = true,
  size,
  measureRef,
  children,
}: {
  /** The row's index on the virtual path; unset on the plain path. */
  index?: number;
  anchorKey: string;
  deferred?: boolean;
  resting?: boolean;
  size?: number;
  measureRef?: (element: HTMLDivElement | null) => void;
  children: React.ReactNode;
}) {
  const shownRef = useRef(!deferred);
  const ready = React.useDeferredValue(shownRef.current || resting, !deferred);
  if (ready) shownRef.current = true;
  const rowRef = useRef<HTMLDivElement | null>(null);
  const placeholderShownRef = useRef(!ready);
  const attachRow = React.useCallback(
    (element: HTMLDivElement | null) => {
      rowRef.current = element;
      measureRef?.(element);
    },
    [measureRef],
  );
  useLayoutEffect(() => {
    if (!ready) {
      placeholderShownRef.current = true;
      return;
    }
    if (!placeholderShownRef.current) return;
    placeholderShownRef.current = false;
    if (!prefersReducedMotion())
      rowRef.current?.animate?.(
        PLACEHOLDER_REVEAL_FADE,
        PLACEHOLDER_REVEAL_TIMING,
      );
  }, [ready]);
  const style =
    index === undefined
      ? PLAIN_ROW_STYLE
      : ready
        ? VIRTUAL_ROW_STYLE
        : {
            ...VIRTUAL_ROW_STYLE,
            height: size,
            background: PLACEHOLDER_BACKGROUND,
          };
  return (
    <div
      data-index={index}
      data-scroll-anchor={anchorKey}
      data-copilotkit-placeholder={ready ? undefined : ""}
      ref={attachRow}
      style={style}
    >
      {ready ? children : null}
    </div>
  );
}

export function CopilotChatMessageView({
  messages = [],
  assistantMessage,
  userMessage,
  reasoningMessage,
  cursor,
  intelligenceIndicator,
  workSummary,
  isRunning = false,
  transformMessages,
  groupMessages,
  messageFeedback = true,
  toolCallDisplay = "grouped",
  children,
  className,
  ...props
}: CopilotChatMessageViewProps) {
  const isPinnedToBottom = useContext(ScrollPinnedContext);
  const renderCustomMessage = useRenderCustomMessages();
  const { renderActivityMessage } = useRenderActivityMessage();
  const { copilotkit, showIntelligenceIndicator = true } = useCopilotKit();
  const config = useCopilotChatConfiguration();
  const [, forceUpdate] = useReducer((x) => x + 1, 0);

  // Subscribe to state changes so custom message renderers re-render when state updates.
  useEffect(() => {
    if (!config?.agentId) return;
    const agent = copilotkit.getAgent(config.agentId);
    if (!agent) return;

    const subscription = agent.subscribe({
      onStateChanged: forceUpdate,
    });
    return () => subscription.unsubscribe();
  }, [config?.agentId, copilotkit, forceUpdate]);

  // Subscribe to interrupt element changes for in-chat rendering.
  const [interruptElement, setInterruptElement] =
    useState<React.ReactElement | null>(null);
  useEffect(() => {
    setInterruptElement(copilotkit.interruptElement);
    const subscription = copilotkit.subscribe({
      onInterruptElementChanged: ({ interruptElement }) => {
        setInterruptElement(interruptElement);
      },
    });
    return () => subscription.unsubscribe();
  }, [copilotkit]);

  // Helper to get state snapshot for a message (used for memoization)
  const getStateSnapshotForMessage = (messageId: string): unknown => {
    if (!config) return undefined;
    const resolvedRunId =
      copilotkit.getRunIdForMessage(
        config.agentId,
        config.threadId,
        messageId,
      ) ??
      copilotkit
        .getRunIdsForThread(config.agentId, config.threadId)
        .slice(-1)[0];
    if (!resolvedRunId) return undefined;
    return copilotkit.getStateByRun(
      config.agentId,
      config.threadId,
      resolvedRunId,
    );
  };

  const deduplicatedMessages = useMemo(
    () => deduplicateMessages(messages),
    [messages],
  );

  // What actually renders. Everything below — row keys, virtualization,
  // rendering — works off this list. Tool-result lookups keep using the full
  // `messages`, so a transform that hides tool results cannot break the cards
  // that display them.
  const transformedMessages = useMemo(
    () =>
      transformMessages
        ? transformMessages(deduplicatedMessages)
        : deduplicatedMessages,
    [deduplicatedMessages, transformMessages],
  );

  // One entry per virtualized row. Without grouping, every message is its own.
  const rows = useMemo<MessageRow[]>(
    () =>
      groupMessages
        ? groupMessages(transformedMessages)
        : transformedMessages.map(messageRow),
    [transformedMessages, groupMessages],
  );

  // Every message that renders, in the order it renders, whether on its own
  // row or inside a group. The message-level machinery below (row keys, the
  // latest message, Intelligence anchors) reads this, not `rows`.
  const renderedMessages = useMemo(
    () =>
      groupMessages
        ? rows.flatMap((row) =>
            row.type === "group" ? row.messages : [row.message],
          )
        : transformedMessages,
    [rows, groupMessages, transformedMessages],
  );

  // "Latest" means the last row on screen, not the last entry of `messages`:
  // a transform can drop, replace or reorder the tail. Streaming state and the
  // assistant toolbar key off this.
  const latestRenderedId = renderedMessages[renderedMessages.length - 1]?.id;

  // ---------------------------------------------------------------------------
  // Tool-call display
  // ---------------------------------------------------------------------------
  // Groups of calls can span messages (an agent often sends each call as its
  // own message), so they're laid out here for the whole list and handed to
  // each message's tool-call view through context.
  const rendererNames = useToolCallRendererNames();
  const toolCallLayouts = useMemo(
    () =>
      toolCallDisplay === "separate"
        ? new Map()
        : getToolCallLayouts(renderedMessages, messages, rendererNames),
    [toolCallDisplay, renderedMessages, messages, rendererNames],
  );
  const turnWork = useMemo(
    () =>
      toolCallDisplay === "turn"
        ? getTurnWork(renderedMessages, toolCallLayouts)
        : undefined,
    [toolCallDisplay, renderedMessages, toolCallLayouts],
  );
  const turnByFirstMessage = useMemo(() => {
    const byFirst = new Map<string, TurnWork>();
    for (const turn of turnWork?.values() ?? []) {
      byFirst.set(turn.firstMessageId, turn);
    }
    return byFirst;
  }, [turnWork]);

  // The latest reply is keyed by the user message it answers (see getTurnWork).
  let latestTurnKey = "start";
  for (let i = renderedMessages.length - 1; i >= 0; i--) {
    if (renderedMessages[i]!.role === "user") {
      latestTurnKey = renderedMessages[i]!.id;
      break;
    }
  }
  const isWorkingOn = (turnKey: string) =>
    isRunning && turnKey === latestTurnKey;

  // The first row of the turn being written while a run goes on (the row of
  // its user message), else none. At the bottom, these rows' growth is new
  // content, followed with use-stick-to-bottom's animation; any other row
  // changing height is a measurement, and the bottom is kept at once.
  let liveFrom = Infinity;
  if (isRunning) {
    liveFrom = 0;
    for (let index = rows.length - 1; index >= 0; index--) {
      const row = rows[index]!;
      const holdsTurnStart =
        row.type === "group"
          ? row.messages.some((message) => message.id === latestTurnKey)
          : row.message.id === latestTurnKey;
      if (holdsTurnStart) {
        liveFrom = index;
        break;
      }
    }
  }
  const liveFromRef = useRef(liveFrom);
  liveFromRef.current = liveFrom;
  // Set when a row outside the live turn changed height at the bottom; the
  // bottom is then kept in the same callback (see keepBottom).
  const keepBottomRef = useRef(false);

  // Work shows while the agent is on it and folds once the reply is done,
  // unless the user has opened or closed it themselves.
  const [toggledTurns, setToggledTurns] = useState<
    ReadonlyMap<string, boolean>
  >(() => new Map());
  const isWorkOpen = (turnKey: string) =>
    toggledTurns.get(turnKey) ?? isWorkingOn(turnKey);

  // How long the agent worked, for "Worked for 9s": the sum of its runs on
  // the reply, so waiting between them (say, for an approval) doesn't count.
  // Only known for replies this client watched start from the user's
  // message; a restored thread shows the tool count instead. Written during
  // render: each write records a run starting or ending once, so repeating a
  // render changes nothing.
  const workTimesRef = useRef(
    new Map<string, { elapsedMs: number; workingSince?: number }>(),
  );
  if (toolCallDisplay === "turn") {
    const now = Date.now();
    const workTimes = workTimesRef.current;
    if (isRunning) {
      const times = workTimes.get(latestTurnKey);
      if (times) times.workingSince ??= now;
      else if (renderedMessages[renderedMessages.length - 1]?.role === "user")
        workTimes.set(latestTurnKey, { elapsedMs: 0, workingSince: now });
    } else {
      for (const times of workTimes.values()) {
        if (times.workingSince === undefined) continue;
        times.elapsedMs += now - times.workingSince;
        times.workingSince = undefined;
      }
    }
  }

  // Whether each working-phase message's work shows. Text that ends the reply
  // stays out even when its message also calls a tool: it's the answer.
  const { workOpen, workTextOpen } = useMemo(() => {
    const open = new Map<string, boolean>();
    const textOpen = new Map<string, boolean>();
    for (const turn of turnWork?.values() ?? []) {
      const turnOpen =
        toggledTurns.get(turn.key) ?? (isRunning && turn.key === latestTurnKey);
      for (const id of turn.workMessageIds) {
        open.set(id, turnOpen);
        if (id !== turn.replyTextMessageId) textOpen.set(id, turnOpen);
      }
    }
    return { workOpen: open, workTextOpen: textOpen };
  }, [turnWork, toggledTurns, isRunning, latestTurnKey]);

  // Thinking is one live line while the agent works: the reply's latest
  // thought, replacing the one before it. The earlier ones aren't dropped —
  // they come back with the rest of the work when "Worked for 9s" is opened.
  const supersededReasoning = useMemo(() => {
    const ids = new Set<string>();
    if (!isRunning) return ids;
    const turn = turnWork?.get(latestTurnKey);
    for (const id of turn?.reasoningIds.slice(0, -1) ?? []) ids.add(id);
    return ids;
  }, [turnWork, latestTurnKey, isRunning]);

  const toolCallDisplayContext = useMemo<ToolCallDisplayContextValue>(
    () => ({
      display: toolCallDisplay,
      isRunning,
      layouts: toolCallLayouts,
      workOpen,
      workTextOpen,
    }),
    [toolCallDisplay, isRunning, toolCallLayouts, workOpen, workTextOpen],
  );

  const renderWorkSummary = (turnKey: string, calls: ToolCallEntry[]) => {
    const working = isWorkingOn(turnKey);
    const open = isWorkOpen(turnKey);
    const times = workTimesRef.current.get(turnKey);
    return (
      <Collapsible
        key={`work-summary-${turnKey}`}
        open={working || calls.length > 0}
      >
        <div className="cpk:pt-1 cpk:pb-2">
          {renderSlot(workSummary, CopilotChatWorkSummary, {
            isWorking: working,
            isOpen: open,
            calls,
            elapsedMs: times?.elapsedMs,
            workingSince: times?.workingSince,
            onClick: () =>
              setToggledTurns((toggled) =>
                new Map(toggled).set(turnKey, !open),
              ),
          })}
        </div>
      </Collapsible>
    );
  };

  // Row keys are looked up by message id, so two rendered messages sharing an
  // id would share a React key. Deduplication already ran on the input, so a
  // repeat here can only come from the transform.
  const transformDuplicateId = useMemo(() => {
    if (
      process.env.NODE_ENV === "production" ||
      (!transformMessages && !groupMessages)
    ) {
      return;
    }
    const seen = new Set<string>();
    for (const message of renderedMessages) {
      if (seen.has(message.id)) return message.id;
      seen.add(message.id);
    }
  }, [renderedMessages, transformMessages, groupMessages]);
  useEffect(() => {
    if (transformDuplicateId === undefined) return;
    console.warn(
      groupMessages
        ? `[CopilotKit] CopilotChatMessageView: the message with id "${transformDuplicateId}" renders more than once. ` +
            "`groupMessages` should place each message in at most one row, and `transformMessages` return each id at most once."
        : `[CopilotKit] CopilotChatMessageView: \`transformMessages\` returned more than one message with id "${transformDuplicateId}". ` +
            "Return each id at most once; a message you create needs its own id, stable across renders.",
    );
  }, [transformDuplicateId, groupMessages]);

  // Group keys are React keys and state keys, so two groups sharing one would
  // share both.
  const duplicateGroupKey = useMemo(() => {
    if (process.env.NODE_ENV === "production" || !groupMessages) return;
    const seen = new Set<string>();
    for (const row of rows) {
      if (row.type !== "group") continue;
      if (seen.has(row.key)) return row.key;
      seen.add(row.key);
    }
  }, [rows, groupMessages]);
  useEffect(() => {
    if (duplicateGroupKey === undefined) return;
    console.warn(
      `[CopilotKit] CopilotChatMessageView: \`groupMessages\` returned more than one group with key "${duplicateGroupKey}". ` +
        "Give each group its own key, stable across renders.",
    );
  }, [duplicateGroupKey]);

  // Stable per-row React keys. Backends can re-key a message mid-stream, and
  // keying rows by the canonical id remounts the row on that swap (the HITL
  // chat flash). See @copilotkit/shared row-render-keys for the mechanism.
  const rowKeyStoreRef = useRef<RowKeyStore | null>(null);
  rowKeyStoreRef.current ??= createRowKeyStore();
  const rowKeyStore = rowKeyStoreRef.current;

  const rowRenderKeys = useMemo(
    () => resolveRowRenderKeysById(rowKeyStore, renderedMessages),
    [rowKeyStore, renderedMessages],
  );

  // Record what this commit rendered, never what a render merely proposed: an
  // anchor from a render React goes on to abandon would re-key a committed row
  // and remount it. Layout phase, so the store is current before any later
  // render reads it.
  useLayoutEffect(() => {
    commitRowKeyStore(rowKeyStore, renderedMessages);
  }, [rowKeyStore, renderedMessages]);

  // A group's key, made stable the same way: a key that is a message id (the
  // documented choice is the group's first message) resolves through
  // `rowRenderKeys`, so a backend renaming that message mid-stream neither
  // remounts the group nor loses its state.
  const stableGroupKey = (key: string): string => rowRenderKeys.get(key) ?? key;

  const rowKey = (row: MessageRow): string =>
    row.type === "group"
      ? `${GROUP_ROW_KEY_PREFIX}${stableGroupKey(row.key)}`
      : `${MESSAGE_ROW_KEY_PREFIX}${rowRenderKeys.get(row.message.id) ?? row.message.id}`;

  // One stable key per row, shared by React and the virtualizer. Rows shift
  // index constantly once messages are grouped or transformed — tool calls
  // fold into one row mid-stream, a resume stand-in drops out — and a
  // virtualizer keyed by index then hands every measured height after that
  // point to the wrong row, so the total size jumps and the view moves.
  //
  // The array keeps its identity while the keys are unchanged. A new
  // `getItemKey` makes the virtualizer rebuild every row offset, re-estimating
  // the unmeasured rows above the viewport, and a parent that rebuilds its
  // `messages` array on every render would otherwise move the reader each time.
  const previousRowKeysRef = useRef<string[]>([]);
  const rowKeys = useMemo(() => {
    const next = rows.map(rowKey);
    const previous = previousRowKeysRef.current;
    return next.length === previous.length &&
      next.every((key, index) => key === previous[index])
      ? previous
      : next;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- rowKey reads rowRenderKeys
  }, [rows, rowRenderKeys]);
  previousRowKeysRef.current = rowKeys;

  // State each group's wrapper keeps here rather than in itself, so it
  // survives the row being windowed out and the wrapper remounting. Cleared
  // when the thread changes; pruned to the groups still on the list. One
  // setter per group, kept with its state, so a wrapper that depends on
  // `setState` in an effect or memo sees the same function every render.
  const groupStateRef = useRef<Map<string, unknown>>(new Map());
  const groupSettersRef = useRef<Map<string, (next: unknown) => void>>(
    new Map(),
  );
  const groupStateThreadRef = useRef(config?.threadId);
  if (groupStateThreadRef.current !== config?.threadId) {
    groupStateThreadRef.current = config?.threadId;
    groupStateRef.current = new Map();
    groupSettersRef.current = new Map();
  }
  const groupSetter = (key: string): ((next: unknown) => void) => {
    let setter = groupSettersRef.current.get(key);
    if (!setter) {
      setter = (next) => {
        groupStateRef.current.set(key, next);
        forceUpdate();
      };
      groupSettersRef.current.set(key, setter);
    }
    return setter;
  };
  useLayoutEffect(() => {
    const live = new Set<string>();
    for (const row of rows) {
      if (row.type === "group") live.add(stableGroupKey(row.key));
    }
    for (const store of [groupStateRef.current, groupSettersRef.current]) {
      for (const key of store.keys()) if (!live.has(key)) store.delete(key);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- stableGroupKey reads rowRenderKeys
  }, [rows, rowRenderKeys]);

  if (
    process.env.NODE_ENV === "development" &&
    deduplicatedMessages.length < messages.length
  ) {
    console.warn(
      `CopilotChatMessageView: Merged ${messages.length - deduplicatedMessages.length} message(s) with duplicate IDs.`,
    );
  }

  // Resolve slot values once per prop change rather than inside renderMessageBlock.
  // resolveSlotComponent returns a new object every call when the slot is a CSS
  // class string, which would defeat MemoizedAssistantMessage's slotProps
  // reference-equality check and cause all completed messages to re-render.
  const { Component: AssistantComponent, slotProps: assistantSlotProps } =
    useMemo(
      () => resolveSlotComponent(assistantMessage, CopilotChatAssistantMessage),
      [assistantMessage],
    );
  const agentId = config?.agentId;
  const threadId = config?.threadId;
  const learningFeedbackEnabled = useLearningFeedbackEnabled(copilotkit);
  const feedbackScope = useMemo<MessageFeedbackScope | null>(
    () =>
      messageFeedback &&
      learningFeedbackEnabled &&
      agentId !== undefined &&
      threadId !== undefined
        ? { copilotkit, agentId, threadId }
        : null,
    [messageFeedback, learningFeedbackEnabled, copilotkit, agentId, threadId],
  );
  const assistantSlotPropsWithFeedback = useMemo(() => {
    const onThumbsUp = assistantSlotProps?.onThumbsUp as
      | ((message: CopilotChatFeedbackMessage) => void)
      | undefined;
    const onThumbsDown = assistantSlotProps?.onThumbsDown as
      | ((message: CopilotChatFeedbackMessage) => void)
      | undefined;
    if (!onThumbsUp && !onThumbsDown) return assistantSlotProps;

    const withRawEvent = (
      message: AssistantMessage,
    ): CopilotChatFeedbackMessage => {
      const rawEvent =
        agentId === undefined || threadId === undefined
          ? undefined
          : copilotkit.getRawEventForMessage(agentId, threadId, message.id);
      return rawEvent === undefined ? message : { ...message, rawEvent };
    };

    return {
      ...assistantSlotProps,
      ...(onThumbsUp && {
        onThumbsUp: (message: AssistantMessage) =>
          onThumbsUp(withRawEvent(message)),
      }),
      ...(onThumbsDown && {
        onThumbsDown: (message: AssistantMessage) =>
          onThumbsDown(withRawEvent(message)),
      }),
    };
  }, [assistantSlotProps, agentId, threadId, copilotkit]);
  const { Component: UserComponent, slotProps: userSlotProps } = useMemo(
    () => resolveSlotComponent(userMessage, CopilotChatUserMessage),
    [userMessage],
  );
  const { Component: ReasoningComponent, slotProps: reasoningSlotProps } =
    useMemo(
      () => resolveSlotComponent(reasoningMessage, CopilotChatReasoningMessage),
      [reasoningMessage],
    );

  // ---------------------------------------------------------------------------
  // Virtualization
  // ---------------------------------------------------------------------------
  // Receive the scroll container from context. ScrollView provides the element
  // as state (not a ref) so this component re-renders reactively when the
  // container first mounts. clientHeight === 0 means no real layout (jsdom) —
  // skip virtualization so tests run the flat path.
  const scrollElementFromCtx = useContext(ScrollElementContext);
  const scrollElement =
    scrollElementFromCtx && scrollElementFromCtx.clientHeight > 0
      ? scrollElementFromCtx
      : null;

  // Warn once in dev when a scroll element is provided but has no height —
  // this silently disables virtualization (e.g. chat inside display:none tab).
  useEffect(() => {
    if (
      process.env.NODE_ENV !== "production" &&
      scrollElementFromCtx &&
      scrollElementFromCtx.clientHeight === 0
    ) {
      console.warn(
        "[CopilotKit] Chat scroll container has clientHeight=0 — virtualization disabled. " +
          "Ensure the chat is rendered in a visible container with a non-zero height.",
      );
    }
  }, [scrollElementFromCtx]);

  // Virtualize only when we have a scroll element and enough messages. The
  // `children` render prop delegates layout to the caller, so we keep
  // messageElements flat for that case.
  const shouldVirtualize =
    !!scrollElement &&
    !children &&
    renderedMessages.length > VIRTUALIZE_THRESHOLD;

  // Warn once in dev when the `children` render prop is the only thing keeping
  // a long thread off the virtual path. Nothing else signals it: the chat just
  // mounts every message and gets slower as the thread grows.
  const childrenDisabledVirtualization =
    !!children &&
    !!scrollElement &&
    renderedMessages.length > VIRTUALIZE_THRESHOLD;
  const warnedChildrenRef = useRef(false);
  useEffect(() => {
    if (
      process.env.NODE_ENV === "production" ||
      !childrenDisabledVirtualization ||
      warnedChildrenRef.current
    ) {
      return;
    }
    warnedChildrenRef.current = true;
    console.warn(
      `[CopilotKit] CopilotChatMessageView: the \`children\` render prop disables virtualization, ` +
        `so all ${renderedMessages.length} messages are mounted. ` +
        (transformMessages || groupMessages
          ? "`transformMessages` and `groupMessages` keep virtualization on by themselves; drop `children` to use them."
          : "To reshape the list and keep virtualization, use `transformMessages` instead, or `groupMessages` to render several messages as one row."),
    );
  }, [
    childrenDisabledVirtualization,
    renderedMessages.length,
    transformMessages,
  ]);

  // Mean of the rows measured so far in this thread, used as the estimate for
  // rows that have not been measured yet. A flat 100 px estimate is off by
  // roughly an order of magnitude for a message carrying a code block, so the
  // total size lurches every time such a row is measured; an estimate drawn
  // from this thread's own rows keeps those corrections small.
  //
  // Sizes are kept per row rather than as a running sum because a row is
  // re-measured every time its ResizeObserver fires — a streaming message
  // reports a new height on every chunk — and treating each of those as a
  // fresh sample would drag the mean toward whatever that one row happened to
  // be mid-stream. Held in a ref because feeding it back through state would
  // re-render on every measure.
  //
  // A row keeps the estimate it was first laid out with until it is measured.
  // Each measurement rebuilds the offsets of every later row, and an
  // unmeasured row takes whatever the estimate is then; but when a row above
  // the viewport is measured, the virtualizer corrects the scroll position
  // only by that row's measured size minus its current estimate. A changed
  // estimate for rows already on the page would move everything below them,
  // the rows on screen included, by an amount nothing corrects. While the
  // reader scrolls up, the rows overscanned above the viewport are exactly
  // such rows: each one measured re-estimated the rest, and the content
  // jumped.
  const measuredRef = React.useRef({
    total: 0,
    sizes: new Map<string, number>(),
    estimates: new Map<string, number>(),
  });
  const rowKeysRef = React.useRef(rowKeys);
  rowKeysRef.current = rowKeys;

  const resizeAnchorRef = React.useRef<ScrollAnchor | null>(null);
  const restoringVisibilityRef = React.useRef(false);

  // A correction is not written to `scrollTop` while the reader is scrolling:
  // the browser owns the scroll position then. Safari, on a trackpad, drops a
  // write made during the gesture or applies it a frame after the rows have
  // moved, and either way what the reader is looking at jumps. Instead the
  // correction is held here and the rows are drawn shifted by it, so nothing
  // on screen moves. Once scrolling has stopped, the shift is undone a few
  // pixels per frame, with `scrollTop` moving by the same amount each frame.
  //
  // The virtualizer works in list coordinates: list offset = `scrollTop` +
  // held offset. The rows are drawn in a wrapper shifted up by the held
  // offset, inside a spacer that is that much shorter.
  const heldOffsetRef = React.useRef(0);

  // A mouse or pen holds the view's scrollbar: the reader seeks through the
  // history rather than reads it, so rows mounting now show a placeholder
  // until the view rests (see ListRow). Each step of a fast thumb
  // drag otherwise rendered a dozen messages in full, the drag stuttered, and
  // the browser dropped pointer moves.
  const seekingRef = React.useRef(false);
  // False from a seek until the view has not scrolled for `SCROLL_SETTLE_MS`.
  const [viewResting, setViewResting] = React.useState(true);
  const restTimerRef = React.useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const awaitRest = React.useCallback(() => {
    if (restTimerRef.current !== undefined) clearTimeout(restTimerRef.current);
    restTimerRef.current = setTimeout(() => {
      restTimerRef.current = undefined;
      setViewResting(true);
    }, SCROLL_SETTLE_MS);
  }, []);
  useEffect(() => () => clearTimeout(restTimerRef.current), []);

  // Every message id this list has shown, and the thread they belong to. A
  // row none of whose messages is known yet is a new message's, and fades in
  // once. Any other mount (scrolled to, a thread opened, a group taking in
  // one more message) does not.
  const knownMessageIdsRef = React.useRef<Set<string> | null>(null);
  const knownMessagesThreadRef = React.useRef<string | undefined>(undefined);

  const spacerRef = React.useRef<HTMLDivElement | null>(null);
  const shiftedRowsRef = React.useRef<HTMLDivElement | null>(null);
  // The rows' wrapper is also the virtualizer's container: with
  // `directDomUpdates` it places the rows itself, in the same callback that
  // measured them.
  const attachShiftedRows = React.useCallback((node: HTMLDivElement | null) => {
    shiftedRowsRef.current = node;
    virtualizerRef.current?.containerRef(node);
  }, []);
  // Whether the row measured last started above the viewport as drawn, and
  // whether it lay entirely above it.
  const lastMeasuredRef = React.useRef<{
    index: number;
    above: boolean;
    entirelyAbove: boolean;
  } | null>(null);
  const userScrollingRef = React.useRef(false);
  // The element offset the virtualizer last wrote, so its read-back is not
  // taken for the reader scrolling.
  const ownScrollWriteRef = React.useRef<number | null>(null);
  // The total size the rows are placed with. The virtualizer moves the rows
  // as soon as a size changes (`directDomUpdates`), and the spacer follows in
  // the same callback (`onChange` below), so neither waits for a render.
  const renderedTotalRef = useRef(0);

  // Draw the rows shifted by the held offset. Applied after every render as
  // well as by the settling below, which changes it without rendering.
  const applyHeldOffset = React.useCallback(() => {
    // The plain rows share these wrappers and keep their natural size.
    if (!virtualModeRef.current) return;
    const held = heldOffsetRef.current;
    if (spacerRef.current)
      spacerRef.current.style.height = `${renderedTotalRef.current - held}px`;
    if (shiftedRowsRef.current)
      shiftedRowsRef.current.style.transform = held
        ? `translateY(${-held}px)`
        : "";
  }, []);

  // Rows that turn out shorter than estimated are held as a negative offset:
  // the rows are drawn that much lower. Near the top there may be less than
  // that above the viewport, and the first row would be drawn below a blank
  // band. Hold only what fits, so the first row stops at the top of the
  // viewport as it would at a scroll boundary. Returns whether it changed.
  const keepListTopInView = React.useCallback((scrollTop: number) => {
    if (heldOffsetRef.current >= 0 || scrollTop + heldOffsetRef.current >= 0)
      return false;
    heldOffsetRef.current = scrollTop > 0 ? -scrollTop : 0;
    return true;
  }, []);

  // A scroll position the list wrote itself, told to use-stick-to-bottom so
  // it is not taken for the user scrolling away from the bottom.
  const markOwnScroll = React.useCallback((element: HTMLElement | null) => {
    if (element) scrollReaderRef.current?.markOwnScroll(element.scrollTop);
  }, []);

  // Move `amount` of the held correction into `scrollTop`: the rows are drawn
  // that much less shifted and the scroll position moves with them, so
  // nothing on screen moves.
  const releaseHeldOffset = React.useCallback(
    (element: HTMLElement, amount: number) => {
      if (amount === 0) return;
      // Read before resizing the spacer, which can clamp it when shrinking.
      const scrollTop = element.scrollTop;
      heldOffsetRef.current -= amount;
      // Resize the spacer first: the new scroll position may not fit before.
      applyHeldOffset();
      const target = Math.max(0, scrollTop + amount);
      ownScrollWriteRef.current = target;
      element.scrollTop = target;
      markOwnScroll(element);
      // The browser keeps the position within the scroll range, so the write
      // can move less than asked (near either end). Keep holding what it did
      // not move, or the rows jump by the difference.
      const moved = element.scrollTop - scrollTop;
      if (moved !== amount) {
        heldOffsetRef.current += amount - moved;
        applyHeldOffset();
      }
    },
    [applyHeldOffset, markOwnScroll],
  );

  // The measurements describe one thread, so drop them when the thread
  // changes (detected by the first message ID changing, same as the
  // scroll-to-bottom effect below). Done during render rather than in that
  // effect because rows are measured from ref callbacks, which run before
  // layout effects — resetting there would discard the new thread's first
  // measurements instead of the old thread's. Read from the untransformed
  // list: a transform that hides or reorders the head is not a thread change.
  const firstMessageId = deduplicatedMessages[0]?.id;
  const measuredThreadRef = React.useRef(firstMessageId);
  if (measuredThreadRef.current !== firstMessageId) {
    measuredThreadRef.current = firstMessageId;
    resizeAnchorRef.current = null;
    heldOffsetRef.current = 0;
    measuredRef.current = { total: 0, sizes: new Map(), estimates: new Map() };
  }

  // A row that left the list (messages folded into a group, a stand-in
  // replaced) no longer says anything about this thread's row heights.
  const measuredKeysRef = React.useRef(rowKeys);
  if (measuredKeysRef.current !== rowKeys) {
    measuredKeysRef.current = rowKeys;
    const live = new Set(rowKeys);
    const measured = measuredRef.current;
    for (const [key, height] of measured.sizes) {
      if (!live.has(key)) {
        measured.sizes.delete(key);
        measured.total -= height;
      }
    }
    for (const key of measured.estimates.keys()) {
      if (!live.has(key)) measured.estimates.delete(key);
    }
  }

  // Kept per row key, like the sizes: a regroup moves rows to other indexes.
  const estimateRowSize = React.useCallback((index: number) => {
    const { total, sizes, estimates } = measuredRef.current;
    const mean =
      sizes.size > 0 ? Math.max(1, Math.round(total / sizes.size)) : 100;
    const key = rowKeysRef.current[index];
    if (key === undefined) return mean;
    let estimate = estimates.get(key);
    if (estimate === undefined) {
      estimate = mean;
      estimates.set(key, estimate);
    }
    return estimate;
  }, []);

  // A new function whenever the keys change: the virtualizer only rebuilds
  // its row layout when an option it depends on changes, and a regroup can
  // keep the row count the same.
  const getRowKey = React.useCallback(
    (index: number) => rowKeys[index] ?? index,
    [rowKeys],
  );

  const isPinnedToBottomRef = React.useRef(isPinnedToBottom);
  // The pin as it is now (see ScrollPinnedReaderContext), falling back to the
  // value of the last render where no pin-to-bottom view provides it.
  const scrollReader = useContext(ScrollPinnedReaderContext);
  const scrollReaderRef = React.useRef(scrollReader);
  scrollReaderRef.current = scrollReader;
  const isPinnedNow = React.useCallback(
    () =>
      scrollReaderRef.current
        ? scrollReaderRef.current.isPinned()
        : isPinnedToBottomRef.current,
    [],
  );
  const measuredWidthRef = React.useRef<number | null>(null);

  // The row the reader is on, as CSS scroll anchoring picks its anchor node:
  // chosen from the painted rows and kept, by row key, across layout changes
  // for as long as the view does not scroll (`at`: the list offset it was
  // taken at). Chosen again at every change, it moved to a shorter row above
  // as soon as that row came fully into view, and the row being read then
  // moved by that row's change in height.
  const readingAnchorRef = React.useRef<{
    key: string;
    offset: number;
    at: number;
  } | null>(null);

  // The first row fully in view, as painted: the one a reader is on, and the
  // one the virtualizer's own compensation keeps still. Read from the
  // virtualizer's positions when no row is painted in view.
  const paintedAnchor = React.useCallback(
    (
      instance: Virtualizer<HTMLElement, Element>,
    ): { index: number; offset: number } | null => {
      const element = instance.scrollElement;
      if (!element) return null;
      const listOffset = element.scrollTop + heldOffsetRef.current;
      const kept = readingAnchorRef.current;
      if (kept && Math.abs(kept.at - listOffset) < 0.5) {
        const index = rowKeysRef.current.indexOf(kept.key);
        if (index !== -1 && instance.elementsCache.get(kept.key)?.isConnected)
          return { index, offset: kept.offset };
      }
      const viewTop = element.getBoundingClientRect().top;
      let painted: { top: number; index: number } | undefined;
      for (const row of instance.elementsCache.values()) {
        if (!row.isConnected) continue;
        const box = row.getBoundingClientRect();
        const index = Number((row as HTMLElement).dataset.index);
        if (
          box.height === 0 ||
          box.top < viewTop - 0.5 ||
          !Number.isInteger(index)
        )
          continue;
        if (!painted || box.top < painted.top)
          painted = { top: box.top, index };
      }
      if (painted) {
        const key = rowKeysRef.current[painted.index];
        if (key !== undefined)
          readingAnchorRef.current = {
            key,
            offset: viewTop - painted.top,
            at: listOffset,
          };
        return { index: painted.index, offset: viewTop - painted.top };
      }
      const crossing = instance.getVirtualItemForOffset(listOffset);
      const anchor =
        crossing && crossing.start < listOffset
          ? (measurementsOf(instance)[crossing.index + 1] ?? crossing)
          : crossing;
      return anchor
        ? { index: anchor.index, offset: listOffset - anchor.start }
        : null;
    },
    [],
  );

  // The view's width is about to change: keep what the reader sees in view.
  // The bottom while the view follows it, else the reading row.
  const captureResizeAnchor = React.useCallback(
    (instance: Virtualizer<HTMLElement, Element>) => {
      const width = instance.scrollElement?.clientWidth;
      if (
        !width ||
        instance.scrollElement?.clientHeight === 0 ||
        restoringVisibilityRef.current ||
        instance.options.count === 0 ||
        measuredWidthRef.current === null ||
        width === measuredWidthRef.current
      )
        return;
      if (resizeAnchorRef.current?.width) {
        // A second resize can arrive before the previous anchor is released.
        // Keep its reading position, but let the old release callback expire.
        if (resizeAnchorRef.current.ready) {
          resizeAnchorRef.current = {
            ...resizeAnchorRef.current,
            ready: false,
          };
        }
        return;
      }
      if (isPinnedNow()) {
        resizeAnchorRef.current = { bottom: true, width: true, ready: false };
        return;
      }
      const anchor = paintedAnchor(instance);
      if (anchor) {
        resizeAnchorRef.current = { ...anchor, width: true, ready: false };
      }
    },
    [isPinnedNow, paintedAnchor],
  );

  // A row is about to take a height other than the one it is placed with:
  // keep what is in view still, as CSS scroll anchoring does. Not while the
  // reader scrolls (the held offset covers that), while a width anchor is in
  // place, or while the view follows the bottom (the bottom is the anchor
  // there, kept by use-stick-to-bottom).
  const captureContentAnchor = React.useCallback(
    (
      instance: Virtualizer<HTMLElement, Element>,
      index: number,
      height: number,
    ) => {
      if (
        resizeAnchorRef.current ||
        userScrollingRef.current ||
        restoringVisibilityRef.current ||
        isPinnedNow() ||
        !instance.scrollElement?.clientHeight
      )
        return;
      const placedSize = instance.measurementsCache[index]?.size;
      if (placedSize === undefined || Math.abs(placedSize - height) < 0.5)
        return;
      const anchor = paintedAnchor(instance);
      if (anchor) {
        resizeAnchorRef.current = {
          ...anchor,
          ready: true,
          scrollTop: instance.scrollElement.scrollTop,
        };
      }
    },
    [isPinnedNow, paintedAnchor],
  );
  const measureRowElement = React.useCallback(
    (
      el: Element,
      _entry: ResizeObserverEntry | undefined,
      instance: Virtualizer<HTMLElement, Element>,
    ) => {
      // A placeholder stands at the size the row is placed with; its own
      // height says nothing about the row's content.
      if (
        (el as HTMLElement | null)?.hasAttribute?.(
          "data-copilotkit-placeholder",
        )
      ) {
        lastMeasuredRef.current = null;
        return (
          instance.measurementsCache[Number((el as HTMLElement).dataset.index)]
            ?.size ?? el.getBoundingClientRect().height
        );
      }
      // Row refs and observers can run before the container observer. Capture
      // the old reading position before any row reports its resized height.
      captureResizeAnchor(instance);
      const rect = el?.getBoundingClientRect();
      const height = rect?.height ?? 0;
      // `data-index` is set on every virtual row below, and is what the
      // virtualizer itself uses to identify a measured element.
      const index = Number((el as HTMLElement | null)?.dataset?.index);
      if (Number.isInteger(index) && el?.isConnected && height > 0)
        captureContentAnchor(instance, index, height);
      const key = Number.isInteger(index)
        ? rowKeysRef.current[index]
        : undefined;
      // Whether the row starts above the viewport as it is drawn now. The
      // virtualizer's own offsets for later rows lag behind within a batch of
      // measurements, while the list offset already moved with each correction
      // held before: a row well above the viewport could look inside it.
      const viewportTop =
        typeof rect?.top === "number"
          ? instance.scrollElement?.getBoundingClientRect().top
          : undefined;
      // Only once the virtualizer has placed the row (its transform). A row
      // measured as it mounts is not placed yet: it sits at the top of the
      // list, and would read as above the viewport whatever its position.
      const placed = !!(el as HTMLElement | null)?.style?.transform;
      lastMeasuredRef.current =
        placed &&
        Number.isInteger(index) &&
        typeof rect?.top === "number" &&
        typeof viewportTop === "number"
          ? {
              index,
              above: rect.top < viewportTop,
              entirelyAbove: rect.bottom <= viewportTop,
            }
          : null;
      // Every row measures 0 while the chat is hidden (a display:none tab) or
      // the row is detached; those keep their last visible measurement. In a
      // visible list, 0 is a real size: a message that renders nothing, such
      // as an assistant turn holding only tool calls without a renderer, or
      // its tool results. Treating those as hidden gave each one the 100 px
      // estimate, which left long blank stretches in tool-heavy threads.
      const hidden = !el?.isConnected || !instance.scrollElement?.clientHeight;
      if ((height > 0 || !hidden) && key !== undefined) {
        const { total, sizes } = measuredRef.current;
        measuredRef.current.total = total - (sizes.get(key) ?? 0) + height;
        sizes.set(key, height);
      }
      return height > 0 || !hidden
        ? height
        : ((key === undefined
            ? undefined
            : measuredRef.current.sizes.get(key)) ?? 100);
    },
    [captureResizeAnchor, captureContentAnchor],
  );

  const shouldAdjustScrollOnResize = React.useCallback(
    (
      item: VirtualItem,
      delta: number,
      instance: Virtualizer<HTMLElement, Element>,
    ) => {
      const measured = lastMeasuredRef.current;
      lastMeasuredRef.current = null;
      if (resizeAnchorRef.current || restoringVisibilityRef.current)
        return false;
      // While the pin is following the bottom it owns the scroll position;
      // compensating as well is what makes the two fight (see below). A row
      // outside the turn being written (any row when no run is going) is not
      // new content, though: its change is a measurement, and leaving it to
      // the pin's animation scrolled visibly to an end the list already knew.
      // Then the bottom is kept in this same callback (see keepBottom). Only
      // when the view is at the end as the size changes: the pin learns of a
      // user scrolling away a frame late, and the rows mounting where they
      // scrolled to would pull them back.
      if (isPinnedNow()) {
        const element = instance.scrollElement;
        if (
          item.index < liveFromRef.current &&
          element &&
          element.scrollHeight - element.clientHeight - element.scrollTop <= 2
        )
          keepBottomRef.current = true;
        return false;
      }
      // Otherwise keep the rule this property replaces rather than
      // compensating for every resize: only a row above the current scroll
      // offset can shift what the reader is looking at when it changes size.
      // Moving the scroll position for a row *below* the viewport — an
      // overscanned row settling, say — is the same unwanted motion, just in
      // the other direction. As the virtualizer decides it: a row measured for
      // the first time counts when it starts above the viewport, a row
      // measured again only when it lies entirely above it. A row crossing the
      // top of the viewport that grows at its bottom (tool calls arriving in
      // an open group) moves nothing in view, and compensating for it shifted
      // everything. `scrollAdjustments` is not on the public type but is part
      // of that rule; leaving it out would drop the corrections already
      // applied.
      const scrollAdjustments =
        (instance as unknown as { scrollAdjustments?: number })
          .scrollAdjustments ?? 0;
      const listTop = (instance.scrollOffset ?? 0) + scrollAdjustments;
      const firstMeasure = !instance.itemSizeCache.has(item.key);
      const drawn = measured?.index === item.index ? measured : null;
      const compensate = firstMeasure
        ? drawn
          ? drawn.above
          : item.start < listTop
        : drawn
          ? drawn.entirelyAbove
          : item.end <= listTop;
      if (!compensate) return false;
      // Also hold while an earlier correction is still settling: a write then
      // goes to list offset minus the held offset, which can lie past the
      // element's scroll range until the rows render, and is cut short.
      if (userScrollingRef.current || heldOffsetRef.current !== 0) {
        // Hold the correction instead of writing it (see heldOffsetRef). The
        // list offset moves with it, as it would after a write.
        const held = heldOffsetRef.current;
        heldOffsetRef.current += delta;
        keepListTopInView(instance.scrollElement?.scrollTop ?? 0);
        instance.scrollOffset =
          (instance.scrollOffset ?? 0) + heldOffsetRef.current - held;
        return false;
      }
      return true;
    },
    [keepListTopInView, isPinnedNow],
  );

  const observeListOffset = React.useCallback(
    (
      instance: Virtualizer<HTMLElement, Element>,
      notify: (offset: number, isScrolling: boolean) => void,
    ) =>
      observeElementOffset(instance, (offset, isScrolling) => {
        // Scrolling up toward the top uses up the room a negative held offset
        // has above the viewport; give up the rest of it as it does.
        if (keepListTopInView(offset)) applyHeldOffset();
        notify(offset + heldOffsetRef.current, isScrolling);
      }),
    [keepListTopInView, applyHeldOffset],
  );

  const scrollToListOffset = React.useCallback(
    (
      offset: number,
      options: { adjustments?: number; behavior?: ScrollBehavior },
      instance: Virtualizer<HTMLElement, Element>,
    ) => {
      const elementOffset = offset - heldOffsetRef.current;
      ownScrollWriteRef.current = elementOffset + (options.adjustments ?? 0);
      elementScroll(elementOffset, options, instance);
      // A smooth scroll lands over several frames; only a write that lands
      // now has a position to mark.
      if (options.behavior !== "smooth") markOwnScroll(instance.scrollElement);
    },
    [markOwnScroll],
  );

  const observeScrollRect = React.useCallback(
    (
      instance: Virtualizer<HTMLElement, Element>,
      notify: (rect: { width: number; height: number }) => void,
    ) => {
      // Every mounted row, measured now. Not `instance.measureElement`: it
      // skips while the list scrolls, and a resize scrolls (anchor writes,
      // clamping). Reading a row's box forces its re-wrapped layout, so the
      // anchor is restored against final heights in the frame of the change;
      // the rows' own observers can report a frame later.
      const remeasureMounted = () =>
        instance.elementsCache.forEach((element) => {
          if (!element.isConnected) return;
          const index = instance.indexFromElement(element);
          if (index >= 0 && index < instance.options.count)
            instance.resizeItem(
              index,
              measureRowElement(element, undefined, instance),
            );
        });
      // The view was hidden (0 px high). Rows measured meanwhile kept their
      // stored size, and an observer reports a row only when its size changes,
      // so nothing would measure them again once the view shows.
      let wasHidden = false;
      const disconnect = observeElementRect(instance, (rect) => {
        if (instance.scrollElement?.clientHeight === 0) {
          wasHidden = true;
          restoringVisibilityRef.current = true;
          resizeAnchorRef.current = null;
          notify(rect);
          return;
        }
        if (wasHidden) {
          wasHidden = false;
          remeasureMounted();
        }
        const width = instance.scrollElement?.clientWidth ?? rect.width;
        const previousWidth = measuredWidthRef.current;
        if (width > 0 && width !== previousWidth) {
          captureResizeAnchor(instance);
          measuredWidthRef.current = width;
          // Applied in this callback, before the frame is painted: the rows in
          // view at the new width with their new positions, and the reading
          // position (or the bottom) restored from `onChange`. Rows that are
          // not mounted keep the size they were measured at, as the
          // virtualizer keeps any measurement, and are measured again when
          // they mount (with the usual compensation above the view).
          if (previousWidth !== null) {
            if (resizeAnchorRef.current) resizeAnchorRef.current.ready = true;
            remeasureMounted();
          }
        }
        notify(rect);
      });
      return () => {
        disconnect?.();
        resizeAnchorRef.current = null;
      };
    },
    [captureResizeAnchor, measureRowElement],
  );

  const virtualizerRef = useRef<ReactVirtualizer<HTMLElement, Element> | null>(
    null,
  );

  // Keep the anchor (see resizeAnchorRef) in view, every time the virtualizer
  // changes until the layout settles. Rows are placed without a render
  // (`directDomUpdates`), so this runs from `onChange` as well as after each
  // render. It writes the scroll position itself and keeps the virtualizer's
  // offset in step, so a row adjusted in the same frame starts from where the
  // view really is. The target is exact, so a change the browser has already
  // absorbed (clamping at the end) is not corrected twice.
  const anchorReleaseFrameRef = useRef<number | undefined>(undefined);
  const restoreResizeAnchor = React.useCallback(() => {
    const anchor = resizeAnchorRef.current;
    const instance = virtualizerRef.current;
    if (!anchor || !instance || restoringVisibilityRef.current) return;
    const element = instance.scrollElement;
    // A content anchor's view moved, and not by the list's own write: the
    // reader scrolled (a trackpad's momentum sends no input events of its
    // own), and where they scrolled to wins.
    if (
      element &&
      !anchor.bottom &&
      anchor.scrollTop !== undefined &&
      Math.abs(element.scrollTop - anchor.scrollTop) > 0.5 &&
      Math.abs(element.scrollTop - (ownScrollWriteRef.current ?? NaN)) > 0.5
    ) {
      resizeAnchorRef.current = null;
      return;
    }
    // The virtualizer keeps targets within the element's scroll range, which
    // a held correction makes differ from the list's: release it first.
    if (element) releaseHeldOffset(element, heldOffsetRef.current);
    if (element && anchor.bottom) {
      // Where use-stick-to-bottom pins. One pixel further, its overscroll
      // guard pulls the view back.
      const bottom = element.scrollHeight - 1 - element.clientHeight;
      if (isPinnedNow() && element.scrollTop < bottom - 0.5) {
        ownScrollWriteRef.current = bottom;
        element.scrollTop = bottom;
        markOwnScroll(element);
        instance.scrollOffset = element.scrollTop + heldOffsetRef.current;
      }
    } else if (element && !anchor.bottom) {
      // From the measurements: `getOffsetForIndex` clamps to the scroll
      // range, which is not yet the new one near the end.
      const start = measurementsOf(instance)[anchor.index]?.start;
      const target = start === undefined ? undefined : start + anchor.offset;
      if (
        target !== undefined &&
        Math.abs(element.scrollTop + heldOffsetRef.current - target) > 0.5
      ) {
        const elementOffset = Math.max(0, target - heldOffsetRef.current);
        ownScrollWriteRef.current = elementOffset;
        element.scrollTop = elementOffset;
        markOwnScroll(element);
        instance.scrollOffset = element.scrollTop + heldOffsetRef.current;
        // The restore is the anchoring itself: the kept reading row stays.
        if (readingAnchorRef.current)
          readingAnchorRef.current.at = instance.scrollOffset;
      }
      if (anchor.scrollTop !== undefined) anchor.scrollTop = element.scrollTop;
    }
    if (!anchor.ready) return;
    // Keep the anchor through the row measurements this change causes. Each
    // one cancels and reschedules the release until the layout settles.
    if (anchorReleaseFrameRef.current !== undefined)
      cancelAnimationFrame(anchorReleaseFrameRef.current);
    anchorReleaseFrameRef.current = requestAnimationFrame(() => {
      anchorReleaseFrameRef.current = undefined;
      if (resizeAnchorRef.current === anchor) resizeAnchorRef.current = null;
    });
  }, [releaseHeldOffset, isPinnedNow, markOwnScroll]);

  // After a row outside the live turn changed the list's height at the
  // bottom (see shouldAdjustScrollOnResize): the bottom, in this frame.
  const keepBottom = React.useCallback(() => {
    if (!keepBottomRef.current) return;
    keepBottomRef.current = false;
    const instance = virtualizerRef.current;
    const element = instance?.scrollElement;
    if (!instance || !element || !isPinnedNow() || resizeAnchorRef.current)
      return;
    // Where use-stick-to-bottom pins (see restoreResizeAnchor).
    const bottom = element.scrollHeight - 1 - element.clientHeight;
    if (element.scrollTop >= bottom - 0.5) return;
    ownScrollWriteRef.current = bottom;
    element.scrollTop = bottom;
    markOwnScroll(element);
    instance.scrollOffset = element.scrollTop + heldOffsetRef.current;
  }, [isPinnedNow, markOwnScroll]);

  // Rows beyond the viewport are rendered by height, not only by count. A row
  // is measured when it mounts, and the virtualizer corrects the scroll
  // position for a size change only while the row is above the viewport. Rows
  // that render nothing measure 0, and a tool-heavy turn holds dozens of them
  // in a row, so five rows of overscan could reach no further than the
  // viewport's edge: the next row with content was first measured in view, and
  // its height change moved what the reader was looking at while scrolling.
  // Overscan therefore reaches at least a viewport's height in each direction.
  const rangeExtractor = React.useCallback(
    (range: Range) => {
      const instance = virtualizerRef.current;
      const items = instance?.measurementsCache;
      const reach = instance?.scrollRect?.height ?? 0;
      if (!items || items.length !== range.count || reach <= 0)
        return defaultRangeExtractor(range);
      let start = range.startIndex;
      for (
        let above = 0;
        start > 0 &&
        range.startIndex - start < MAX_OVERSCAN_ROWS &&
        (range.startIndex - start < range.overscan || above < reach);
      ) {
        start -= 1;
        above += items[start]!.size;
      }
      let end = range.endIndex;
      for (
        let below = 0;
        end < range.count - 1 &&
        end - range.endIndex < MAX_OVERSCAN_ROWS &&
        (end - range.endIndex < range.overscan || below < reach);
      ) {
        end += 1;
        below += items[end]!.size;
      }
      const indexes: number[] = [];
      for (let index = start; index <= end; index++) indexes.push(index);
      // While the view follows the bottom, the rows of the last screen (where
      // it is heading) stay mounted too: rows a run appends there are measured
      // as they arrive, never counted at an estimate the pin would follow.
      if (isPinnedNow()) {
        let tail = range.count;
        for (let height = 0; tail > end + 1 && height < reach; ) {
          tail -= 1;
          height += items[tail]!.size;
        }
        for (let index = tail; index < range.count; index++)
          indexes.push(index);
      }
      return indexes;
    },
    [isPinnedNow],
  );

  const virtualizer = useVirtualizer({
    // count=0 disables the virtualizer without changing hook call order.
    count: shouldVirtualize ? rows.length : 0,
    // A disabled virtualizer must not reconnect and reset a flat list's
    // scroll offset when a hidden host becomes visible again.
    getScrollElement: () => (shouldVirtualize ? scrollElement : null),
    observeElementRect: observeScrollRect,
    observeElementOffset: observeListOffset,
    scrollToFn: scrollToListOffset,
    estimateSize: estimateRowSize,
    getItemKey: getRowKey,
    overscan: 5,
    rangeExtractor,
    measureElement: measureRowElement,
    // The virtualizer writes the rows' positions and its container's size
    // itself, in the callback that measured a row, so a size change re-places
    // the rows after it in the same frame instead of at the next render. The
    // list applies its own layout in that same callback below.
    directDomUpdates: shouldVirtualize,
    // Where the view already is. A conversation that passes the threshold
    // while shown hands the virtualizer its scroll element for the first
    // time, and it scrolls the element to this offset (0 by default: the top).
    initialOffset: () =>
      (scrollElement?.scrollTop ?? 0) + heldOffsetRef.current,
    onChange: (instance) => {
      renderedTotalRef.current = instance.getTotalSize();
      applyHeldOffset();
      restoreResizeAnchor();
      keepBottom();
    },
    // Assume a 600 px viewport before the real element is measured so that
    // the first virtual render shows ~6 items rather than 0.
    initialRect: { width: 0, height: 600 },
  });
  virtualizerRef.current = virtualizer;

  // The rows' ref: the virtualizer observes the row, and its size is taken
  // now, as it mounts. The virtualizer only measures a newly mounted row while
  // the list is not scrolling, and following a stream keeps it scrolling: the
  // row's estimate would stay in the total until its observer reported, a
  // frame or more later. `resizeItem` ignores a size that did not change.
  const measureMountedRow = React.useCallback(
    (element: HTMLDivElement | null) => {
      const instance = virtualizerRef.current;
      instance?.measureElement(element);
      if (!instance || !element?.isConnected) return;
      const index = Number(element.dataset.index);
      if (
        !Number.isInteger(index) ||
        index < 0 ||
        index >= instance.options.count
      )
        return;
      instance.resizeItem(
        index,
        measureRowElement(element, undefined, instance),
      );
    },
    [measureRowElement],
  );

  renderedTotalRef.current = virtualizer.getTotalSize();
  useLayoutEffect(applyHeldOffset);

  // Track whether the reader is scrolling (wheel, trackpad, touch, keyboard
  // or scrollbar: anything that moves the list other than our own writes) and,
  // once it has stopped, write the held correction (see heldOffsetRef).
  useEffect(() => {
    const element = shouldVirtualize ? scrollElement : null;
    if (!element) return;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    let settleFrame: number | undefined;
    let touching = false;
    // One step per frame, after the frame's input has been handled: a gesture
    // that starts now has already marked the reader as scrolling.
    const settleStep = () => {
      settleFrame = undefined;
      const held = heldOffsetRef.current;
      if (userScrollingRef.current || touching || held === 0) return;
      releaseHeldOffset(
        element,
        Math.sign(held) * Math.min(Math.abs(held), SETTLE_STEP_PX),
      );
      if (heldOffsetRef.current !== 0)
        settleFrame = requestAnimationFrame(settleStep);
    };
    const settle = () => {
      settleTimer = undefined;
      if (touching) return;
      userScrollingRef.current = false;
      if (heldOffsetRef.current !== 0 && settleFrame === undefined)
        settleFrame = requestAnimationFrame(settleStep);
    };
    const scrolling = () => {
      userScrollingRef.current = true;
      // A seek is waiting for the view to rest: it has not yet.
      if (restTimerRef.current !== undefined) awaitRest();
      if (settleFrame !== undefined) {
        cancelAnimationFrame(settleFrame);
        settleFrame = undefined;
      }
      if (settleTimer !== undefined) clearTimeout(settleTimer);
      settleTimer = setTimeout(settle, SCROLL_SETTLE_MS);
    };
    const onScroll = () => {
      const own = ownScrollWriteRef.current;
      if (own !== null && Math.abs(element.scrollTop - own) < 1) {
        ownScrollWriteRef.current = null;
        return;
      }
      scrolling();
    };
    const onTouchStart = () => {
      touching = true;
      scrolling();
    };
    const onTouchEnd = () => {
      touching = false;
      scrolling();
    };
    // A mouse or pen held down on the view (its scrollbar's thumb, mostly)
    // holds the view as a finger does: nothing is settled under the reader's
    // hand. A press on the scrollbar itself, outside the content box, is a
    // seek. The press is heard on the view; the release on the window, as it
    // often lands outside the view. Touch keeps its own events: the browser
    // cancels the pointer once it takes over panning, finger still down.
    const onPointerUp = () => {
      window.removeEventListener("pointerup", onPointerUp, true);
      window.removeEventListener("pointercancel", onPointerUp, true);
      touching = false;
      seekingRef.current = false;
      if (userScrollingRef.current || heldOffsetRef.current !== 0) scrolling();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType === "touch" || event.button !== 0) return;
      touching = true;
      const x = event.clientX - element.getBoundingClientRect().left;
      seekingRef.current =
        x < element.clientLeft || x >= element.clientLeft + element.clientWidth;
      window.addEventListener("pointerup", onPointerUp, true);
      window.addEventListener("pointercancel", onPointerUp, true);
    };
    element.addEventListener("scroll", onScroll, { passive: true });
    element.addEventListener("pointerdown", onPointerDown, { passive: true });
    element.addEventListener("wheel", scrolling, { passive: true });
    element.addEventListener("touchstart", onTouchStart, { passive: true });
    element.addEventListener("touchend", onTouchEnd, { passive: true });
    element.addEventListener("touchcancel", onTouchEnd, { passive: true });
    return () => {
      if (settleTimer !== undefined) clearTimeout(settleTimer);
      if (settleFrame !== undefined) cancelAnimationFrame(settleFrame);
      userScrollingRef.current = false;
      element.removeEventListener("scroll", onScroll);
      element.removeEventListener("wheel", scrolling);
      element.removeEventListener("touchstart", onTouchStart);
      element.removeEventListener("touchend", onTouchEnd);
      element.removeEventListener("touchcancel", onTouchEnd);
      element.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointerup", onPointerUp, true);
      window.removeEventListener("pointercancel", onPointerUp, true);
    };
  }, [shouldVirtualize, scrollElement, releaseHeldOffset, awaitRest]);

  // While the pin-to-bottom behaviour is following the bottom it is already
  // going to move the scroll position, and its ResizeObserver reads our
  // total-size changes as content growth. Compensating here as well makes the
  // two fight: each correction triggers an animation, the animation pulls
  // unmeasured rows into view, measuring them moves the total again. Stand
  // down while it is pinned; keep compensating when the reader has scrolled
  // up, which is the case the compensation is actually for.
  //
  // This is an instance property on the virtualizer rather than one of its
  // options, so it has to be assigned. Assigned during render (not in an
  // effect) because a row can be measured before effects run. The read goes
  // through a ref so the assigned function stays referentially stable.
  isPinnedToBottomRef.current = isPinnedToBottom;
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange =
    shouldAdjustScrollOnResize;

  // Also after each render: a render can resize the spacer the anchor's
  // target needs, and a write before it would be clamped to the old height.
  useLayoutEffect(() => restoreResizeAnchor());
  useEffect(
    () => () => {
      if (anchorReleaseFrameRef.current !== undefined)
        cancelAnimationFrame(anchorReleaseFrameRef.current);
    },
    [],
  );

  // Scroll to the bottom when virtual mode first activates or the thread changes
  // (detected by the first message ID changing). For streaming new messages,
  // use-stick-to-bottom handles auto-scroll via content height growth detection
  // on the virtualizer's total-size div — same as the flat path. Adding
  // renderedMessages.length here would forcibly yank the user to the bottom
  // on every streaming chunk even if they've scrolled up to read history.
  const lastEndAlignedFirstMessageRef = React.useRef<string | undefined>(
    undefined,
  );
  // The thread last rendered as plain rows. Plain and virtual rows share one
  // tree (see the render below), and a plain row's height is recorded as its
  // estimate in the commit that renders it, and again whenever it changes, so
  // the virtual layout starts where the plain one was when the thread passes
  // the threshold.
  const plainThreadRef = React.useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    if (shouldVirtualize || !rows.length) return;
    plainThreadRef.current = firstMessageId;
    const container = shiftedRowsRef.current;
    if (!container) return;
    const record = (row: Element, height: number) => {
      const key = (row as HTMLElement).dataset.scrollAnchor;
      if (key !== undefined && height > 0)
        measuredRef.current.estimates.set(key, height);
    };
    for (const row of container.children)
      record(row, row.getBoundingClientRect().height);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries)
        record(
          entry.target,
          entry.borderBoxSize?.[0]?.blockSize ??
            entry.target.getBoundingClientRect().height,
        );
    });
    for (const row of container.children) observer.observe(row);
    return () => observer.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- rows are read through rowKeys
  }, [shouldVirtualize, rowKeys, firstMessageId]);

  useLayoutEffect(() => {
    if (!shouldVirtualize || !rows.length) return;
    // Resizing a hidden host can temporarily disable virtualization. Do not
    // align again when the same message list becomes measurable once more.
    if (lastEndAlignedFirstMessageRef.current === firstMessageId) return;
    lastEndAlignedFirstMessageRef.current = firstMessageId;
    // A thread that passed the threshold while shown stays where it is: only
    // a thread that opens virtualized starts at its end.
    if (plainThreadRef.current === firstMessageId) return;
    virtualizer.scrollToIndex(rows.length - 1, {
      align: "end",
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shouldVirtualize, firstMessageId]);

  // Map each Intelligence-using turn's anchor message → stable turn id. One
  // indicator is emitted per turn (keyed by the turn id) at its anchor, so it
  // moves with the anchor without remounting. `getIntelligenceTurnAnchors`
  // only yields anchors for turns that invoked the knowledge-base tool, so
  // non-Intelligence turns naturally produce an empty map (and the indicator
  // itself also hard-gates on intelligence mode).
  const intelligenceTurnAnchors = useMemo(
    () => getIntelligenceTurnAnchors(deduplicatedMessages, renderedMessages),
    [deduplicatedMessages, renderedMessages],
  );

  // ---------------------------------------------------------------------------
  // Per-message rendering helper (shared by flat and virtual paths)
  // ---------------------------------------------------------------------------
  const renderMessageBlock = (message: Message): React.ReactElement[] => {
    const elements: (React.ReactElement | null | undefined)[] = [];
    // Only custom message renderers consume the snapshot, and resolving it
    // deep-clones the agent's whole state (LangGraph's includes the `messages`
    // channel). Computing it unconditionally cost one clone per message per
    // render even when no renderer was registered.
    const stateSnapshot = renderCustomMessage
      ? getStateSnapshotForMessage(message.id)
      : undefined;
    // Row key only — everything keyed to message identity (state snapshots,
    // tool lookups) must keep using message.id.
    const rowKey = rowRenderKeys.get(message.id) ?? message.id;

    const turn = turnByFirstMessage.get(message.id);
    if (turn) elements.push(renderWorkSummary(turn.key, turn.calls));

    if (renderCustomMessage) {
      elements.push(
        <MemoizedCustomMessage
          key={`${rowKey}-custom-before`}
          message={message}
          position="before"
          renderCustomMessage={renderCustomMessage}
          stateSnapshot={stateSnapshot}
        />,
      );
    }

    if (message.role === "assistant") {
      elements.push(
        <MemoizedAssistantMessage
          key={rowKey}
          message={message as AssistantMessage}
          messages={messages}
          isRunning={isRunning}
          isLatest={message.id === latestRenderedId}
          AssistantMessageComponent={AssistantComponent}
          slotProps={assistantSlotPropsWithFeedback}
        />,
      );
    } else if (message.role === "user") {
      elements.push(
        <MemoizedUserMessage
          key={rowKey}
          message={message as UserMessage}
          UserMessageComponent={UserComponent}
          slotProps={userSlotProps}
        />,
      );
    } else if (message.role === "activity") {
      elements.push(
        <MemoizedActivityMessage
          key={rowKey}
          message={message as ActivityMessage}
          renderActivityMessage={renderActivityMessage}
        />,
      );
    } else if (message.role === "reasoning") {
      const reasoning = (
        <MemoizedReasoningMessage
          key={rowKey}
          message={message as ReasoningMessage}
          messages={messages}
          isRunning={isRunning}
          isLatest={message.id === latestRenderedId}
          ReasoningMessageComponent={ReasoningComponent}
          slotProps={reasoningSlotProps}
        />
      );
      // Reasoning during a reply's working phase folds away with the work,
      // and a thought the agent has already moved on from folds away while it
      // works. Always wrapped in this display, so reasoning that turns into
      // work keeps its node (and its "Thought for" timer) instead of
      // remounting.
      elements.push(
        toolCallDisplay === "turn" ? (
          <Collapsible
            key={rowKey}
            open={
              (workOpen.get(message.id) ?? true) &&
              !supersededReasoning.has(message.id)
            }
          >
            {reasoning}
          </Collapsible>
        ) : (
          reasoning
        ),
      );
    }

    if (renderCustomMessage) {
      elements.push(
        <MemoizedCustomMessage
          key={`${rowKey}-custom-after`}
          message={message}
          position="after"
          renderCustomMessage={renderCustomMessage}
          stateSnapshot={stateSnapshot}
        />,
      );
    }

    // Auto-mount the IntelligenceIndicator once per Intelligence-using turn,
    // at that turn's anchor message (its first bash-using assistant), keyed by
    // the stable turn id. Keying by turn (not message) means the indicator
    // moves with the anchor across a hand-off without remounting, and past
    // turns keep their own indicator.
    const intelligenceTurnId = showIntelligenceIndicator
      ? intelligenceTurnAnchors.get(message.id)
      : undefined;
    if (intelligenceTurnId !== undefined) {
      elements.push(
        <IntelligenceIndicator
          key={`intelligence-${intelligenceTurnId}`}
          message={message}
          agentId={config?.agentId ?? DEFAULT_AGENT_ID}
          intelligenceIndicator={intelligenceIndicator}
        />,
      );
    }

    return elements.filter(Boolean) as React.ReactElement[];
  };

  const renderRow = (row: MessageRow): React.ReactElement[] => {
    if (row.type === "message") return renderMessageBlock(row.message);
    const Wrapper = row.wrapper;
    const stateKey = stableGroupKey(row.key);
    return [
      <Wrapper
        key={rowKey(row)}
        groupKey={row.key}
        messages={row.messages}
        state={groupStateRef.current.get(stateKey)}
        setState={groupSetter(stateKey)}
      >
        {row.messages.flatMap(renderMessageBlock)}
      </Wrapper>,
    ];
  };

  const virtualModeRef = useRef(shouldVirtualize);
  virtualModeRef.current = shouldVirtualize;

  // Re-entering virtual mode can re-estimate rows above the viewport. A pixel
  // scrollTop then identifies different content, so retain the first visible
  // row and its offset within the viewport instead.
  useEffect(() => {
    const element = scrollElementFromCtx;
    if (!element) return;
    let anchor: { key: string; offset: number } | null = null;
    let suspended = false;
    let frame = 0;

    const visibleRows = () =>
      Array.from(element.querySelectorAll<HTMLElement>("[data-scroll-anchor]"));
    const remember = () => {
      if (suspended || element.clientHeight === 0 || !virtualModeRef.current)
        return;
      if (isPinnedNow()) {
        anchor = null;
        return;
      }
      const viewport = element.getBoundingClientRect();
      const row = visibleRows().find((row) => {
        const bounds = row.getBoundingClientRect();
        return bounds.bottom > viewport.top && bounds.top < viewport.bottom;
      });
      if (row) {
        anchor = {
          key: row.dataset.scrollAnchor!,
          offset: row.getBoundingClientRect().top - viewport.top,
        };
      }
    };
    const observer = new ResizeObserver(() => {
      if (element.clientHeight === 0) {
        suspended = true;
        // Hide/show owns restoration until its saved row has settled. Width
        // changes may invalidate measurements, but must not also move it.
        restoringVisibilityRef.current = true;
        resizeAnchorRef.current = null;
        cancelAnimationFrame(frame);
        return;
      }
      if (!suspended || !anchor) {
        suspended = false;
        restoringVisibilityRef.current = false;
        remember();
        return;
      }
      cancelAnimationFrame(frame);
      let attempts = 0;
      let stableFrames = 0;
      const restore = () => {
        if (!anchor || element.clientHeight === 0) return;
        if (isPinnedNow()) {
          anchor = null;
          suspended = false;
          restoringVisibilityRef.current = false;
          return;
        }
        const index = rowKeysRef.current.indexOf(anchor.key);
        if (index < 0) {
          anchor = null;
          suspended = false;
          restoringVisibilityRef.current = false;
          return;
        }
        const row = visibleRows().find(
          (row) => row.dataset.scrollAnchor === anchor!.key,
        );
        if (row) {
          const delta =
            row.getBoundingClientRect().top -
            element.getBoundingClientRect().top -
            anchor.offset;
          element.scrollTop += delta;
          stableFrames = Math.abs(delta) < 1 ? stableFrames + 1 : 0;
        } else {
          // Bring an unmounted anchor into range, then refine its measured
          // position on the next frame rather than using an estimated height.
          const offset = virtualizer.getOffsetForIndex(index, "start")?.[0];
          if (offset !== undefined)
            virtualizer.scrollToOffset(offset - anchor.offset);
          stableFrames = 0;
        }
        if (++attempts < 60 && stableFrames < 3) {
          frame = requestAnimationFrame(restore);
        } else {
          suspended = false;
          restoringVisibilityRef.current = false;
          remember();
        }
      };
      frame = requestAnimationFrame(restore);
    });
    const interrupt = () => {
      cancelAnimationFrame(frame);
      anchor = null;
      suspended = false;
      restoringVisibilityRef.current = false;
      resizeAnchorRef.current = null;
    };
    element.addEventListener("scroll", remember, { passive: true });
    element.addEventListener("wheel", interrupt, { passive: true });
    element.addEventListener("touchstart", interrupt, { passive: true });
    element.addEventListener("keydown", interrupt);
    observer.observe(element);
    remember();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      restoringVisibilityRef.current = false;
      element.removeEventListener("scroll", remember);
      element.removeEventListener("wheel", interrupt);
      element.removeEventListener("touchstart", interrupt);
      element.removeEventListener("keydown", interrupt);
    };
  }, [scrollElementFromCtx, virtualizer, firstMessageId, isPinnedNow]);

  // A render while the reader seeks with the scrollbar mounts rows the reader
  // is only passing (see seekingRef). Not while the list keeps an anchor (a
  // resize) or follows the bottom.
  const seeking =
    seekingRef.current && !resizeAnchorRef.current && !isPinnedNow();
  if (seeking && viewResting) setViewResting(false);
  useLayoutEffect(() => {
    if (!viewResting) awaitRest();
  }, [viewResting, awaitRest]);

  // New rows fade in once (see knownMessageIdsRef), from a layout effect, so
  // the fade starts before the row's first paint. Web Animations, so no
  // stylesheet is needed.
  useLayoutEffect(() => {
    const idsOf = (row: MessageRow) =>
      row.type === "message"
        ? [row.message.id]
        : row.messages.map((message) => message.id);
    const known = knownMessageIdsRef.current;
    if (!known || knownMessagesThreadRef.current !== firstMessageId) {
      knownMessageIdsRef.current = new Set(rows.flatMap(idsOf));
      knownMessagesThreadRef.current = firstMessageId;
      return;
    }
    const entering = new Set<string>();
    for (const row of rows) {
      const ids = idsOf(row);
      const isNew = !ids.some((id) => known.has(id));
      for (const id of ids) known.add(id);
      if (isNew) entering.add(rowKey(row));
    }
    if (entering.size === 0 || prefersReducedMotion()) return;
    for (const element of shiftedRowsRef.current?.children ?? []) {
      const key = (element as HTMLElement).dataset.scrollAnchor;
      if (key !== undefined && entering.has(key))
        element.animate?.(ROW_ENTER_FADE, ROW_ENTER_TIMING);
    }
  });

  // The flat element list is only for the `children` render prop (which never
  // virtualizes); the list below renders its rows itself.
  const messageElements: React.ReactElement[] = children
    ? rows.flatMap(renderRow)
    : [];

  // ---------------------------------------------------------------------------
  // children render prop (custom layout, always non-virtual)
  // ---------------------------------------------------------------------------
  if (children) {
    return (
      <MessageFeedbackScopeContext.Provider value={feedbackScope}>
        <ToolCallDisplayContext.Provider value={toolCallDisplayContext}>
          <div data-copilotkit style={{ display: "contents" }}>
            {children({
              messageElements,
              messages,
              isRunning,
              interruptElement,
            })}
          </div>
        </ToolCallDisplayContext.Provider>
      </MessageFeedbackScopeContext.Provider>
    );
  }

  // Hide the chat-level loading cursor when the last rendered message is a
  // reasoning message — the reasoning card already shows its own loading
  // indicator. A reasoning message the transform hid shows no indicator.
  const lastMessage = renderedMessages[renderedMessages.length - 1];
  // In the "turn" display the "Working" line at the top of the reply is the
  // progress indicator; before the reply's first message it sits where the
  // cursor would.
  const showCursor =
    isRunning &&
    lastMessage?.role !== "reasoning" &&
    toolCallDisplay !== "turn";
  const pendingWorkSummary =
    toolCallDisplay === "turn" && isRunning && lastMessage?.role === "user";

  // ---------------------------------------------------------------------------
  // Render — shared wrapper, conditional inner content (virtual vs flat)
  // ---------------------------------------------------------------------------
  return (
    <MessageFeedbackScopeContext.Provider value={feedbackScope}>
      <ToolCallDisplayContext.Provider value={toolCallDisplayContext}>
        <div
          data-copilotkit
          data-testid="copilot-message-list"
          className={twMerge(
            "copilotKitMessages cpk:flex cpk:flex-col",
            className,
          )}
          {...props}
        >
          {/* One tree for both paths: spacer > rows wrapper > one keyed
              wrapper per row. A different tree per path remounted every
              message the moment a conversation crossed the threshold. On the
              virtual path only the rows in range are in the DOM, and the
              spacer keeps the total scroll height so the scrollbar reflects
              the full list; on the plain path the wrappers carry no style and
              every row is in normal flow. */}
          <div
            ref={spacerRef}
            style={
              shouldVirtualize
                ? {
                    height: renderedTotalRef.current - heldOffsetRef.current,
                    position: "relative",
                    overflowAnchor: "none",
                  }
                : undefined
            }
          >
            <div
              ref={attachShiftedRows}
              style={
                shouldVirtualize
                  ? {
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      transform: heldOffsetRef.current
                        ? `translateY(${-heldOffsetRef.current}px)`
                        : undefined,
                    }
                  : undefined
              }
            >
              {shouldVirtualize
                ? virtualizer.getVirtualItems().map((virtualItem) => {
                    const row = rows[virtualItem.index]!;
                    return (
                      <ListRow
                        key={rowKey(row)}
                        index={virtualItem.index}
                        anchorKey={rowKey(row)}
                        deferred={seeking}
                        resting={(viewResting || isPinnedNow()) && !seeking}
                        size={virtualItem.size}
                        measureRef={measureMountedRow}
                      >
                        {renderRow(row)}
                      </ListRow>
                    );
                  })
                : rows.map((row) => (
                    <ListRow key={rowKey(row)} anchorKey={rowKey(row)}>
                      {renderRow(row)}
                    </ListRow>
                  ))}
            </div>
          </div>
          {interruptElement}
          {pendingWorkSummary && renderWorkSummary(latestTurnKey, [])}
          {showCursor && (
            <div className="cpk:mt-2">
              {renderSlot(cursor, CopilotChatMessageView.Cursor, {})}
            </div>
          )}
        </div>
      </ToolCallDisplayContext.Provider>
    </MessageFeedbackScopeContext.Provider>
  );
}

CopilotChatMessageView.Cursor = function Cursor({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      data-testid="copilot-loading-cursor"
      className={twMerge(
        "cpk:w-[11px] cpk:h-[11px] cpk:rounded-full cpk:bg-foreground cpk:animate-pulse-cursor cpk:ml-1",
        className,
      )}
      {...props}
    />
  );
};

export default CopilotChatMessageView;
