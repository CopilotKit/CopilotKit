import React, {
  useCallback,
  useRef,
  useState,
  useEffect,
  useLayoutEffect,
} from "react";
import { ScrollElementContext } from "./scroll-element-context";
import type { WithSlots, SlotValue } from "../../lib/slots";
import { renderSlot } from "../../lib/slots";
import CopilotChatMessageView from "./CopilotChatMessageView";
import type { IntelligenceIndicatorView } from "../intelligence-indicator";
import type {
  CopilotChatInputProps,
  CopilotChatInputMode,
} from "./CopilotChatInput";
import CopilotChatInput from "./CopilotChatInput";
import CopilotChatSuggestionView, {
  CopilotChatSuggestionViewProps,
} from "./CopilotChatSuggestionView";
import type { Suggestion } from "@copilotkit/core";
import type { Message, UserMessage } from "@ag-ui/core";
import type { Attachment } from "@copilotkit/shared";
import { CopilotChatAttachmentQueue } from "./CopilotChatAttachmentQueue";
import { twMerge } from "tailwind-merge";
import {
  StickToBottom,
  useStickToBottom,
  useStickToBottomContext,
} from "use-stick-to-bottom";
import { ChevronDown, Loader2, Upload } from "lucide-react";
import { Button } from "../../components/ui/button";
import { cn } from "../../lib/utils";
import {
  useCopilotChatConfiguration,
  CopilotChatDefaultLabels,
} from "../../providers/CopilotChatConfigurationProvider";
import { useKeyboardHeight } from "../../hooks/use-keyboard-height";
import { ScrollPinnedContext } from "./scroll-pinned-context";
import { normalizeAutoScroll } from "./normalize-auto-scroll";
import type { AutoScrollMode } from "./normalize-auto-scroll";
import { usePinToSend } from "../../hooks/use-pin-to-send";
import { prefersReducedMotion } from "../../lib/prefers-reduced-motion";

// Vertical gap between the scroll-to-bottom button and the input container.
const SCROLL_BUTTON_OFFSET = 16;

/**
 * How far Page Up / Page Down typed in the input scroll the conversation: a
 * browser page (Chrome pages by 87.5% of the view, keeping a line of context).
 */
const PAGE_SCROLL_FRACTION = 0.875;

/** Scrolls the conversation a page up (-1) or down (1). */
export type CopilotChatPageScroll = (direction: -1 | 1) => void;

/**
 * -1 for Page Up, 1 for Page Down, typed plain (a modifier keeps its own
 * meaning) and not while an input method composes text; 0 for anything else.
 */
function pageKeyDirection(event: React.KeyboardEvent): -1 | 0 | 1 {
  if (
    event.shiftKey ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.nativeEvent.isComposing
  )
    return 0;
  return event.key === "PageUp" ? -1 : event.key === "PageDown" ? 1 : 0;
}

// Forward declaration for WelcomeScreen component type
export type WelcomeScreenProps = WithSlots<
  {
    welcomeMessage: React.FC<React.HTMLAttributes<HTMLDivElement>>;
  },
  {
    input: React.ReactElement;
    suggestionView: React.ReactElement;
  } & React.HTMLAttributes<HTMLDivElement>
>;

export type CopilotChatViewProps = WithSlots<
  {
    messageView: typeof CopilotChatMessageView;
    scrollView: typeof CopilotChatView.ScrollView;
    // Widened to the props-based form so a plain FC / call signature assigns
    // without the CopilotChatInput namespace statics — see #7158, same shape as
    // CopilotChat's `chatView` after #7156.
    input: React.ComponentType<CopilotChatInputProps>;
    suggestionView: typeof CopilotChatSuggestionView;
  },
  {
    messages?: Message[];
    /**
     * User messages accepted but not yet sent because the current run has to
     * finish first. Shown after the conversation; see
     * `CopilotChatMessageView`'s `queuedMessages`.
     */
    queuedMessages?: UserMessage[];
    autoScroll?: AutoScrollMode | boolean;
    isRunning?: boolean;
    suggestions?: Suggestion[];
    suggestionLoadingIndexes?: ReadonlyArray<number>;
    onSelectSuggestion?: (suggestion: Suggestion, index: number) => void;
    welcomeScreen?: SlotValue<React.FC<WelcomeScreenProps>> | boolean;
    // Input behavior props
    onSubmitMessage?: (value: string) => void;
    onStop?: () => void;
    inputMode?: CopilotChatInputMode;
    inputValue?: string;
    onInputChange?: (value: string) => void;
    onStartTranscribe?: () => void;
    onCancelTranscribe?: () => void;
    onFinishTranscribe?: () => void;
    onFinishTranscribeWithAudio?: (audioBlob: Blob) => Promise<void>;
    // Attachment props
    attachments?: Attachment[];
    onRemoveAttachment?: (id: string) => void;
    onAddFile?: () => void;
    dragOver?: boolean;
    onDragOver?: (e: React.DragEvent) => void;
    onDragLeave?: (e: React.DragEvent) => void;
    onDrop?: (e: React.DragEvent) => void;
    /**
     * When `true`, suppresses the welcome screen while a thread's initial
     * connect is in flight. Prevents the "How can I help you today?" flash
     * that would otherwise appear between mounting an empty agent instance
     * and the bootstrap messages arriving from /connect.
     */
    isConnecting?: boolean;
    /**
     * Indicator shown while `isConnecting` is `true` and no messages have
     * arrived yet, so restoring a thread's history doesn't render as an
     * empty panel. Pass `false` to disable it, or a component, className, or
     * props object to customize it.
     */
    connectingIndicator?:
      | SlotValue<React.FC<React.HTMLAttributes<HTMLDivElement>>>
      | boolean;
    /**
     * When `true`, the caller has explicitly picked a thread (via `threadId`
     * prop or `CopilotChatConfigurationProvider`). Suppresses the welcome
     * screen unconditionally — a caller-managed thread targets a specific
     * conversation and should render its messages (or an empty panel during
     * connect) rather than a generic "start a new chat" greeting.
     */
    hasExplicitThreadId?: boolean;
    /**
     * @deprecated Use the `input` slot's `disclaimer` prop instead:
     * ```tsx
     * <CopilotChat input={{ disclaimer: MyDisclaimer }} />
     * ```
     */
    disclaimer?: SlotValue<React.FC<React.HTMLAttributes<HTMLDivElement>>>;
    /**
     * Slot for the "Using CopilotKit Intelligence" indicator. Pass-through
     * to `CopilotChatMessageView`'s `intelligenceIndicator` slot — accepts a
     * className string, a props object, or a replacement component.
     */
    intelligenceIndicator?: SlotValue<typeof IntelligenceIndicatorView>;
    /**
     * When `true`, Page Up and Page Down typed in the input scroll the
     * conversation by a page instead of moving the caret, in the default
     * `"pin-to-bottom"` auto-scroll mode. Off by default: the page keys stay
     * with the input.
     */
    pageKeysScrollTranscript?: boolean;
  } & Omit<React.HTMLAttributes<HTMLDivElement>, "inputMode">
>;

function DropOverlay() {
  return (
    <div
      className={cn(
        "cpk:absolute cpk:inset-0 cpk:z-50 cpk:pointer-events-none",
        "cpk:flex cpk:items-center cpk:justify-center",
        "cpk:bg-primary/5 cpk:backdrop-blur-[2px]",
        "cpk:border-2 cpk:border-dashed cpk:border-primary/40 cpk:rounded-lg cpk:m-2",
      )}
    >
      <div className="cpk:flex cpk:flex-col cpk:items-center cpk:gap-2 cpk:text-primary/70">
        <Upload className="cpk:w-8 cpk:h-8" />
        <span className="cpk:text-sm cpk:font-medium">Drop files here</span>
      </div>
    </div>
  );
}

export function CopilotChatView({
  messageView,
  input,
  scrollView,
  suggestionView,
  welcomeScreen,
  messages = [],
  queuedMessages,
  autoScroll = true,
  isRunning = false,
  suggestions,
  suggestionLoadingIndexes,
  onSelectSuggestion,
  // Input behavior props
  onSubmitMessage,
  onStop,
  inputMode,
  inputValue,
  onInputChange,
  onStartTranscribe,
  onCancelTranscribe,
  onFinishTranscribe,
  onFinishTranscribeWithAudio,
  // Attachment props
  attachments,
  onRemoveAttachment,
  onAddFile,
  dragOver,
  onDragOver,
  onDragLeave,
  onDrop,
  isConnecting = false,
  connectingIndicator,
  hasExplicitThreadId = false,
  // Deprecated — forwarded to input slot
  disclaimer,
  // Pass-through to CopilotChatMessageView's intelligenceIndicator slot
  intelligenceIndicator,
  pageKeysScrollTranscript = false,
  children,
  className,
  ...props
}: CopilotChatViewProps) {
  // Element-as-state via callback ref. The overlay wrapper only renders on the
  // chat-view branch (the welcome-screen branch omits it), so a plain
  // useRef + `[]` useEffect would observe `null` on mount whenever the chat
  // starts on the welcome screen and never re-attach after the user sends
  // their first message — leaving inputContainerHeight at 0 and the scroll
  // content's reserved bottom padding at 32px instead of ~input height. The
  // result is the last messages scrolling underneath the absolute-positioned
  // input pill. Subscribing to element state lets the observer attach (and
  // detach) reactively as the overlay mounts/unmounts.
  // Use the provider's thread identity when available. A standalone view
  // changes identity only when its new history has no messages in common with
  // the previous nonempty list. Prepending or trimming history is not a switch.
  const configuredThreadId = useCopilotChatConfiguration()?.threadId;
  const [fallbackThreadId, setFallbackThreadId] = useState(messages[0]?.id);
  const previousMessageIds = useRef(new Set<string>());
  useEffect(() => {
    if (messages.length === 0) return;
    const overlaps = messages.some((message) =>
      previousMessageIds.current.has(message.id),
    );
    previousMessageIds.current = new Set(messages.map((message) => message.id));
    if (!overlaps) setFallbackThreadId(messages[0].id);
  }, [messages]);
  const scrollThreadId = configuredThreadId ?? fallbackThreadId;
  const [inputContainerEl, setInputContainerEl] =
    useState<HTMLDivElement | null>(null);
  const [inputContainerHeight, setInputContainerHeight] = useState(0);
  // Filled in by the scroll view (pin-to-bottom); the input's onKeyDown calls
  // it when `pageKeysScrollTranscript` is on.
  const pageScrollRef = useRef<CopilotChatPageScroll | null>(null);
  const [isResizing, setIsResizing] = useState(false);
  const resizeTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  // Track keyboard state for mobile
  const { isKeyboardOpen, keyboardHeight, availableHeight } =
    useKeyboardHeight();

  // Track input container height changes
  useEffect(() => {
    const element = inputContainerEl;
    if (!element) {
      // Reset measured height so the scroll content's paddingBottom doesn't
      // hold a stale value if the overlay unmounts (e.g. messages cleared
      // and the welcome screen returns).
      setInputContainerHeight(0);
      return;
    }

    const resizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const newHeight = entry.contentRect.height;

        // Update height and set resizing state
        setInputContainerHeight((prevHeight) => {
          if (newHeight !== prevHeight) {
            setIsResizing(true);

            // Clear existing timeout
            if (resizeTimeoutRef.current) {
              clearTimeout(resizeTimeoutRef.current);
            }

            // Set isResizing to false after a short delay
            resizeTimeoutRef.current = setTimeout(() => {
              setIsResizing(false);
            }, 250);

            return newHeight;
          }
          return prevHeight;
        });
      }
    });

    resizeObserver.observe(element);

    // Set initial height
    setInputContainerHeight(element.offsetHeight);

    return () => {
      resizeObserver.disconnect();
      if (resizeTimeoutRef.current) {
        clearTimeout(resizeTimeoutRef.current);
      }
    };
  }, [inputContainerEl]);

  const BoundMessageView = renderSlot(messageView, CopilotChatMessageView, {
    messages,
    queuedMessages,
    isRunning,
    intelligenceIndicator,
  });

  const BoundInput = renderSlot(input, CopilotChatInput, {
    onSubmitMessage,
    onStop,
    mode: inputMode,
    value: inputValue,
    onChange: onInputChange,
    isRunning,
    onStartTranscribe,
    onCancelTranscribe,
    onFinishTranscribe,
    onFinishTranscribeWithAudio,
    onAddFile,
    positioning: "static",
    keyboardHeight: isKeyboardOpen ? keyboardHeight : 0,
    showDisclaimer: true,
    // The parent overlay wrapper handles absolute bottom-0 positioning.
    // `bottomAnchored` still triggers the license-banner offset padding
    // inside CopilotChatInput. The welcome-screen input (below) intentionally
    // omits this flag.
    bottomAnchored: true,
    ...(disclaimer !== undefined ? { disclaimer } : {}),
  } as CopilotChatInputProps);

  // Hide suggestions while a thread is connecting or a run is in flight.
  // Otherwise, mid-replay (bootstrap stream from /connect) or mid-run, the
  // suggestions would render against a still-assembling message tree and
  // visibly jump as each final text chunk reflows the layout.
  const hasSuggestions =
    !isConnecting &&
    !isRunning &&
    Array.isArray(suggestions) &&
    suggestions.length > 0;
  const BoundSuggestionView = hasSuggestions
    ? renderSlot(suggestionView, CopilotChatSuggestionView, {
        suggestions,
        loadingIndexes: suggestionLoadingIndexes,
        onSelectSuggestion,
        className: "cpk:mb-3 cpk:lg:ml-4 cpk:lg:mr-4 cpk:ml-0 cpk:mr-0",
      })
    : null;

  // Show a loading indicator while a thread's initial connect is in flight
  // and nothing has been restored yet. Once the first message arrives the
  // message view takes over, even if the bootstrap stream is still replaying.
  const showConnectingIndicator =
    isConnecting && messages.length === 0 && connectingIndicator !== false;
  const BoundConnectingIndicator = showConnectingIndicator
    ? renderSlot(
        connectingIndicator === true ? undefined : connectingIndicator,
        CopilotChatView.ConnectingIndicator,
        {},
      )
    : null;

  const BoundScrollView = renderSlot(scrollView, CopilotChatView.ScrollView, {
    autoScroll,
    scrollThreadId,
    pageScrollRef,
    inputContainerHeight,
    isResizing,
    children: (
      <div
        data-testid="copilot-scroll-content"
        style={{
          paddingBottom: `${inputContainerHeight + (hasSuggestions ? 4 : 32)}px`,
        }}
      >
        <div className="cpk:max-w-3xl cpk:mx-auto">
          {BoundConnectingIndicator}
          {BoundMessageView}
          {hasSuggestions ? (
            <div className="cpk:pl-0 cpk:pr-4 cpk:@3xl:px-0 cpk:mt-4">
              {BoundSuggestionView}
            </div>
          ) : null}
        </div>
      </div>
    ),
  });

  // Welcome screen logic
  const isEmpty = messages.length === 0 && !queuedMessages?.length;
  // Type assertion needed because TypeScript doesn't fully propagate `| boolean` through WithSlots
  const welcomeScreenDisabled = (welcomeScreen as unknown) === false;
  // Suppress the welcome screen (1) while the initial connect is in flight
  // and (2) whenever the caller has picked a specific thread. The caller-
  // managed case targets a conversation directly, so the generic welcome
  // greeting is never the right thing to show — even for a thread that
  // happens to have no messages yet.
  const shouldShowWelcomeScreen =
    isEmpty && !welcomeScreenDisabled && !isConnecting && !hasExplicitThreadId;

  if (shouldShowWelcomeScreen) {
    // Create a separate input for welcome screen with static positioning and disclaimer visible
    const BoundInputForWelcome = renderSlot(input, CopilotChatInput, {
      onSubmitMessage,
      onStop,
      mode: inputMode,
      value: inputValue,
      onChange: onInputChange,
      isRunning,
      onStartTranscribe,
      onCancelTranscribe,
      onFinishTranscribe,
      onFinishTranscribeWithAudio,
      onAddFile,
      positioning: "static",
      showDisclaimer: true,
      ...(disclaimer !== undefined ? { disclaimer } : {}),
    } as CopilotChatInputProps);

    // Convert boolean `true` to undefined (use default), and exclude `false` since we've checked for it
    const welcomeScreenSlot = (
      welcomeScreen === true ? undefined : welcomeScreen
    ) as SlotValue<React.FC<WelcomeScreenProps>> | undefined;
    // Wrap the input with attachment queue above it
    const inputWithAttachments = (
      <div className="cpk:w-full">
        {attachments && attachments.length > 0 && (
          <CopilotChatAttachmentQueue
            attachments={attachments}
            onRemoveAttachment={(id) => onRemoveAttachment?.(id)}
            className="cpk:mb-2"
          />
        )}
        {BoundInputForWelcome}
      </div>
    );

    const BoundWelcomeScreen = renderSlot(
      welcomeScreenSlot,
      CopilotChatView.WelcomeScreen,
      {
        input: inputWithAttachments,
        suggestionView: BoundSuggestionView ?? <></>,
      },
    );

    return (
      <div
        data-copilotkit
        data-testid="copilot-chat"
        data-copilot-running={isRunning ? "true" : "false"}
        data-copilot-connecting={isConnecting ? "true" : "false"}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        className={cn(
          "copilotKitChat cpk:@container cpk:relative cpk:h-full cpk:flex cpk:flex-col",
          className,
        )}
        {...props}
      >
        {dragOver && <DropOverlay />}
        {BoundWelcomeScreen}
      </div>
    );
  }

  if (children) {
    return (
      <div
        data-copilotkit
        data-copilot-connecting={isConnecting ? "true" : "false"}
        style={{ display: "contents" }}
      >
        {children({
          messageView: BoundMessageView,
          input: BoundInput,
          scrollView: BoundScrollView,
          suggestionView: BoundSuggestionView ?? <></>,
        })}
      </div>
    );
  }

  return (
    <div
      data-copilotkit
      data-testid="copilot-chat"
      data-copilot-running={isRunning ? "true" : "false"}
      data-copilot-connecting={isConnecting ? "true" : "false"}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      className={cn(
        "copilotKitChat cpk:@container cpk:relative cpk:h-full cpk:flex cpk:flex-col",
        className,
      )}
      {...props}
    >
      {dragOver && <DropOverlay />}
      {BoundScrollView}

      <div
        ref={setInputContainerEl}
        // With `pageKeysScrollTranscript`, Page Up / Page Down typed in the
        // input scroll the conversation, as in other chat apps: the browser
        // would move the caret, and the conversation next to it would not
        // scroll. Arrow keys stay with the input. Without it, no handler: the
        // page keys keep their browser behavior.
        onKeyDown={
          pageKeysScrollTranscript
            ? (event) => {
                const direction = pageKeyDirection(event);
                if (!direction || !pageScrollRef.current) return;
                event.preventDefault();
                pageScrollRef.current(direction);
              }
            : undefined
        }
        data-testid="copilot-input-overlay"
        className="cpk:absolute cpk:bottom-0 cpk:left-0 cpk:right-0 cpk:z-20 cpk:pointer-events-none"
      >
        {attachments && attachments.length > 0 && (
          <div className="cpk:max-w-3xl cpk:mx-auto cpk:w-full cpk:pointer-events-auto">
            <CopilotChatAttachmentQueue
              attachments={attachments}
              onRemoveAttachment={(id) => onRemoveAttachment?.(id)}
              className="cpk:px-4"
            />
          </div>
        )}
        {BoundInput}
      </div>
    </div>
  );
}

export namespace CopilotChatView {
  // Inner component that has access to StickToBottom context
  const ScrollContent: React.FC<{
    children: React.ReactNode;
    scrollToBottomButton?: SlotValue<
      React.FC<React.ButtonHTMLAttributes<HTMLButtonElement>>
    >;
    feather?: SlotValue<React.FC<React.HTMLAttributes<HTMLDivElement>>>;
    inputContainerHeight: number;
    isResizing: boolean;
    scrollThreadId?: string;
    pageScrollRef?: React.MutableRefObject<CopilotChatPageScroll | null>;
  }> = ({
    children,
    scrollToBottomButton,
    feather,
    inputContainerHeight,
    isResizing,
    scrollThreadId,
    pageScrollRef,
  }) => {
    const { isAtBottom, scrollToBottom, stopScroll, scrollRef, state } =
      useStickToBottomContext();

    // Capture the scroll element in state so the context value is reactive —
    // consumers re-render when the element is first set rather than reading a
    // ref that silently stays null until after their own layout effects fire.
    const [scrollEl, setScrollEl] = useState<HTMLElement | null>(null);
    const readingOffsetRef = useRef<number | null>(null);
    const pinIntentRef = useRef(false);
    const stateRef = useRef(state);
    stateRef.current = state;
    useLayoutEffect(() => {
      setScrollEl(scrollRef.current ?? null);
      // scrollRef is a stable object; omitting from deps is intentional.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // A hidden chat has no viewport. The stick-to-bottom observer can mistake
    // that collapse for reaching the end and re-enable its scroll lock. Keep
    // the reader's last visible offset until the viewport is measurable again.
    useEffect(() => {
      if (!scrollEl) return;

      let hidden = false;
      let resumeBottom = false;
      let pendingFrame = 0;
      let resumeFrame = 0;
      let settleFrame = 0;
      readingOffsetRef.current = null;
      const rememberScroll = () => {
        if (hidden || scrollEl.clientHeight === 0) return;
        if (resumeBottom) {
          // Ignore scroll events from the collapsed layout until the pending
          // bottom pin has been restarted against the restored viewport.
          readingOffsetRef.current = null;
          return;
        }
        if (pinIntentRef.current) {
          // Keyboard, touch, and scrollbar input can escape the pin without a
          // wheel event. The library reports that escape after its scroll
          // callback, so the scheduled frame below sees the updated state.
          if (stateRef.current.escapedFromLock) {
            pinIntentRef.current = false;
          } else {
            readingOffsetRef.current = null;
            if (!stateRef.current.isNearBottom) return;
            pinIntentRef.current = false;
          }
        }
        // Geometry alone is misleading during an active smooth pin: it may
        // still be far from the end while intentionally moving there.
        readingOffsetRef.current =
          !stateRef.current.isAtBottom &&
          (stateRef.current.escapedFromLock || !stateRef.current.isNearBottom)
            ? scrollEl.scrollTop
            : null;
      };
      const onScroll = () => {
        rememberScroll();
        // The library updates escape state after its scroll event callback.
        // Re-read it on the next frame for programmatic scrolls too.
        cancelAnimationFrame(pendingFrame);
        pendingFrame = requestAnimationFrame(rememberScroll);
      };
      const onWheel = (event: WheelEvent) => {
        if (event.deltaY < 0) {
          pinIntentRef.current = false;
          resumeBottom = false;
        }
      };
      const resizeObserver = new ResizeObserver(() => {
        if (scrollEl.clientHeight === 0) {
          hidden = true;
          resumeBottom =
            pinIntentRef.current || readingOffsetRef.current === null;
          if (!resumeBottom) stopScroll();
        } else if (hidden) {
          hidden = false;
          if (resumeBottom) {
            // Cancel the old animation before starting a new one against the
            // restored viewport; otherwise its queued frame can override us.
            stopScroll();
            // The library's animation may have stopped at zero height. Wait
            // for the restored layout before calculating its new bottom.
            resumeFrame = requestAnimationFrame(() => {
              // Let the library's scroll event from the zero-height collapse
              // finish before starting a fresh pin animation.
              settleFrame = requestAnimationFrame(() => {
                if (scrollEl.clientHeight > 0 && resumeBottom) {
                  resumeBottom = false;
                  pinIntentRef.current = true;
                  scrollToBottom({ animation: "instant" });
                }
              });
            });
          } else if (readingOffsetRef.current !== null) {
            stopScroll();
            scrollEl.scrollTop = readingOffsetRef.current;
          }
        }
      });

      rememberScroll();
      scrollEl.addEventListener("scroll", onScroll);
      scrollEl.addEventListener("wheel", onWheel, { passive: true });
      resizeObserver.observe(scrollEl);
      return () => {
        scrollEl.removeEventListener("scroll", onScroll);
        scrollEl.removeEventListener("wheel", onWheel);
        cancelAnimationFrame(pendingFrame);
        cancelAnimationFrame(resumeFrame);
        cancelAnimationFrame(settleFrame);
        resizeObserver.disconnect();
      };
    }, [scrollEl, scrollToBottom, stopScroll, scrollThreadId]);

    // Page Up / Page Down typed in the input (see CopilotChatView). Scrolling
    // up leaves the bottom the way the reader's own wheel does; scrolling
    // down to the end pins again, as any scroll there does.
    useEffect(() => {
      if (!pageScrollRef || !scrollEl) return;
      const pageScroll: CopilotChatPageScroll = (direction) => {
        if (direction < 0) {
          pinIntentRef.current = false;
          stopScroll();
        }
        scrollEl.scrollBy({
          top: direction * scrollEl.clientHeight * PAGE_SCROLL_FRACTION,
          behavior: prefersReducedMotion() ? "instant" : "smooth",
        });
      };
      pageScrollRef.current = pageScroll;
      return () => {
        if (pageScrollRef.current === pageScroll) pageScrollRef.current = null;
      };
    }, [pageScrollRef, scrollEl, stopScroll]);

    const startBottomPin = useCallback(
      (instant = false) => {
        readingOffsetRef.current = null;
        pinIntentRef.current = true;
        scrollToBottom(instant ? { animation: "instant" } : undefined);
      },
      [scrollToBottom],
    );

    const previousScrollThreadId = useRef(scrollThreadId);
    useEffect(() => {
      if (previousScrollThreadId.current === scrollThreadId) return;
      previousScrollThreadId.current = scrollThreadId;
      // A new conversation should start at its end even if the old one had
      // escaped the pin while its host was hidden.
      startBottomPin(true);
    }, [scrollThreadId, startBottomPin]);

    const BoundFeather = renderSlot(feather, CopilotChatView.Feather, {});

    return (
      // Provide the scroll element so CopilotChatMessageView can feed it to
      // useVirtualizer's getScrollElement. Using state (not the raw ref) means
      // the context value updates reactively when the element mounts.
      <ScrollElementContext.Provider value={scrollEl}>
        {/* While the pin is following the bottom it is the sole owner of the
            scroll position; the virtualizer stands down (see
            ScrollPinnedContext).

            `state.isAtBottom`, not the context's `isAtBottom`: the latter is
            `isAtBottom || isNearBottom`. Scrolling up a little — still inside
            the near-bottom band — clears `state.isAtBottom`, which is what the
            pin's animation loop checks before it moves anything, while the
            combined flag stays true. Using the combined flag would stand the
            virtualizer down in a window where nothing owns the scroll
            position.

            `state` is a stable object, so this is only read again when
            something re-renders us. Every transition *out* of the pin sets
            `escapedFromLock` in the same breath, and that is one of the deps
            of the memo behind this context, so the re-render is there for the
            case that matters. The way back in can lag a render, which leaves
            the virtualizer compensating slightly longer than it needs to —
            the harmless direction, and what it does by default anyway.

            The scroll-to-bottom button keeps the combined flag: it should
            stay hidden anywhere in the near-bottom band. */}
        <ScrollPinnedContext.Provider value={state.isAtBottom}>
          <>
            <StickToBottom.Content
              className="cpk:overflow-y-auto cpk:overflow-x-hidden"
              style={{ flex: "1 1 0%", minHeight: 0 }}
            >
              <div className="cpk:px-4 cpk:@3xl:px-0 cpk:[div[data-sidebar-chat]_&]:px-8 cpk:[div[data-popup-chat]_&]:px-6">
                {children}
              </div>
            </StickToBottom.Content>

            {BoundFeather}

            {/* Scroll to bottom button - hidden during resize */}
            {!isAtBottom && !isResizing && (
              <div
                className="cpk:absolute cpk:inset-x-0 cpk:flex cpk:justify-center cpk:z-30 cpk:pointer-events-none"
                style={{
                  bottom: `${inputContainerHeight + SCROLL_BUTTON_OFFSET}px`,
                }}
              >
                {renderSlot(
                  scrollToBottomButton,
                  CopilotChatView.ScrollToBottomButton,
                  {
                    onClick: () => startBottomPin(),
                  },
                )}
              </div>
            )}
          </>
        </ScrollPinnedContext.Provider>
      </ScrollElementContext.Provider>
    );
  };

  // Internal component for pin-to-send scroll behavior — not exported on CopilotChatView.
  const PinToSendScrollContainer: React.FC<
    React.HTMLAttributes<HTMLDivElement> & {
      scrollRef: React.MutableRefObject<HTMLElement | null>;
      contentRef: React.MutableRefObject<HTMLDivElement | null>;
      scrollToBottom: () => void;
      scrollToBottomButton?: SlotValue<
        React.FC<React.ButtonHTMLAttributes<HTMLButtonElement>>
      >;
      feather?: SlotValue<React.FC<React.HTMLAttributes<HTMLDivElement>>>;
      inputContainerHeight: number;
      isResizing: boolean;
      nonAutoScrollEl: HTMLElement | null;
      nonAutoScrollRefCallback: (el: HTMLElement | null) => void;
      showScrollButton: boolean;
    }
  > = ({
    children,
    scrollRef,
    contentRef,
    scrollToBottom,
    scrollToBottomButton,
    feather,
    inputContainerHeight,
    isResizing,
    nonAutoScrollEl,
    nonAutoScrollRefCallback,
    showScrollButton,
    className,
    ...props
  }) => {
    const spacerRef = useRef<HTMLDivElement>(null);

    usePinToSend({
      scrollRef,
      contentRef,
      spacerRef,
      topOffset: 16,
    });

    // The feather and scroll-to-bottom button live OUTSIDE the scroll
    // container. `position: absolute` children of an `overflow: auto` element
    // are positioned relative to the scroll *content*, which means they
    // scroll away with it. Placing them as siblings of the scroll container
    // (inside a `relative` wrapper) keeps them pinned to the viewport bottom.
    const BoundFeather = renderSlot(feather, CopilotChatView.Feather, {});

    return (
      <ScrollElementContext.Provider value={nonAutoScrollEl}>
        <div
          className={cn(
            "cpk:h-full cpk:max-h-full cpk:flex cpk:flex-col cpk:min-h-0 cpk:relative",
            className,
          )}
        >
          <div
            ref={nonAutoScrollRefCallback}
            className="cpk:flex-1 cpk:min-h-0 cpk:overflow-y-auto cpk:overflow-x-hidden"
            {...props}
          >
            <div
              ref={contentRef}
              className="cpk:px-4 cpk:@3xl:px-0 cpk:[div[data-sidebar-chat]_&]:px-8 cpk:[div[data-popup-chat]_&]:px-6"
            >
              {children}
            </div>
            <div
              ref={spacerRef}
              data-pin-to-send-spacer
              aria-hidden="true"
              style={{ height: 0, flex: "0 0 auto" }}
            />
          </div>
          {BoundFeather}
          {/* Scroll to bottom button */}
          {showScrollButton && !isResizing && (
            <div
              className="cpk:absolute cpk:inset-x-0 cpk:flex cpk:justify-center cpk:z-30 cpk:pointer-events-none"
              style={{
                bottom: `${inputContainerHeight + SCROLL_BUTTON_OFFSET}px`,
              }}
            >
              {renderSlot(
                scrollToBottomButton,
                CopilotChatView.ScrollToBottomButton,
                {
                  onClick: () => scrollToBottom(),
                },
              )}
            </div>
          )}
        </div>
      </ScrollElementContext.Provider>
    );
  };

  export const ScrollView: React.FC<
    React.HTMLAttributes<HTMLDivElement> & {
      autoScroll?: AutoScrollMode | boolean;
      scrollThreadId?: string;
      /**
       * Set by the view to a function that scrolls the conversation a page
       * up or down; with `pageKeysScrollTranscript`, CopilotChatView calls it
       * for Page Up / Page Down typed in the input. Filled in the default
       * `"pin-to-bottom"` mode.
       */
      pageScrollRef?: React.MutableRefObject<CopilotChatPageScroll | null>;
      scrollToBottomButton?: SlotValue<
        React.FC<React.ButtonHTMLAttributes<HTMLButtonElement>>
      >;
      feather?: SlotValue<React.FC<React.HTMLAttributes<HTMLDivElement>>>;
      inputContainerHeight?: number;
      isResizing?: boolean;
    }
  > = ({
    children,
    autoScroll = "pin-to-bottom",
    scrollThreadId,
    pageScrollRef,
    scrollToBottomButton,
    feather,
    inputContainerHeight = 0,
    isResizing = false,
    className,
    ...props
  }) => {
    const mode = normalizeAutoScroll(autoScroll);
    const [hasMounted, setHasMounted] = useState(false);
    // Plain refs for the "none" and "pin-to-send" paths. Do NOT use
    // useStickToBottom() here — its internal effects would attach scroll-following
    // behavior to these refs and fight pin-to-send. The "pin-to-bottom" path
    // gets its refs via <StickToBottom> below, scoped to that branch only.
    const scrollRef = useRef<HTMLElement | null>(null);
    const contentRef = useRef<HTMLDivElement | null>(null);
    const scrollToBottom = useCallback(() => {
      const el = scrollRef.current;
      if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    }, []);
    const [showScrollButton, setShowScrollButton] = useState(false);
    // Tracks the scroll container element for the non-autoScroll path so the
    // context value is reactive (element state, not a ref).
    const [nonAutoScrollEl, setNonAutoScrollEl] = useState<HTMLElement | null>(
      null,
    );

    // Callback ref that keeps scrollRef in sync with the DOM element while also
    // updating context state — eliminates the need for a useLayoutEffect.
    const nonAutoScrollRefCallback = useCallback(
      (el: HTMLElement | null) => {
        scrollRef.current = el;
        setNonAutoScrollEl(el);
      },
      // scrollRef is a stable ref object; safe to omit.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [],
    );

    useEffect(() => {
      setHasMounted(true);
    }, []);

    // Monitor scroll position for non-autoscroll mode
    useEffect(() => {
      if (mode === "pin-to-bottom") return; // Skip for autoscroll mode

      const scrollElement = nonAutoScrollEl;
      if (!scrollElement) return;
      const contentElement = contentRef.current;

      // The button shows while messages sit below the viewport. That is the
      // end of the messages, not the scroll height: in "pin-to-send" mode an
      // empty spacer under them lets a sent message reach the top, and
      // scrolling into it would only clear the screen.
      const checkScroll = () => {
        const hiddenBelow = contentElement
          ? contentElement.getBoundingClientRect().bottom -
            scrollElement.getBoundingClientRect().bottom
          : scrollElement.scrollHeight -
            scrollElement.scrollTop -
            scrollElement.clientHeight;
        setShowScrollButton(hiddenBelow >= 10);
      };

      checkScroll();
      scrollElement.addEventListener("scroll", checkScroll);

      // Also check when the viewport or the messages resize: a reply that
      // streams past the bottom needs the button before anyone scrolls.
      const resizeObserver = new ResizeObserver(checkScroll);
      resizeObserver.observe(scrollElement);
      if (contentElement) resizeObserver.observe(contentElement);

      return () => {
        scrollElement.removeEventListener("scroll", checkScroll);
        resizeObserver.disconnect();
      };
    }, [nonAutoScrollEl, mode]);

    if (!hasMounted) {
      return (
        <div className="cpk:h-full cpk:max-h-full cpk:flex cpk:flex-col cpk:min-h-0 cpk:overflow-y-auto cpk:overflow-x-hidden">
          <div className="cpk:px-4 cpk:@3xl:px-0 cpk:[div[data-sidebar-chat]_&]:px-8 cpk:[div[data-popup-chat]_&]:px-6">
            {children}
          </div>
        </div>
      );
    }

    if (mode === "none") {
      const BoundFeather = renderSlot(feather, CopilotChatView.Feather, {});

      return (
        // Provide the scroll element so CopilotChatMessageView can use it for
        // useVirtualizer. Element state (not a ref) keeps the context reactive.
        <ScrollElementContext.Provider value={nonAutoScrollEl}>
          <div
            ref={nonAutoScrollRefCallback}
            className={cn(
              "cpk:h-full cpk:max-h-full cpk:flex cpk:flex-col cpk:min-h-0 cpk:overflow-y-auto cpk:overflow-x-hidden cpk:relative",
              className,
            )}
            {...props}
          >
            <div
              ref={contentRef}
              className="cpk:px-4 cpk:@3xl:px-0 cpk:[div[data-sidebar-chat]_&]:px-8 cpk:[div[data-popup-chat]_&]:px-6"
            >
              {children}
            </div>

            {BoundFeather}

            {/* Scroll to bottom button for manual mode */}
            {showScrollButton && !isResizing && (
              <div
                className="cpk:absolute cpk:inset-x-0 cpk:flex cpk:justify-center cpk:z-30 cpk:pointer-events-none"
                style={{
                  bottom: `${inputContainerHeight + SCROLL_BUTTON_OFFSET}px`,
                }}
              >
                {renderSlot(
                  scrollToBottomButton,
                  CopilotChatView.ScrollToBottomButton,
                  {
                    onClick: () => scrollToBottom(),
                  },
                )}
              </div>
            )}
          </div>
        </ScrollElementContext.Provider>
      );
    }

    if (mode === "pin-to-send") {
      return (
        <PinToSendScrollContainer
          scrollRef={scrollRef}
          contentRef={contentRef}
          scrollToBottom={scrollToBottom}
          scrollToBottomButton={scrollToBottomButton}
          feather={feather}
          inputContainerHeight={inputContainerHeight}
          isResizing={isResizing}
          nonAutoScrollEl={nonAutoScrollEl}
          nonAutoScrollRefCallback={nonAutoScrollRefCallback}
          showScrollButton={showScrollButton}
          className={className}
          {...props}
        >
          {children}
        </PinToSendScrollContainer>
      );
    }

    // mode === "pin-to-bottom" (default)
    return (
      <StickToBottom
        className={cn(
          "cpk:flex-1 cpk:max-h-full cpk:flex cpk:flex-col cpk:min-h-0",
          className,
        )}
        resize="smooth"
        initial="smooth"
        {...props}
      >
        <ScrollContent
          scrollThreadId={scrollThreadId}
          pageScrollRef={pageScrollRef}
          scrollToBottomButton={scrollToBottomButton}
          feather={feather}
          inputContainerHeight={inputContainerHeight}
          isResizing={isResizing}
        >
          {children}
        </ScrollContent>
      </StickToBottom>
    );
  };

  /**
   * Scrolls the message list to the latest message. Shown while the user is
   * scrolled up; its accessible name is `labels.chatScrollToBottomLabel`.
   */
  export const ScrollToBottomButton: React.FC<
    React.ButtonHTMLAttributes<HTMLButtonElement>
  > = ({ className, ...props }) => {
    const config = useCopilotChatConfiguration();
    const labels = config?.labels ?? CopilotChatDefaultLabels;
    return (
      <Button
        data-testid="copilot-scroll-to-bottom"
        variant="outline"
        size="sm"
        className={twMerge(
          "cpk:rounded-full cpk:w-10 cpk:h-10 cpk:p-0 cpk:pointer-events-auto",
          "cpk:bg-white cpk:dark:bg-gray-900",
          "cpk:shadow-lg cpk:border cpk:border-gray-200 cpk:dark:border-gray-700",
          "cpk:hover:bg-gray-50 cpk:dark:hover:bg-gray-800",
          "cpk:flex cpk:items-center cpk:justify-center cpk:cursor-pointer",
          className,
        )}
        aria-label={labels.chatScrollToBottomLabel}
        {...props}
      >
        <ChevronDown className="cpk:w-4 cpk:h-4 cpk:text-gray-600 cpk:dark:text-white" />
      </Button>
    );
  };

  // Default renders an empty div — no visual, but the element is still in the
  // tree so a slot override of the form `scrollView={{ feather: "my-class" }}`
  // can apply classes (and any consumer with a full component override gets
  // the className/style forwarding they expect).
  export const Feather: React.FC<React.HTMLAttributes<HTMLDivElement>> = ({
    className,
    ...props
  }) => <div className={className} {...props} />;

  /**
   * Default indicator shown while a thread's history is being restored.
   * Renders a spinner plus visually hidden `labels.chatConnectingLabel` text
   * inside a `role="status"` region. Replace it via the `connectingIndicator`
   * slot.
   */
  export const ConnectingIndicator: React.FC<
    React.HTMLAttributes<HTMLDivElement>
  > = ({ className, ...props }) => {
    const config = useCopilotChatConfiguration();
    const labels = config?.labels ?? CopilotChatDefaultLabels;

    return (
      <div
        data-testid="copilot-connecting-indicator"
        role="status"
        className={cn("cpk:flex cpk:justify-center cpk:py-8", className)}
        {...props}
      >
        {/* The arc spins inside the SVG rather than the SVG element itself:
            Safari turns a spinning <svg> around a point slightly off its
            center, so the ring wobbles by about a pixel. */}
        <Loader2
          aria-hidden="true"
          className="cpk:size-6 cpk:text-muted-foreground cpk:*:origin-center cpk:*:animate-spin"
        />
        {/* Screen readers announce a status region's text content, not its
            aria-label, so the label is visually hidden text. */}
        <span className="cpk:sr-only">{labels.chatConnectingLabel}</span>
      </div>
    );
  };

  export const WelcomeMessage: React.FC<
    React.HTMLAttributes<HTMLDivElement>
  > = ({ className, ...props }) => {
    const config = useCopilotChatConfiguration();
    const labels = config?.labels ?? CopilotChatDefaultLabels;

    return (
      <h1
        className={cn(
          "cpk:text-xl cpk:sm:text-2xl cpk:font-medium cpk:text-foreground cpk:text-center",
          className,
        )}
        {...props}
      >
        {labels.welcomeMessageText}
      </h1>
    );
  };

  export const WelcomeScreen: React.FC<WelcomeScreenProps> = ({
    welcomeMessage,
    input,
    suggestionView,
    className,
    children,
    ...props
  }) => {
    // Render the welcomeMessage slot internally
    const BoundWelcomeMessage = renderSlot(
      welcomeMessage,
      CopilotChatView.WelcomeMessage,
      {},
    );

    if (children) {
      return (
        <div data-copilotkit style={{ display: "contents" }}>
          {children({
            welcomeMessage: BoundWelcomeMessage,
            input,
            suggestionView,
            className,
            ...props,
          })}
        </div>
      );
    }

    return (
      <div
        data-testid="copilot-welcome-screen"
        className={cn(
          "cpk:flex-1 cpk:flex cpk:flex-col cpk:items-center cpk:justify-center cpk:px-4",
          className,
        )}
        {...props}
      >
        <div className="cpk:w-full cpk:max-w-3xl cpk:flex cpk:flex-col cpk:items-center">
          {/* Welcome message */}
          <div className="cpk:mb-6">{BoundWelcomeMessage}</div>

          {/* Input */}
          <div className="cpk:w-full">{input}</div>

          {/* Suggestions */}
          <div className="cpk:mt-4 cpk:flex cpk:justify-center">
            {suggestionView}
          </div>
        </div>
      </div>
    );
  };
}

export default CopilotChatView;
