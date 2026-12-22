import { describe, expect, it } from "vitest";
import {
  cloneJson,
  escapeJsonPointerSegment,
  isRecord,
  joinJsonPointer,
  normalizeJsonPointer,
  parseJsonPointer,
} from "./utils";

describe("isRecord", () => {
  it("accepts plain objects and rejects null and arrays", () => {
    expect(isRecord({ a: 1 })).toBe(true);
    expect(isRecord(null)).toBe(false);
    expect(isRecord([1])).toBe(false);
  });
});

describe("parseJsonPointer", () => {
  it("unescapes ~1 to / and ~0 to ~", () => {
    expect(parseJsonPointer("/a~1b/c~0d/0")).toEqual(["a/b", "c~d", "0"]);
  });

  it("decodes ~01 as the literal ~1", () => {
    expect(parseJsonPointer("/~01")).toEqual(["~1"]);
  });

  it("ignores empty segments and reads the root as no segments", () => {
    expect(parseJsonPointer("/a//b/")).toEqual(["a", "b"]);
    expect(parseJsonPointer("/")).toEqual([]);
    expect(parseJsonPointer("")).toEqual([]);
  });

  it("rejects segments that reach Object.prototype", () => {
    expect(() => parseJsonPointer("/a/__proto__")).toThrow(/__proto__/);
    expect(() => parseJsonPointer("/constructor/prototype")).toThrow();
  });
});

describe("normalizeJsonPointer", () => {
  it("drops empty segments and keeps escapes", () => {
    expect(normalizeJsonPointer("/a//b~1c/")).toBe("/a/b~1c");
    expect(normalizeJsonPointer("")).toBe("/");
  });
});

describe("escapeJsonPointerSegment", () => {
  it("escapes ~ before / so the result parses back to the key", () => {
    expect(escapeJsonPointerSegment("a/~b")).toBe("a~1~0b");
    expect(parseJsonPointer(`/${escapeJsonPointerSegment("a/~b")}`)).toEqual([
      "a/~b",
    ]);
  });
});

describe("joinJsonPointer", () => {
  it("appends a relative path to the base", () => {
    expect(joinJsonPointer("/items/0", "name")).toBe("/items/0/name");
    expect(joinJsonPointer("/", "name")).toBe("/name");
  });

  it("lets an absolute path win over the base", () => {
    expect(joinJsonPointer("/items/0", "/title")).toBe("/title");
  });

  it("returns the base for an empty relative path", () => {
    expect(joinJsonPointer("/items/0/", "")).toBe("/items/0");
  });
});

describe("cloneJson", () => {
  it("copies deeply without sharing references", () => {
    const source = { list: [{ name: "a" }], nested: { n: 1 } };
    const copy = cloneJson(source);
    expect(copy).toEqual({ list: [{ name: "a" }], nested: { n: 1 } });
    expect(copy.list).not.toBe(source.list);
    expect(copy.list[0]).not.toBe(source.list[0]);
    expect(copy.nested).not.toBe(source.nested);
  });

  it("drops a __proto__ key instead of changing the prototype", () => {
    const source = JSON.parse('{"__proto__": {"polluted": true}, "a": 1}');
    const copy = cloneJson(source);
    expect(Object.keys(copy)).toEqual(["a"]);
    expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
    expect(copy.polluted).toBeUndefined();
  });

  it("follows JSON rules for values JSON cannot hold", () => {
    const source = {
      skip: undefined,
      fn: () => 1,
      list: [undefined, Number.NaN, Infinity, 2],
      date: new Date("2026-01-02T03:04:05.000Z"),
    };
    expect(cloneJson(source)).toEqual({
      list: [null, null, null, 2],
      date: "2026-01-02T03:04:05.000Z",
    });
  });

  it("copies a shared reference twice but throws on a cycle", () => {
    const shared = { x: 1 };
    const copy = cloneJson({ a: shared, b: shared });
    expect(copy).toEqual({ a: { x: 1 }, b: { x: 1 } });
    expect(copy.a).not.toBe(copy.b);

    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    expect(() => cloneJson(cyclic)).toThrow(TypeError);
  });
});
