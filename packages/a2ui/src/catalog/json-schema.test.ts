import { describe, expect, it } from "vitest";
import type { JsonSchema } from "../types";
import { isValid, validateJsonSchema } from "./json-schema";

function paths(schema: JsonSchema, value: unknown) {
  return validateJsonSchema(schema, value).map((issue) => issue.path);
}

describe("validateJsonSchema", () => {
  describe("type", () => {
    it("reports a wrong type at the root as '/'", () => {
      expect(validateJsonSchema({ type: "string" }, 3)).toEqual([
        { path: "/", message: "Expected type string, got number." },
      ]);
    });

    it("accepts any type from a type list", () => {
      const schema: JsonSchema = { type: ["string", "null"] };
      expect(isValid(schema, null)).toBe(true);
      expect(validateJsonSchema(schema, [])).toEqual([
        { path: "/", message: "Expected type string or null, got array." },
      ]);
    });

    it("tells integer from number", () => {
      expect(isValid({ type: "integer" }, 2)).toBe(true);
      expect(isValid({ type: "integer" }, 2.5)).toBe(false);
      expect(isValid({ type: "number" }, 2.5)).toBe(true);
    });

    it("does not count arrays or null as objects", () => {
      expect(isValid({ type: "object" }, [])).toBe(false);
      expect(isValid({ type: "object" }, null)).toBe(false);
      expect(isValid({ type: "array" }, [])).toBe(true);
    });
  });

  describe("enum and const", () => {
    it("compares enum options by deep equality", () => {
      const schema: JsonSchema = { enum: ["a", { x: [1, 2] }] };
      expect(isValid(schema, { x: [1, 2] })).toBe(true);
      expect(validateJsonSchema(schema, { x: [2, 1] })).toEqual([
        { path: "/", message: 'Expected one of ["a",{"x":[1,2]}].' },
      ]);
    });

    it("compares const by deep equality, including null", () => {
      expect(isValid({ const: { a: 1 } }, { a: 1 })).toBe(true);
      expect(isValid({ const: { a: 1 } }, { a: 1, b: 2 })).toBe(false);
      expect(isValid({ const: null }, 0)).toBe(false);
    });
  });

  describe("objects", () => {
    const schema: JsonSchema = {
      type: "object",
      properties: { label: { type: "string" }, "a/b": { type: "number" } },
      required: ["label"],
      additionalProperties: false,
    };

    it("reports a missing required property at its own path", () => {
      expect(validateJsonSchema(schema, {})).toEqual([
        { path: "/label", message: "Required property is missing." },
      ]);
    });

    it("escapes keys in issue paths", () => {
      expect(paths(schema, { label: "x", "a/b": "no" })).toEqual(["/a~1b"]);
    });

    it("rejects extra properties when additionalProperties is false", () => {
      expect(validateJsonSchema(schema, { label: "x", extra: 1 })).toEqual([
        { path: "/extra", message: "Property is not allowed." },
      ]);
    });

    it("validates extra properties against an additionalProperties schema", () => {
      const map: JsonSchema = { additionalProperties: { type: "number" } };
      expect(paths(map, { a: 1, b: "2" })).toEqual(["/b"]);
    });

    it("does not read inherited names as declared properties", () => {
      const strict: JsonSchema = {
        properties: {},
        additionalProperties: false,
      };
      expect(paths(strict, { constructor: 1 })).toEqual(["/constructor"]);
    });
  });

  it("validates each array item at its index", () => {
    const schema: JsonSchema = { items: { type: "string" } };
    expect(paths(schema, ["a", 1, "c", null])).toEqual(["/1", "/3"]);
  });

  describe("combinators", () => {
    it("allOf reports the issues of every branch", () => {
      const schema: JsonSchema = {
        allOf: [{ minimum: 5 }, { maximum: 1 }],
      };
      expect(validateJsonSchema(schema, 3)).toEqual([
        { path: "/", message: "Expected at least 5." },
        { path: "/", message: "Expected at most 1." },
      ]);
    });

    it("anyOf passes when one branch matches", () => {
      const schema: JsonSchema = {
        anyOf: [{ type: "string" }, { type: "boolean" }],
      };
      expect(isValid(schema, true)).toBe(true);
      expect(validateJsonSchema(schema, 1)).toEqual([
        { path: "/", message: "Value matches none of the anyOf schemas." },
      ]);
    });

    it("oneOf fails when no branch or more than one branch matches", () => {
      const schema: JsonSchema = {
        oneOf: [{ type: "number" }, { type: "integer" }],
      };
      expect(isValid(schema, 1.5)).toBe(true);
      expect(validateJsonSchema(schema, 2)).toEqual([
        { path: "/", message: "Value matches 2 oneOf schemas, expected 1." },
      ]);
      expect(validateJsonSchema(schema, "x")).toEqual([
        { path: "/", message: "Value matches 0 oneOf schemas, expected 1." },
      ]);
    });
  });

  describe("numbers", () => {
    it("treats minimum and maximum as inclusive", () => {
      const schema: JsonSchema = { minimum: 1, maximum: 3 };
      expect(isValid(schema, 1)).toBe(true);
      expect(isValid(schema, 3)).toBe(true);
      expect(isValid(schema, 0)).toBe(false);
      expect(isValid(schema, 4)).toBe(false);
    });
  });

  describe("strings", () => {
    it("counts length in code points", () => {
      const schema: JsonSchema = { minLength: 2, maxLength: 2 };
      expect(isValid(schema, "😀😀")).toBe(true);
      expect(validateJsonSchema(schema, "😀")).toEqual([
        { path: "/", message: "Expected at least 2 characters." },
      ]);
      expect(validateJsonSchema(schema, "abc")).toEqual([
        { path: "/", message: "Expected at most 2 characters." },
      ]);
    });

    it("matches an unanchored pattern anywhere in the string", () => {
      expect(isValid({ pattern: "b" }, "abc")).toBe(true);
    });

    it("reports a string that does not match the pattern", () => {
      const schema: JsonSchema = { pattern: "^[a-z]+$" };
      expect(isValid(schema, "abc")).toBe(true);
      expect(validateJsonSchema(schema, "ab1")).toEqual([
        { path: "/", message: "Expected to match pattern '^[a-z]+$'." },
      ]);
    });

    it("reports an invalid pattern instead of throwing", () => {
      expect(validateJsonSchema({ pattern: "(" }, "x")).toEqual([
        { path: "/", message: "Invalid pattern '('." },
      ]);
    });

    it("refuses a pattern longer than 512 characters", () => {
      const pattern = "a".repeat(513);
      expect(isValid({ pattern }, "a".repeat(513))).toBe(false);
    });
  });

  describe("$ref", () => {
    it("resolves #/$defs and #/definitions against the root", () => {
      const schema: JsonSchema = {
        $defs: { Name: { type: "string" } },
        properties: {
          a: { $ref: "#/$defs/Name" },
          b: { $ref: "#/definitions/Count" },
        },
      };
      const withDefinitions = {
        ...schema,
        definitions: { Count: { type: "integer" } },
      };
      expect(paths(withDefinitions, { a: 1, b: "x" })).toEqual(["/a", "/b"]);
      expect(isValid(withDefinitions, { a: "x", b: 2 })).toBe(true);
    });

    it("applies keywords next to $ref as well", () => {
      const schema: JsonSchema = {
        $defs: { Text: { type: "string" } },
        $ref: "#/$defs/Text",
        minLength: 3,
      };
      expect(paths(schema, 1)).toEqual(["/"]);
      expect(paths(schema, "ab")).toEqual(["/"]);
      expect(isValid(schema, "abc")).toBe(true);
    });

    it("passes refs it cannot resolve locally to resolveRef", () => {
      const schema: JsonSchema = {
        properties: {
          text: { $ref: "common_types.json#/$defs/DynamicString" },
        },
      };
      const resolveRef = (ref: string): JsonSchema | undefined =>
        ref.endsWith("/DynamicString") ? { type: "string" } : undefined;
      expect(isValid(schema, { text: "hi" }, { resolveRef })).toBe(true);
      expect(isValid(schema, { text: 1 }, { resolveRef })).toBe(false);
    });

    it("reports a ref nobody can resolve", () => {
      expect(validateJsonSchema({ $ref: "#/$defs/Missing" }, 1)).toEqual([
        { path: "/", message: "Cannot resolve $ref '#/$defs/Missing'." },
      ]);
      expect(paths({ $ref: "#/__proto__/x" }, 1)).toEqual(["/"]);
    });

    it("validates recursive data through a recursive ref", () => {
      const tree: JsonSchema = {
        $defs: {
          Node: {
            type: "object",
            required: ["id"],
            properties: { children: { items: { $ref: "#/$defs/Node" } } },
          },
        },
        $ref: "#/$defs/Node",
      };
      const value = { id: 1, children: [{ id: 2 }, { children: [] }] };
      expect(paths(tree, value)).toEqual(["/children/1/id"]);
    });

    it("stops a ref loop with an issue instead of overflowing the stack", () => {
      const schema: JsonSchema = {
        $defs: { A: { $ref: "#/$defs/B" }, B: { $ref: "#/$defs/A" } },
        $ref: "#/$defs/A",
      };
      expect(validateJsonSchema(schema, 1)).toEqual([
        { path: "/", message: "Schema nesting exceeds 64 levels." },
      ]);
    });
  });

  it("ignores unknown keywords", () => {
    const schema = { type: "string", format: "email" } satisfies JsonSchema & {
      format: string;
    };
    expect(isValid(schema, "not an email")).toBe(true);
  });

  it("stops after maxIssues issues", () => {
    const schema: JsonSchema = { items: { type: "string" } };
    const value = Array.from({ length: 30 }, (_, index) => index);
    expect(validateJsonSchema(schema, value)).toHaveLength(20);
    expect(validateJsonSchema(schema, value, { maxIssues: 3 })).toHaveLength(3);
  });
});
