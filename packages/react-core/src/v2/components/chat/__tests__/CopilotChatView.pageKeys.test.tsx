import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, fireEvent, waitFor, act } from "@testing-library/react";
import React from "react";
import { CopilotKitProvider } from "../../../providers/CopilotKitProvider";
import { CopilotChatConfigurationProvider } from "../../../providers/CopilotChatConfigurationProvider";
import { CopilotChatView } from "../CopilotChatView";

/**
 * With `pageKeysScrollTranscript`, Page Up / Page Down typed in the chat input
 * scroll the conversation by a browser page (87.5% of the view), as in other
 * chat apps. Other keys, and page keys with a modifier or while an input
 * method composes, stay with the input. Without it, the page keys stay with
 * the input.
 */

const messages = [
  { id: "1", role: "user" as const, content: "Hello" },
  { id: "2", role: "assistant" as const, content: "Hi there!" },
];

const scrollBy = vi.fn();
let reducedMotion = false;
const originalScrollBy = HTMLElement.prototype.scrollBy;
const originalMatchMedia = window.matchMedia;
const originalResizeObserver = global.ResizeObserver;
const clientHeight = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "clientHeight",
);

beforeEach(() => {
  scrollBy.mockReset();
  reducedMotion = false;
  HTMLElement.prototype.scrollTo = vi.fn();
  HTMLElement.prototype.scrollBy =
    scrollBy as typeof HTMLElement.prototype.scrollBy;
  // A visible view, 800 px high.
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get: () => 800,
  });
  window.matchMedia = ((query: string) => ({
    matches: query.includes("prefers-reduced-motion") && reducedMotion,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  HTMLElement.prototype.scrollBy = originalScrollBy;
  if (clientHeight)
    Object.defineProperty(HTMLElement.prototype, "clientHeight", clientHeight);
  window.matchMedia = originalMatchMedia;
  global.ResizeObserver = originalResizeObserver;
});

function chat(pageKeysScrollTranscript?: boolean) {
  return (
    <CopilotKitProvider>
      <CopilotChatConfigurationProvider threadId="test-thread">
        <CopilotChatView
          messages={messages}
          pageKeysScrollTranscript={pageKeysScrollTranscript}
        />
      </CopilotChatConfigurationProvider>
    </CopilotKitProvider>
  );
}

async function renderChat(pageKeysScrollTranscript?: boolean) {
  const screen = render(chat(pageKeysScrollTranscript));
  await screen.findByTestId("copilot-message-list");
  const input = screen.getByRole("textbox");
  return { screen, input };
}

/** Presses a key in the input; returns whether the default action still runs. */
function press(input: HTMLElement, init: KeyboardEventInit) {
  return fireEvent.keyDown(input, init);
}

/** Waits until the scroll view handles the page keys typed in the input. */
async function waitForPageKeys(input: HTMLElement) {
  await waitFor(() => {
    scrollBy.mockClear();
    press(input, { key: "PageDown" });
    expect(scrollBy).toHaveBeenCalled();
  });
  scrollBy.mockClear();
}

describe("CopilotChatView page keys in the input", () => {
  it("scrolls the conversation up and down by a browser page", async () => {
    const { input } = await renderChat(true);

    await waitFor(() => {
      scrollBy.mockClear();
      expect(press(input, { key: "PageUp" })).toBe(false);
      expect(scrollBy).toHaveBeenCalledWith({ top: -700, behavior: "smooth" });
    });

    scrollBy.mockClear();
    expect(press(input, { key: "PageDown" })).toBe(false);
    expect(scrollBy).toHaveBeenCalledWith({ top: 700, behavior: "smooth" });
  });

  it("scrolls at once when the reader asks for reduced motion", async () => {
    reducedMotion = true;
    const { input } = await renderChat(true);

    await waitFor(() => {
      scrollBy.mockClear();
      press(input, { key: "PageDown" });
      expect(scrollBy).toHaveBeenCalledWith({ top: 700, behavior: "instant" });
    });
  });

  it("leaves other keys, modified page keys and composition to the input", async () => {
    const { input } = await renderChat(true);
    await waitForPageKeys(input);

    expect(press(input, { key: "ArrowUp" })).toBe(true);
    expect(press(input, { key: "PageUp", shiftKey: true })).toBe(true);
    expect(press(input, { key: "PageDown", ctrlKey: true })).toBe(true);
    expect(press(input, { key: "PageUp", isComposing: true })).toBe(true);
    expect(scrollBy).not.toHaveBeenCalled();
  });

  it("leaves the page keys to the input unless pageKeysScrollTranscript is set", async () => {
    const { screen, input } = await renderChat();
    expect(press(input, { key: "PageUp" })).toBe(true);

    // Set, the same view scrolls on them...
    screen.rerender(chat(true));
    await waitForPageKeys(input);

    // ...and unset again, they keep their browser behavior.
    screen.rerender(chat());
    expect(press(input, { key: "PageUp" })).toBe(true);
    expect(press(input, { key: "PageDown" })).toBe(true);
    expect(scrollBy).not.toHaveBeenCalled();
  });

  it("leaves the bottom on Page Up, so a streaming reply does not pull the view back down", async () => {
    const observers: Array<{ cb: ResizeObserverCallback; target: Element }> =
      [];
    global.ResizeObserver = class {
      constructor(private cb: ResizeObserverCallback) {}
      observe(target: Element) {
        observers.push({ cb: this.cb, target });
      }
      unobserve() {}
      disconnect() {}
    };
    const { screen, input } = await renderChat(true);
    await waitForPageKeys(input);

    // StickToBottom.Content: the scroll element around the content element
    // that the pin observes.
    const contentEl = screen.getByTestId("copilot-scroll-content")
      .parentElement!.parentElement!;
    const scrollEl = contentEl.parentElement!;
    const contentResized = (height: number) =>
      act(() => {
        for (const { cb, target } of observers) {
          if (target !== contentEl) continue;
          cb(
            [
              {
                target,
                contentRect: { height } as DOMRectReadOnly,
              } as unknown as ResizeObserverEntry,
            ],
            {} as ResizeObserver,
          );
        }
      });

    // A 5000 px transcript in the 800 px view, at its end (the pin's target
    // is scrollHeight - 1 - clientHeight).
    let scrollHeight = 5000;
    let scrollTop = 4199;
    Object.defineProperty(scrollEl, "scrollHeight", {
      configurable: true,
      get: () => scrollHeight,
    });
    Object.defineProperty(scrollEl, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });
    scrollBy.mockImplementation((options: ScrollToOptions) => {
      scrollTop += options.top ?? 0;
    });
    contentResized(4000);

    expect(press(input, { key: "PageUp" })).toBe(false);
    expect(scrollTop).toBe(3499);

    // The reply streams on: the content grows by 100 px. While the view is
    // pinned, the pin follows it to the new end on the next frames. During a
    // stream it takes the page scroll's own scroll events for the resize and
    // ignores them, so only leaving the pin on Page Up keeps the view here.
    scrollHeight = 5100;
    contentResized(4100);
    for (let frame = 0; frame < 10; frame++) {
      await act(() => new Promise(requestAnimationFrame));
    }

    expect(scrollTop).toBe(3499);
  });
});
