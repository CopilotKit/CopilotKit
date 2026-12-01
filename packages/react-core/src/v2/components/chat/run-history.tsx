import React, { createContext, useContext, useEffect, useState } from "react";
import type { IntelligenceRunHistory } from "@copilotkit/core";
import {
  useCopilotChatConfiguration,
  CopilotChatDefaultLabels,
} from "../../providers/CopilotChatConfigurationProvider";
import { ScrollElementContext } from "./scroll-element-context";

export const RunHistoryContext = createContext<{
  history: IntelligenceRunHistory;
  snapshot: ReturnType<IntelligenceRunHistory["getSnapshot"]>;
} | null>(null);

/** Fetch earlier runs as the reader scrolls up. The button also works with a keyboard or a page shorter than the viewport. */
export function EarlierMessages() {
  const page = useContext(RunHistoryContext);
  const scrollElement = useContext(ScrollElementContext);
  const labels =
    useCopilotChatConfiguration()?.labels ?? CopilotChatDefaultLabels;
  const [failed, setFailed] = useState(false);
  const button = React.useRef<HTMLButtonElement | null>(null);
  const focusStart = React.useRef(false);
  const bindButton = React.useCallback((node: HTMLButtonElement | null) => {
    if (!node) focusStart.current = button.current?.matches(":focus") ?? false;
    button.current = node;
  }, []);
  const bindStart = React.useCallback((node: HTMLSpanElement | null) => {
    if (node && focusStart.current) {
      focusStart.current = false;
      node.focus({ preventScroll: true });
    }
  }, []);
  const history = page?.history;
  const hasOlder = page?.snapshot.hasOlder;
  const loading = page?.snapshot.loadingOlder;
  const load = React.useCallback(() => {
    const snapshot = history?.getSnapshot();
    if (!history || !snapshot?.hasOlder || snapshot.loadingOlder) return;
    setFailed(false);
    history.loadOlder().catch(() => setFailed(true));
  }, [history]);

  useEffect(() => {
    if (!hasOlder || failed || !scrollElement) return;
    let lastTop = scrollElement.scrollTop;
    const onScroll = () => {
      const top = scrollElement.scrollTop;
      if (top < lastTop && top < scrollElement.clientHeight / 2) load();
      lastTop = top;
    };
    scrollElement.addEventListener("scroll", onScroll, { passive: true });
    return () => scrollElement.removeEventListener("scroll", onScroll);
  }, [hasOlder, failed, scrollElement, load]);

  // Keep the header height stable when the final page replaces the button,
  // so the reader's anchored row stays in the same place.
  if (!page || (!hasOlder && !page.snapshot.olderMessages.length)) return null;
  return (
    <div className="cpk:h-10 cpk:flex cpk:items-center cpk:justify-center cpk:text-sm cpk:text-muted-foreground">
      {hasOlder ? (
        <button
          type="button"
          onClick={load}
          ref={bindButton}
          aria-disabled={loading || undefined}
          className="cpk:px-3 cpk:py-1 cpk:rounded-md cpk:hover:bg-muted cpk:focus-visible:outline-2"
        >
          {failed
            ? labels.chatRetryEarlierMessagesLabel
            : loading
              ? labels.chatLoadingEarlierMessagesLabel
              : labels.chatLoadEarlierMessagesLabel}
        </button>
      ) : (
        <span ref={bindStart} tabIndex={-1}>
          {labels.chatStartOfConversationLabel}
        </span>
      )}
    </div>
  );
}

type AnchorProps = {
  element: HTMLElement | null;
  messages: readonly unknown[];
};
type Anchor = { key: string; top: number };

/** WebKit can measure newly mounted rows after TanStack restores its estimated offset. */
class PageAnchor extends React.Component<AnchorProps> {
  private cancel?: () => void;

  getSnapshotBeforeUpdate(previous: AnchorProps): Anchor | null {
    const { element, messages } = this.props;
    if (
      !element ||
      previous.element !== element ||
      messages === previous.messages ||
      !messages.length
    )
      return null;
    const viewport = element.getBoundingClientRect();
    for (const row of element.querySelectorAll<HTMLElement>(
      "[data-scroll-anchor]",
    )) {
      const bounds = row.getBoundingClientRect();
      if (bounds.bottom > viewport.top && bounds.top < viewport.bottom) {
        return {
          key: row.dataset.scrollAnchor!,
          top: bounds.top - viewport.top,
        };
      }
    }
    return null;
  }

  componentDidUpdate(
    _previous: AnchorProps,
    _state: unknown,
    anchor: Anchor | null,
  ) {
    const { element } = this.props;
    if (!anchor || !element) return;
    this.cancel?.();
    let frame = 0;
    let stable = 0;
    let attempts = 0;
    const cancel = () => {
      cancelAnimationFrame(frame);
      for (const event of ["wheel", "touchstart", "keydown", "pointerdown"])
        element.removeEventListener(event, cancel);
      this.cancel = undefined;
    };
    const restore = () => {
      const row = element.querySelector<HTMLElement>(
        `[data-scroll-anchor="${CSS.escape(anchor.key)}"]`,
      );
      if (row) {
        const delta =
          row.getBoundingClientRect().top -
          element.getBoundingClientRect().top -
          anchor.top;
        if (Math.abs(delta) > 1) element.scrollTop += delta;
        stable = Math.abs(delta) <= 1 ? stable + 1 : 0;
      }
      if (++attempts < 20 && stable < 3) frame = requestAnimationFrame(restore);
      else cancel();
    };
    this.cancel = cancel;
    for (const event of ["wheel", "touchstart", "keydown", "pointerdown"])
      element.addEventListener(event, cancel, { passive: true });
    restore();
  }

  componentWillUnmount() {
    this.cancel?.();
  }
  render() {
    return null;
  }
}

export function RestorePageAnchor() {
  const page = useContext(RunHistoryContext);
  const element = useContext(ScrollElementContext);
  return page ? (
    <PageAnchor element={element} messages={page.snapshot.olderMessages} />
  ) : null;
}
