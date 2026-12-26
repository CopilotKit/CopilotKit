import { render } from "@testing-library/svelte";
import { describe, expect, it } from "vitest";
import type { UserMessage } from "@ag-ui/core";
import CopilotChatUserMessage from "../../components/chat/CopilotChatUserMessage.svelte";

const imageMessage: UserMessage = {
  id: "user-image",
  role: "user",
  content: [
    { type: "text", text: "What is in this image?" },
    {
      type: "image",
      source: { type: "data", value: "aGVsbG8=", mimeType: "image/png" },
      metadata: { filename: "photo.png" },
    },
  ],
};

const documentMessage: UserMessage = {
  id: "user-doc",
  role: "user",
  content: [
    { type: "text", text: "Summarize this" },
    {
      type: "document",
      source: { type: "data", value: "aGVsbG8=", mimeType: "application/pdf" },
      metadata: { filename: "report.pdf" },
    },
  ],
};

describe("CopilotChatUserMessage attachments", () => {
  it("renders image parts sent with the message", () => {
    const view = render(CopilotChatUserMessage, {
      props: { message: imageMessage },
    });

    const image = view.getByTestId(
      "copilot-user-message-image",
    ) as HTMLImageElement;
    expect(image.getAttribute("src")).toContain(
      "data:image/png;base64,aGVsbG8=",
    );
    expect(image.getAttribute("alt")).toBe("photo.png");
    // The text part still renders as the bubble content.
    expect(view.container.textContent).toContain("What is in this image?");
    view.unmount();
  });

  it("renders document parts sent with the message", () => {
    const view = render(CopilotChatUserMessage, {
      props: { message: documentMessage },
    });

    const document = view.getByTestId("copilot-user-message-document");
    expect(document.textContent).toContain("PDF");
    expect(document.textContent).toContain("report.pdf");
    view.unmount();
  });

  it("does not render an attachment row for text-only messages", () => {
    const view = render(CopilotChatUserMessage, {
      props: {
        message: { id: "user-text", role: "user", content: "just text" },
      },
    });

    expect(view.queryByTestId("copilot-user-attachments")).toBeNull();
    view.unmount();
  });
});
