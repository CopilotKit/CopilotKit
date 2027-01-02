import { describe, expect, it } from "vitest";
import { estimateTokens } from "../src/cost";
import { percentile } from "../src/stats";

/** 1, 2, ..., 100 in order. */
const oneToHundred = Array.from({ length: 100 }, (_, i) => i + 1);

describe("percentile", () => {
  it("is null for an empty list", () => {
    expect(percentile([], 50)).toBeNull();
  });

  it("is the only value for a list of one", () => {
    expect(percentile([7], 50)).toBe(7);
    expect(percentile([7], 99)).toBe(7);
  });

  it("takes the middle value as the median of an odd count", () => {
    expect(percentile([30, 10, 20], 50)).toBe(20);
  });

  it("takes the lower middle value as the median of an even count", () => {
    expect(percentile([40, 10, 30, 20], 50)).toBe(20);
  });

  it("takes the 95th and 99th values as p95 and p99 of 100 values", () => {
    expect(percentile(oneToHundred, 95)).toBe(95);
    expect(percentile(oneToHundred, 99)).toBe(99);
  });

  it("takes the smallest value at p0", () => {
    expect(percentile([5, 3, 9], 0)).toBe(3);
  });

  it("does not reorder an unsorted input", () => {
    const values = [5, 1, 4, 2, 3];
    expect(percentile(values, 100)).toBe(5);
    expect(values).toEqual([5, 1, 4, 2, 3]);
  });
});

describe("estimateTokens", () => {
  it("is 0 for empty text", () => {
    expect(estimateTokens("")).toBe(0);
  });

  it("is 1 for 4 characters", () => {
    expect(estimateTokens("abcd")).toBe(1);
  });

  it("rounds up a partial token", () => {
    expect(estimateTokens("abcde")).toBe(2);
  });
});
