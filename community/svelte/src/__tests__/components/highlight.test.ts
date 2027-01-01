import { describe, expect, it } from "vitest";
import {
  getDownloadFilename,
  getLanguageLabel,
  highlightCode,
} from "../../components/chat/markdown/highlight";

describe("markdown code-block language helpers", () => {
  it("does not resolve inherited Object.prototype keys as language aliases", () => {
    expect(getLanguageLabel("constructor")).toBe("constructor");
    expect(getLanguageLabel("__proto__")).toBe("__proto__");
  });

  it("keeps syntax highlighting for an inherited-key fence via auto-detection", () => {
    expect(
      highlightCode("function foo() { return 1; }", "constructor"),
    ).toContain("hljs-keyword");
  });

  it("falls back to the txt extension for inherited-key languages", () => {
    expect(getDownloadFilename("constructor")).toBe("code.txt");
    expect(getDownloadFilename("__proto__")).toBe("code.txt");
  });

  it("still resolves aliases and extensions case-insensitively", () => {
    expect(getLanguageLabel("TS")).toBe("typescript");
    expect(getDownloadFilename("ts")).toBe("code.ts");
  });
});
