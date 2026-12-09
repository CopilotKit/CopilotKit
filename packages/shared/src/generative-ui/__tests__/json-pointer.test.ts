import { describe, expect, it } from "vitest";
import { normalizeJsonPointer, parseJsonPointer } from "../json-pointer";

describe("parseJsonPointer", () => {
  it("unescapes ~1 to / and ~0 to ~", () => {
    expect(parseJsonPointer("/a~1b/c~0d/~01")).toEqual(["a/b", "c~d", "~1"]);
  });

  it("ignores empty segments", () => {
    expect(parseJsonPointer("/a//b/")).toEqual(["a", "b"]);
  });

  it("gives no segments for the root", () => {
    expect(parseJsonPointer("/")).toEqual([]);
    expect(parseJsonPointer("")).toEqual([]);
  });

  it.each(["__proto__", "constructor", "prototype"])(
    "throws for the forbidden segment %s",
    (segment) => {
      expect(() => parseJsonPointer(`/a/${segment}/b`)).toThrow(
        `Forbidden path segment '${segment}' in path '/a/${segment}/b'.`,
      );
    },
  );
});

describe("normalizeJsonPointer", () => {
  it("removes empty segments and keeps escapes", () => {
    expect(normalizeJsonPointer("/a//b~1c/")).toBe("/a/b~1c");
  });

  it("adds the leading slash", () => {
    expect(normalizeJsonPointer("a/b")).toBe("/a/b");
  });

  it("normalizes the root to /", () => {
    expect(normalizeJsonPointer("")).toBe("/");
    expect(normalizeJsonPointer("//")).toBe("/");
  });
});
