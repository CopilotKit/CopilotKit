import React from "react";

/**
 * True while the pin-to-bottom behaviour is actively following the bottom of
 * the thread — i.e. `use-stick-to-bottom` will animate the scroll position to
 * the bottom the next time the content grows.
 *
 * Only CopilotChatView's pin-to-bottom branch provides this. The other scroll
 * modes leave it `false`, which is correct: nothing else writes the scroll
 * position on its own, so no one is competing with the virtualizer.
 *
 * Why this exists: the virtualizer and `use-stick-to-bottom` both write
 * `scrollTop` on the same element. The virtualizer writes it to compensate
 * when a row above the viewport turns out taller than its estimate, so that
 * what the reader is looking at does not shift. That compensation is essential
 * while the reader is scrolled up — and pointless while pinned to the bottom,
 * because the pin is about to move the scroll position anyway. Worse than
 * pointless: the compensation changes the virtual container's height, the pin
 * reads that as content growth and animates, the animation brings unmeasured
 * rows into view, they measure, and the two keep shoving each other.
 *
 * Consumed by CopilotChatMessageView to stand the virtualizer down while the
 * pin owns the scroll position.
 */
export const ScrollPinnedContext = React.createContext<boolean>(false);

/**
 * What the pin-to-bottom scroll view tells the message list as it is now,
 * rather than as of the last render.
 */
export interface ScrollPinnedReader {
  /**
   * Whether the view is stuck to the bottom now. The pin is released
   * synchronously (a wheel-up), and rows measured before the next render must
   * already be handled as unpinned.
   */
  isPinned: () => boolean;
  /**
   * Tells `use-stick-to-bottom` a scroll position the list wrote itself, the
   * way it marks its own writes, so it is not taken for the user scrolling.
   */
  markOwnScroll: (scrollTop: number) => void;
}

/**
 * Provided by CopilotChatView's pin-to-bottom branch. `null` elsewhere: the
 * list then reads `ScrollPinnedContext`, and nothing else needs to hear about
 * its own scroll writes.
 */
export const ScrollPinnedReaderContext =
  React.createContext<ScrollPinnedReader | null>(null);
