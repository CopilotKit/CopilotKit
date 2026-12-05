import React from "react";
import { act, cleanup } from "@testing-library/react";
import type { Message } from "@ag-ui/core";
import { renderWithCopilotKit } from "../../../__tests__/utils/test-helpers";
import { CopilotChatMessageView } from "../CopilotChatMessageView";

/**
 * New rows fade in once, by message id: a row none of whose messages the list
 * has shown before. Rows of a conversation being opened, rows that mount
 * again, and re-renders never fade, and reduced motion turns fades off.
 */

function message(id: string): Message {
  return { id, role: "user", content: id } as Message;
}

let setMessages: ((messages: Message[]) => void) | null = null;

function Harness({ initialMessages }: { initialMessages: Message[] }) {
  const [messages, updateMessages] = React.useState(initialMessages);
  setMessages = updateMessages;
  return <CopilotChatMessageView messages={messages} />;
}

const animate = vi.fn();
let reducedMotion = false;
const originalAnimate = Element.prototype.animate;
const originalMatchMedia = window.matchMedia;

beforeEach(() => {
  animate.mockClear();
  reducedMotion = false;
  Element.prototype.animate = animate as unknown as Element["animate"];
  window.matchMedia = ((query: string) => ({
    matches: query.includes("prefers-reduced-motion") && reducedMotion,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  cleanup();
  setMessages = null;
  Element.prototype.animate = originalAnimate;
  window.matchMedia = originalMatchMedia;
});

/** The row keys of the elements a fade was started on. */
const fadedRows = () =>
  animate.mock.contexts.map(
    (element) => (element as HTMLElement).dataset.scrollAnchor,
  );

describe("CopilotChatMessageView row fades", () => {
  it("does not fade the rows of a conversation as it opens", () => {
    renderWithCopilotKit({
      children: <Harness initialMessages={[message("a"), message("b")]} />,
    });
    expect(animate).not.toHaveBeenCalled();
  });

  it("fades a new message's row in once", () => {
    renderWithCopilotKit({
      children: <Harness initialMessages={[message("a")]} />,
    });

    act(() => setMessages!([message("a"), message("b")]));
    expect(fadedRows()).toEqual(["copilotkit-message:b"]);

    // Re-rendering, or another message arriving, does not fade it again.
    act(() => setMessages!([message("a"), message("b")]));
    act(() => setMessages!([message("a"), message("b"), message("c")]));
    expect(fadedRows()).toEqual([
      "copilotkit-message:b",
      "copilotkit-message:c",
    ]);
  });

  it("does not fade the rows of another conversation switched to", () => {
    renderWithCopilotKit({
      children: <Harness initialMessages={[message("a")]} />,
    });

    act(() => setMessages!([message("x"), message("y")]));

    expect(animate).not.toHaveBeenCalled();
  });

  it("does not fade when the reader asks for reduced motion", () => {
    reducedMotion = true;
    renderWithCopilotKit({
      children: <Harness initialMessages={[message("a")]} />,
    });

    act(() => setMessages!([message("a"), message("b")]));

    expect(animate).not.toHaveBeenCalled();
  });
});
