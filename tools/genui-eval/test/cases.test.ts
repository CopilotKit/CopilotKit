import { describe, expect, it } from "vitest";
import { isBundledCase, loadCases } from "../src/cases";

describe("isBundledCase", () => {
  it("knows the tool's own cases, not another case that reuses an id", () => {
    const own = loadCases("train")[0]!;
    expect(isBundledCase(own)).toBe(true);
    expect(isBundledCase({ ...own, message: `${own.message} (another)` })).toBe(
      false,
    );
    expect(isBundledCase({ ...own, id: "not-a-bundled-case" })).toBe(false);
  });
});
