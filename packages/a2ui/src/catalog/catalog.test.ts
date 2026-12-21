import { describe, expect, it } from "vitest";
import type {
  ComponentApi,
  FunctionImplementation,
  JsonSchema,
} from "../types";
import { Catalog } from "./catalog";

const V09 = "https://a2ui.org/specification/v0_9/common_types.json#/$defs/";
const V10 = "https://a2ui.org/specification/v1_0/common_types.json#/$defs/";
const REL = "common_types.json#/$defs/";

function refsOf(schema: JsonSchema) {
  return new Catalog("test", [{ name: "X", schema }]).refMap.get("X");
}

function createFunction(name: string): FunctionImplementation {
  return { name, returnType: "boolean", execute: () => true };
}

const text: ComponentApi = {
  name: "Text",
  schema: {
    type: "object",
    properties: {
      text: { $ref: `${V09}DynamicString` },
      variant: { enum: ["h1", "body"] },
    },
    required: ["text"],
    additionalProperties: false,
  },
};

const button: ComponentApi = {
  name: "Button",
  schema: {
    type: "object",
    properties: {
      child: { $ref: `${V10}Child` },
      action: { $ref: `${REL}Action` },
      disabled: { $ref: `${REL}DynamicBoolean` },
      checks: { type: "array", items: { $ref: `${REL}CheckRule` } },
    },
    required: ["child", "action"],
    additionalProperties: false,
  },
};

const row: ComponentApi = {
  name: "Row",
  schema: {
    type: "object",
    properties: { children: { $ref: `${REL}ChildList` } },
    required: ["children"],
    additionalProperties: false,
  },
};

const catalog = new Catalog("test", [text, button, row]);

function issues(component: string, props: Record<string, unknown>) {
  return catalog.validateProps(component, props);
}

describe("Catalog.refMap", () => {
  it("finds ComponentId, Child and ChildList refs in every URI form", () => {
    const card = refsOf({
      type: "object",
      properties: {
        header: { $ref: `${V09}ComponentId` },
        body: { $ref: `${V10}Child` },
        items: { $ref: `${REL}ChildList` },
        title: { $ref: `${REL}DynamicString` },
      },
    });
    expect(card).toEqual([
      { path: ["header"], kind: "single" },
      { path: ["body"], kind: "single" },
      { path: ["items"], kind: "list" },
    ]);
  });

  it("marks refs inside array items with '*'", () => {
    const tabs = refsOf({
      type: "object",
      properties: {
        tabs: {
          type: "array",
          items: {
            type: "object",
            properties: {
              title: { $ref: `${REL}DynamicString` },
              child: { $ref: `${REL}Child` },
            },
          },
        },
      },
    });
    expect(tabs).toEqual([{ path: ["tabs", "*", "child"], kind: "single" }]);
  });

  it("treats an array of component ids as a list", () => {
    const ids = refsOf({
      type: "object",
      properties: {
        ids: { type: "array", items: { $ref: `${REL}ComponentId` } },
      },
    });
    expect(ids).toEqual([{ path: ["ids"], kind: "list" }]);
  });

  it("follows local $defs refs and allOf, and stops on a recursive ref", () => {
    const refs = refsOf({
      type: "object",
      allOf: [{ properties: { footer: { $ref: `${REL}ComponentId` } } }],
      properties: { node: { $ref: "#/$defs/Node" } },
      $defs: {
        Node: {
          type: "object",
          properties: {
            content: { $ref: `${REL}ComponentId` },
            next: { $ref: "#/$defs/Node" },
          },
        },
      },
    });
    expect(refs).toEqual([
      { path: ["footer"], kind: "single" },
      { path: ["node", "content"], kind: "single" },
    ]);
  });

  it("counts a union only when every alternative holds the same ref", () => {
    const refs = refsOf({
      type: "object",
      properties: {
        both: {
          oneOf: [{ $ref: `${REL}ComponentId` }, { $ref: `${V09}ComponentId` }],
        },
        mixed: { anyOf: [{ $ref: `${REL}ComponentId` }, { type: "number" }] },
      },
    });
    expect(refs).toEqual([{ path: ["both"], kind: "single" }]);
  });

  it("adds the conventional child and children props", () => {
    const typed = refsOf({
      type: "object",
      properties: {
        child: { type: "string" },
        children: { type: "array", items: { type: "string" } },
      },
    });
    const open = refsOf({ type: "object", additionalProperties: true });
    const notIds = refsOf({
      type: "object",
      properties: {
        child: { type: "number" },
        children: { type: "array", items: { type: "number" } },
      },
    });
    const expected = [
      { path: ["child"], kind: "single" },
      { path: ["children"], kind: "list" },
    ];
    expect(typed).toEqual(expected);
    expect(open).toEqual(expected);
    expect(notIds).toEqual([]);
  });
});

describe("Catalog.validateProps", () => {
  it("accepts literals, bindings and calls of both wire versions", () => {
    const values = [
      "hello",
      { path: "/name" },
      { "@path": "/name" },
      {
        call: "formatString",
        args: { value: "${/name}" },
        returnType: "string",
      },
      { "@call": "formatString", args: { value: "${/name}" } },
    ];
    for (const value of values) {
      expect(issues("Text", { text: value })).toEqual([]);
    }
  });

  it("reports a value that is neither the literal type nor a binding", () => {
    expect(issues("Text", { text: 3 })).toEqual([
      { path: "/text", message: "Value matches none of the anyOf schemas." },
    ]);
    expect(issues("Text", { text: { path: "/a", extra: 1 } })).toEqual([
      { path: "/text", message: "Value matches none of the anyOf schemas." },
    ]);
  });

  it("reports missing required and undeclared props", () => {
    expect(issues("Text", { variant: "h1", colour: "red" })).toEqual([
      { path: "/text", message: "Required property is missing." },
      { path: "/colour", message: "Property is not allowed." },
    ]);
  });

  it("does not report envelope and common keys as unknown props", () => {
    const props = {
      id: "title",
      component: "Text",
      "@catalogId": "test",
      "@metadata": { extensions: {} },
      weight: 1,
      accessibility: { label: { path: "/label" } },
      "@accessibility": { label: "Title", hidden: { "@path": "/hidden" } },
      text: "hi",
    };
    expect(issues("Text", props)).toEqual([]);
  });

  it("checks common keys against the A2UI common types", () => {
    expect(
      issues("Text", { text: "hi", accessibility: { label: 5 }, weight: "2" }),
    ).toEqual([
      {
        path: "/accessibility/label",
        message: "Value matches none of the anyOf schemas.",
      },
      { path: "/weight", message: "Expected type number, got string." },
    ]);
  });

  it("accepts actions and checks in both wire versions", () => {
    const v09 = {
      child: "label",
      action: {
        event: { name: "submit", context: { email: { path: "/email" } } },
      },
      disabled: { call: "not", args: { value: { path: "/ok" } } },
      checks: [
        { condition: { call: "required", args: {} }, message: "Required" },
      ],
    };
    const v10 = {
      child: "label",
      action: {
        functionCall: { "@call": "openUrl", args: { url: "https://a2ui.org" } },
      },
      checks: [{ condition: { "@path": "/valid" } }],
    };
    expect(issues("Button", v09)).toEqual([]);
    expect(issues("Button", v10)).toEqual([]);
  });

  it("reports a malformed action", () => {
    expect(issues("Button", { child: "label", action: { event: {} } })).toEqual(
      [
        {
          path: "/action",
          message: "Value matches none of the anyOf schemas.",
        },
      ],
    );
  });

  it("checks ChildList templates", () => {
    const template = { componentId: "item", path: "/items" };
    expect(issues("Row", { children: ["a", "b"] })).toEqual([]);
    expect(issues("Row", { children: template })).toEqual([]);
    expect(issues("Row", { children: { componentId: "item" } })).toEqual([
      {
        path: "/children",
        message: "Value matches 0 oneOf schemas, expected 1.",
      },
    ]);
  });

  it("reports a ref to an unknown common type", () => {
    const odd = new Catalog("odd", [
      {
        name: "Odd",
        schema: { type: "object", properties: { x: { $ref: `${REL}Nope` } } },
      },
    ]);
    expect(odd.validateProps("Odd", { x: 1 })).toEqual([
      { path: "/x", message: `Cannot resolve $ref '${REL}Nope'.` },
    ]);
  });

  it("reports an unknown component type as one issue", () => {
    expect(issues("Chart", { data: [] })).toEqual([
      { path: "/", message: "Unknown component 'Chart' in catalog 'test'." },
    ]);
  });
});

describe("Catalog lookups", () => {
  it("looks up components and functions given as a list or a record", () => {
    const required = createFunction("required");
    const email = createFunction("email");
    const fromList = new Catalog("a", [text], [required, email]);
    const fromRecord = new Catalog("b", [text], { required, email });
    expect(fromList.getFunction("email")).toBe(email);
    expect(fromRecord.getFunction("required")).toBe(required);
    expect(fromRecord.getFunction("missing")).toBeUndefined();
    expect(fromList.getComponent("Text")).toBe(text);
    expect(fromList.hasComponent("Button")).toBe(false);
  });
});

describe("Catalog.copyWith", () => {
  it("returns a new catalog with the given fields replaced", () => {
    const required = createFunction("required");
    const base = new Catalog("base", [text], [required], {
      instructions: "Be brief.",
    });
    const copy = base.copyWith({
      catalogId: "mine",
      components: [text, button],
    });
    expect(copy.id).toBe("mine");
    expect([...copy.components.keys()]).toEqual(["Text", "Button"]);
    expect(copy.getFunction("required")).toBe(required);
    expect(copy.instructions).toBe("Be brief.");
    expect(copy.refMap.get("Button")).toEqual([
      { path: ["child"], kind: "single" },
    ]);
    expect([...base.components.keys()]).toEqual(["Text"]);
    expect(base.id).toBe("base");
  });
});
