import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import type { AssistantMessage } from "@ag-ui/core";
import { CopilotChatAssistantMessage } from "../CopilotChatAssistantMessage";
import {
  FallbackRatingsContext,
  useFallbackRatingsState,
} from "../message-feedback";
import { CopilotChatConfigurationProvider } from "../../../providers/CopilotChatConfigurationProvider";
import { CopilotKitProvider } from "../../../providers/CopilotKitProvider";

const TEST_THREAD_ID = "test-thread";

const renderWithProvider = (component: React.ReactElement) => {
  return render(
    <CopilotKitProvider>
      <CopilotChatConfigurationProvider threadId={TEST_THREAD_ID}>
        {component}
      </CopilotChatConfigurationProvider>
    </CopilotKitProvider>,
  );
};

describe("CopilotChatAssistantMessage thumbs callbacks (#3457)", () => {
  const message: AssistantMessage = {
    id: "msg-1",
    role: "assistant",
    content: "Hello from the assistant",
  };

  it("onThumbsUp receives AssistantMessage, not SyntheticEvent", () => {
    const onThumbsUp = vi.fn();

    renderWithProvider(
      <CopilotChatAssistantMessage message={message} onThumbsUp={onThumbsUp} />,
    );

    const thumbsUpButton = screen.getByRole("button", {
      name: /good response/i,
    });
    fireEvent.click(thumbsUpButton);

    expect(onThumbsUp).toHaveBeenCalledTimes(1);
    const arg = onThumbsUp.mock.calls[0][0];
    // Should receive AssistantMessage
    expect(arg).toHaveProperty("id", "msg-1");
    expect(arg).toHaveProperty("role", "assistant");
    expect(arg).toHaveProperty("content", "Hello from the assistant");
    // Should NOT receive a SyntheticEvent (which has nativeEvent, target, etc.)
    expect(arg).not.toHaveProperty("nativeEvent");
  });

  it("onThumbsDown receives AssistantMessage, not SyntheticEvent", () => {
    const onThumbsDown = vi.fn();

    renderWithProvider(
      <CopilotChatAssistantMessage
        message={message}
        onThumbsDown={onThumbsDown}
      />,
    );

    const thumbsDownButton = screen.getByRole("button", {
      name: /bad response/i,
    });
    fireEvent.click(thumbsDownButton);

    expect(onThumbsDown).toHaveBeenCalledTimes(1);
    const arg = onThumbsDown.mock.calls[0][0];
    expect(arg).toHaveProperty("id", "msg-1");
    expect(arg).toHaveProperty("role", "assistant");
    expect(arg).toHaveProperty("content", "Hello from the assistant");
    expect(arg).not.toHaveProperty("nativeEvent");
  });
});

// The lucide icon fills when its thumb is pressed.
const fillOf = (button: HTMLElement) =>
  button.querySelector("svg")?.getAttribute("fill");

describe("CopilotChatAssistantMessage thumbs selection without Automatic Learning", () => {
  const message: AssistantMessage = {
    id: "msg-2",
    role: "assistant",
    content: "Selection state check",
  };

  const thumbsUp = () => screen.getByTestId("copilot-thumbs-up-button");
  const thumbsDown = () => screen.getByTestId("copilot-thumbs-down-button");

  it("marks the clicked thumb pressed and fills its icon when only onThumbsUp is passed", () => {
    const onThumbsUp = vi.fn();
    renderWithProvider(
      <CopilotChatAssistantMessage message={message} onThumbsUp={onThumbsUp} />,
    );

    expect(thumbsUp().getAttribute("aria-pressed")).toBe("false");
    expect(fillOf(thumbsUp())).toBe("none");

    fireEvent.click(thumbsUp());

    expect(onThumbsUp).toHaveBeenCalledTimes(1);
    expect(thumbsUp().getAttribute("aria-pressed")).toBe("true");
    expect(fillOf(thumbsUp())).toBe("currentColor");
  });

  it("clicking the selected thumb clears it without calling onThumbsUp again", () => {
    const onThumbsUp = vi.fn();
    renderWithProvider(
      <CopilotChatAssistantMessage message={message} onThumbsUp={onThumbsUp} />,
    );

    fireEvent.click(thumbsUp());
    fireEvent.click(thumbsUp());

    expect(onThumbsUp).toHaveBeenCalledTimes(1);
    expect(thumbsUp().getAttribute("aria-pressed")).toBe("false");
    expect(fillOf(thumbsUp())).toBe("none");
  });

  it("switches the selection from up to down when both callbacks are passed", () => {
    const onThumbsUp = vi.fn();
    const onThumbsDown = vi.fn();
    renderWithProvider(
      <CopilotChatAssistantMessage
        message={message}
        onThumbsUp={onThumbsUp}
        onThumbsDown={onThumbsDown}
      />,
    );

    fireEvent.click(thumbsUp());
    fireEvent.click(thumbsDown());

    expect(onThumbsUp).toHaveBeenCalledTimes(1);
    expect(onThumbsDown).toHaveBeenCalledTimes(1);
    expect(thumbsUp().getAttribute("aria-pressed")).toBe("false");
    expect(fillOf(thumbsUp())).toBe("none");
    expect(thumbsDown().getAttribute("aria-pressed")).toBe("true");
    expect(fillOf(thumbsDown())).toBe("currentColor");
  });

  it("tracks a thumbs-down selection when only onThumbsDown is passed", () => {
    const onThumbsDown = vi.fn();
    renderWithProvider(
      <CopilotChatAssistantMessage
        message={message}
        onThumbsDown={onThumbsDown}
      />,
    );

    fireEvent.click(thumbsDown());

    expect(onThumbsDown).toHaveBeenCalledTimes(1);
    expect(thumbsDown().getAttribute("aria-pressed")).toBe("true");
    expect(fillOf(thumbsDown())).toBe("currentColor");
  });

  it("leaves aria-pressed off a thumb that has no handler", () => {
    renderWithProvider(
      <CopilotChatAssistantMessage message={message} onThumbsUp={vi.fn()} />,
    );

    expect(thumbsUp().hasAttribute("aria-pressed")).toBe(true);
    expect(screen.queryByTestId("copilot-thumbs-down-button")).toBeNull();
  });
});

describe("CopilotChatAssistantMessage thumbs selection across virtualized row remounts", () => {
  const message: AssistantMessage = {
    id: "msg-remount",
    role: "assistant",
    content: "Remount check",
  };

  const thumbsUp = () => screen.getByTestId("copilot-thumbs-up-button");
  const thumbsDown = () => screen.getByTestId("copilot-thumbs-down-button");

  // Stands in for the message view, which owns the fallback selections and
  // outlives the rows that virtualization mounts and unmounts.
  const MessageView = ({ rowMounted }: { rowMounted: boolean }) => {
    const fallbackRatings = useFallbackRatingsState();
    return (
      <FallbackRatingsContext.Provider value={fallbackRatings}>
        {rowMounted && (
          <CopilotChatAssistantMessage
            message={message}
            onThumbsUp={vi.fn()}
            onThumbsDown={vi.fn()}
          />
        )}
      </FallbackRatingsContext.Provider>
    );
  };

  const tree = (rowMounted: boolean) => (
    <CopilotKitProvider>
      <CopilotChatConfigurationProvider threadId={TEST_THREAD_ID}>
        <MessageView rowMounted={rowMounted} />
      </CopilotChatConfigurationProvider>
    </CopilotKitProvider>
  );

  it("keeps the thumbs-up selection when the row remounts", () => {
    const { rerender } = render(tree(true));
    fireEvent.click(thumbsUp());
    expect(thumbsUp().getAttribute("aria-pressed")).toBe("true");

    rerender(tree(false));
    expect(screen.queryByTestId("copilot-thumbs-up-button")).toBeNull();

    rerender(tree(true));
    expect(thumbsUp().getAttribute("aria-pressed")).toBe("true");
    expect(fillOf(thumbsUp())).toBe("currentColor");
    expect(thumbsDown().getAttribute("aria-pressed")).toBe("false");
  });

  it("keeps the thumbs-down selection when the row remounts", () => {
    const { rerender } = render(tree(true));
    fireEvent.click(thumbsDown());

    rerender(tree(false));
    rerender(tree(true));

    expect(thumbsDown().getAttribute("aria-pressed")).toBe("true");
    expect(fillOf(thumbsDown())).toBe("currentColor");
    expect(thumbsUp().getAttribute("aria-pressed")).toBe("false");
  });

  it("keeps a cleared selection cleared after the row remounts", () => {
    const { rerender } = render(tree(true));
    fireEvent.click(thumbsUp());
    fireEvent.click(thumbsUp());

    rerender(tree(false));
    rerender(tree(true));

    expect(thumbsUp().getAttribute("aria-pressed")).toBe("false");
    expect(fillOf(thumbsUp())).toBe("none");
  });
});
