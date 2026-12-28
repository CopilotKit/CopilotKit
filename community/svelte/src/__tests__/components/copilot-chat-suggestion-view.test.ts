import { render } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import CopilotChatSuggestionView from "../../components/chat/CopilotChatSuggestionView.svelte";

describe("CopilotChatSuggestionView", () => {
  it("renders suggestions with duplicate messages", () => {
    const view = render(CopilotChatSuggestionView, {
      props: {
        suggestions: [
          { title: "First", message: "Same message", isLoading: false },
          { title: "Second", message: "Same message", isLoading: false },
        ],
        onSelectSuggestion: vi.fn(),
      },
    });

    const buttons = view.getAllByRole("button");
    expect(buttons).toHaveLength(2);
    // Pills show the short `title`, not the (possibly identical) `message`.
    expect(buttons.map((button) => button.textContent?.trim())).toEqual([
      "First",
      "Second",
    ]);
  });
});
