import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, fireEvent, waitFor } from "@testing-library/react";
import React from "react";
import { CopilotKitProvider } from "../../../providers/CopilotKitProvider";
import { CopilotChatConfigurationProvider } from "../../../providers/CopilotChatConfigurationProvider";
import { CopilotChatView } from "../CopilotChatView";

/**
 * Page Up / Page Down typed in the chat input scroll the conversation by a
 * browser page (87.5% of the view), as in other chat apps. Other keys, and
 * page keys with a modifier or while an input method composes, stay with the
 * input.
 */

const messages = [
  { id: "1", role: "user" as const, content: "Hello" },
  { id: "2", role: "assistant" as const, content: "Hi there!" },
];

const scrollBy = vi.fn();
let reducedMotion = false;
const originalScrollBy = HTMLElement.prototype.scrollBy;
const originalMatchMedia = window.matchMedia;
const clientHeight = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "clientHeight",
);

beforeEach(() => {
  scrollBy.mockClear();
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
});

async function renderChat() {
  const screen = render(
    <CopilotKitProvider>
      <CopilotChatConfigurationProvider threadId="test-thread">
        <CopilotChatView messages={messages} />
      </CopilotChatConfigurationProvider>
    </CopilotKitProvider>,
  );
  await screen.findByTestId("copilot-message-list");
  const input = screen.getByRole("textbox");
  return { screen, input };
}

/** Presses a key in the input; returns whether the default action still runs. */
function press(input: HTMLElement, init: KeyboardEventInit) {
  return fireEvent.keyDown(input, init);
}

describe("CopilotChatView page keys in the input", () => {
  it("scrolls the conversation up and down by a browser page", async () => {
    const { input } = await renderChat();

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
    const { input } = await renderChat();

    await waitFor(() => {
      scrollBy.mockClear();
      press(input, { key: "PageDown" });
      expect(scrollBy).toHaveBeenCalledWith({ top: 700, behavior: "instant" });
    });
  });

  it("leaves other keys, modified page keys and composition to the input", async () => {
    const { input } = await renderChat();
    // Wait until the scroll view has registered its handler.
    await waitFor(() => {
      scrollBy.mockClear();
      press(input, { key: "PageDown" });
      expect(scrollBy).toHaveBeenCalled();
    });
    scrollBy.mockClear();

    expect(press(input, { key: "ArrowUp" })).toBe(true);
    expect(press(input, { key: "PageUp", shiftKey: true })).toBe(true);
    expect(press(input, { key: "PageDown", ctrlKey: true })).toBe(true);
    expect(press(input, { key: "PageUp", isComposing: true })).toBe(true);
    expect(scrollBy).not.toHaveBeenCalled();
  });
});
