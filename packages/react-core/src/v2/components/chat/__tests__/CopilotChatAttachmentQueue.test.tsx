import React from "react";
import { Buffer } from "node:buffer";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CopilotChatAttachmentQueue } from "../CopilotChatAttachmentQueue";

describe("CopilotChatAttachmentQueue", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "URL",
      class extends URL {
        static createObjectURL = vi.fn(() => "blob:attachment");
        static revokeObjectURL = vi.fn();
      },
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it.each([
    "Meeting notes \u2014 Sept 24",
    "你好，世界 | こんにちは | café | 🌍",
    "Hello World",
  ])("correctly displays text attachment: %s", (text) => {
    render(
      <CopilotChatAttachmentQueue
        attachments={[
          {
            id: "test-document",
            type: "document",
            filename: "meeting-notes.txt",
            status: "ready",
            source: {
              type: "data",
              value: Buffer.from(text, "utf8").toString("base64"),
              mimeType: "text/plain",
            },
          },
        ]}
        onRemoveAttachment={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByText("meeting-notes.txt"));

    expect(document.querySelector("pre")?.textContent).toBe(text);
  });
});
