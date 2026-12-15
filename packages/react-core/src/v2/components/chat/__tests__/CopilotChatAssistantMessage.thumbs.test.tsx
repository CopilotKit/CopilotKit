import React from "react";
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import type { AssistantMessage } from "@ag-ui/core";
import { CopilotChatAssistantMessage } from "../CopilotChatAssistantMessage";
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

  it("shows app-managed selections without enabling Learning feedback", () => {
    const onThumbsUp = vi.fn();
    const onThumbsDown = vi.fn();
    const otherMessage = { ...message, id: "msg-2", content: "Another reply" };
    const Wrapper = ({ children }: { children: React.ReactNode }) => (
      <CopilotKitProvider>
        <CopilotChatConfigurationProvider threadId={TEST_THREAD_ID}>
          {children}
        </CopilotChatConfigurationProvider>
      </CopilotKitProvider>
    );
    const replies = (updatedMessage = message) => (
      <>
        <CopilotChatAssistantMessage
          message={updatedMessage}
          onThumbsUp={onThumbsUp}
          onThumbsDown={onThumbsDown}
        />
        <CopilotChatAssistantMessage
          message={otherMessage}
          onThumbsUp={onThumbsUp}
          onThumbsDown={onThumbsDown}
        />
      </>
    );
    const { rerender } = render(replies(), { wrapper: Wrapper });
    const [up, otherUp] = screen.getAllByRole("button", {
      name: /good response/i,
    });
    const [down, otherDown] = screen.getAllByRole("button", {
      name: /bad response/i,
    });
    expect(up.getAttribute("aria-pressed")).toBe("false");
    expect(down.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(up);
    expect(up.getAttribute("aria-pressed")).toBe("true");
    expect(onThumbsUp).toHaveBeenCalledWith(message);
    rerender(replies({ ...message, content: "Updated from the assistant" }));
    expect(up.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(down);
    fireEvent.click(down);
    expect(up.getAttribute("aria-pressed")).toBe("false");
    expect(down.getAttribute("aria-pressed")).toBe("true");
    expect(otherUp.getAttribute("aria-pressed")).toBe("false");
    expect(otherDown.getAttribute("aria-pressed")).toBe("false");
    expect(onThumbsDown).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
