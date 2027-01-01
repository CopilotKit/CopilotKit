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

  it.each([
    "text/plain;charset=iso-8859-1",
    'text/plain; CHARSET="ISO-8859-1"',
    'text/plain; title="notes; charset=utf-8; draft"; charset=iso-8859-1',
    "text/plain;charset=unknown-charset",
  ])("honors the declared charset: %s", (mimeType) => {
    render(
      <CopilotChatAttachmentQueue
        attachments={[
          {
            id: "latin1-document",
            type: "document",
            filename: "latin1.txt",
            status: "ready",
            source: {
              type: "data",
              value: "Y2Fm6Q==",
              mimeType,
            },
          },
        ]}
        onRemoveAttachment={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByText("latin1.txt"));
    expect(document.querySelector("pre")?.textContent).toBe("café");
  });

  it.each([
    'text/plain; title="notes; charset=windows-1252; draft"; charset=utf-8',
    'text/plain; title="notes; charset=windows-1252"',
    String.raw`text/plain; title="notes\"; charset=windows-1252; draft"; charset="utf-8"`,
  ])("ignores charset-like text in quoted parameters: %s", (mimeType) => {
    const text = "café 你好";
    render(
      <CopilotChatAttachmentQueue
        attachments={[
          {
            id: "quoted-parameter-document",
            type: "document",
            filename: "notes.txt",
            status: "ready",
            source: {
              type: "data",
              value: Buffer.from(text, "utf8").toString("base64"),
              mimeType,
            },
          },
        ]}
        onRemoveAttachment={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByText("notes.txt"));
    expect(document.querySelector("pre")?.textContent).toBe(text);
  });
});
