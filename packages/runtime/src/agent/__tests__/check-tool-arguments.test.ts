import { describe, expect, it } from "vitest";
import { toolArgumentsFit } from "../check-tool-arguments";

describe("toolArgumentsFit", () => {
  it.each<[string, object, unknown, boolean]>([
    ["enum", { enum: ["a", { b: [1] }] }, { b: [1] }, true],
    ["enum", { enum: ["a", { b: [1] }] }, { b: [2] }, false],
    ["const", { const: null }, null, true],
    ["const", { const: "a" }, "b", false],
    ["type list", { type: ["string", "null"] }, 1, false],
    ["maxLength in characters", { maxLength: 1 }, "😀", true],
    ["maxLength", { maxLength: 1 }, "ab", false],
    ["multipleOf", { multipleOf: 0.1 }, 0.3, true],
    ["multipleOf", { multipleOf: 2 }, 3, false],
    ["exclusiveMinimum", { exclusiveMinimum: 0 }, 0, false],
    ["maxItems", { maxItems: 1 }, [1, 2], false],
    ["draft 7 tuple", { items: [{ type: "string" }] }, ["a", 1], true],
    [
      "draft 7 closed tuple",
      { items: [{ type: "string" }], additionalItems: false },
      ["a", 1],
      false,
    ],
    [
      "additionalProperties schema",
      { additionalProperties: { type: "number" } },
      { a: "b" },
      false,
    ],
    ["required inherited name", { required: ["toString"] }, {}, false],
    ["allOf", { allOf: [{ type: "string" }, { minLength: 2 }] }, "a", false],
    ["not", { not: { type: "string" } }, "a", false],
    ["oneOf with two matches", { oneOf: [{}, {}] }, 1, false],
    ["oneOf with no match", { oneOf: [{ type: "string" }] }, 1, false],
  ])("%s: %j with %j", (_name, schema, value, fits) => {
    expect(toolArgumentsFit(schema, value)).toBe(fits);
  });

  it("follows recursive and escaped local references", () => {
    const schema = {
      $ref: "#/$defs/tree~1node",
      $defs: {
        "tree/node": {
          type: "object",
          properties: {
            children: { type: "array", items: { $ref: "#/$defs/tree~1node" } },
          },
        },
      },
    };
    expect(toolArgumentsFit(schema, { children: [{ children: [] }] })).toBe(
      true,
    );
    expect(toolArgumentsFit(schema, { children: [{ children: [1] }] })).toBe(
      false,
    );
  });

  it.each<[string, object]>([
    ["pattern", { pattern: "^b$" }],
    ["negated pattern", { not: { pattern: "^b$" } }],
    ["one of two patterns", { oneOf: [{ pattern: "a" }, { pattern: "b" }] }],
    ["external reference", { $ref: "https://example.com/schema" }],
    ["missing reference", { $ref: "#/$defs/missing" }],
    ["malformed reference", { $ref: "#/%" }],
    ["reference to itself", { $ref: "#" }],
  ])("accepts what it cannot decide: %s", (_name, schema) => {
    expect(toolArgumentsFit(schema, "a")).toBe(true);
  });

  it("still checks the rest of a schema with a pattern", () => {
    const schema = {
      properties: { id: { type: "string", pattern: "^b$" } },
      patternProperties: { "^x-": {} },
      additionalProperties: false,
      required: ["id"],
    };
    expect(toolArgumentsFit(schema, { id: "a", "x-1": 1 })).toBe(true);
    expect(toolArgumentsFit(schema, { id: 1 })).toBe(false);
    expect(toolArgumentsFit(schema, {})).toBe(false);
  });
});
