import { describe, expect, it } from "vitest";
import { ɵmcpToolResultText } from "../tool-result";

describe("ɵmcpToolResultText", () => {
  it("joins only the text blocks of a mixed-content result", () => {
    expect(
      ɵmcpToolResultText({
        content: [
          { type: "text", text: "first line" },
          { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
          // Only `text` blocks count, even if another block carries a `text`.
          { type: "resource_link", uri: "ui://x", name: "x", text: "hidden" },
          { type: "text", text: "second line" },
        ],
      }),
    ).toBe("first line\nsecond line");
  });

  it("skips malformed blocks instead of throwing", () => {
    expect(
      ɵmcpToolResultText({
        content: [null, "text", { type: "text" }, { type: "text", text: 1 }],
      }),
    ).toBe("");
  });

  it("returns an empty string when there is no content", () => {
    expect(ɵmcpToolResultText({})).toBe("");
    expect(ɵmcpToolResultText(undefined)).toBe("");
  });
});
