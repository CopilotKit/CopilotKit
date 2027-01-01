import { render } from "@testing-library/svelte";
import { describe, expect, it } from "vitest";
import type { Message } from "@ag-ui/core";
import CopilotChatMessageView from "../../components/chat/CopilotChatMessageView.svelte";

const messages: Message[] = [{ id: "user-1", role: "user", content: "hello" }];

describe("CopilotChatMessageView layout", () => {
  it("constrains messages to a centered max-w-3xl column with side padding", () => {
    const view = render(CopilotChatMessageView, { props: { messages } });

    const inner = view.container.querySelector(
      ".copilotkit-message-list-inner",
    );
    expect(inner).not.toBeNull();
    expect(inner?.className).toContain("max-w-3xl");
    expect(inner?.className).toContain("mx-auto");
    expect(inner?.className).toContain("w-full");

    const padded = view.container.querySelector(
      ".copilotkit-message-list-padding",
    );
    expect(padded?.className).toContain("px-4");

    // Every message row lives inside the centered column.
    expect(inner?.querySelectorAll("[data-message-id]").length).toBe(1);
    view.unmount();
  });
});
