import { describe, expect, it } from "vitest";
import { z } from "zod";
import { GENERATIVE_UI_FUNCTIONS, functionCallers } from "../base";
import type {
  GenerativeUIFunctionManifest,
  GenerativeUIManifest,
} from "../types";
import { createGenerativeUI } from "../catalog/catalog";
import type { GenerativeUI } from "../catalog/catalog";
import {
  exportA2UICatalog,
  exportA2UICatalogFromManifest,
} from "../catalog/catalog-export";
import { A2UI_CHILD_LIST_REF } from "../child-refs";
import { toJsonSchema } from "../catalog/json-schema";

const COMMON = "common_types.json#/$defs/";
const ref = (name: string) => ({ $ref: `${COMMON}${name}` });
const dynamic = (literal: object) => ({
  anyOf: [literal, ref("DataBinding"), ref("FunctionCall")],
});

const View = () => null;

const shopUI = createGenerativeUI({
  id: "test/shop@1",
  functions: {
    addToCart: {
      description: "Adds a product to the cart.",
      parameters: z.object({ productId: z.string() }),
      allowedCallers: "rendererOrAgent",
    },
    // The app's own function with the name of a built-in.
    formatNumber: {
      parameters: z.object({ amount: z.number() }),
      returnType: "string",
    },
  },
  components: {
    Card: {
      component: View,
      props: z.object({ title: z.string(), subtitle: z.string().optional() }),
      slots: { children: "multiple" },
      events: { onOpen: { parameters: z.object({}) } },
      parameterOrder: ["subtitle", "title"],
    },
    Badge: {
      component: View,
      props: z.object({ label: z.string() }),
    },
  },
});

/**
 * The catalog part of the manifest that a client sends for `ui`: the
 * components the model sees, the built-in functions minus the app names,
 * then the app functions with JSON Schema args and resolved callers.
 */
function clientManifestOf(
  ui: GenerativeUI,
): Pick<GenerativeUIManifest, "catalogId" | "components" | "functions"> {
  const functions: Record<string, GenerativeUIFunctionManifest> = {};
  const builtIns = Object.entries(GENERATIVE_UI_FUNCTIONS);
  for (const [name, fn] of builtIns) {
    if (ui.functions.has(name)) continue;
    functions[name] = {
      description: fn.description,
      parameters: { type: "object", description: fn.parameters },
      returnType: fn.returnType,
      allowedCallers: fn.allowedCallers,
      ...(fn.requiresUserActivation ? { requiresUserActivation: true } : {}),
    };
  }
  for (const [name, fn] of ui.functions) {
    const callers = functionCallers(fn);
    functions[name] = {
      ...(fn.description ? { description: fn.description } : {}),
      parameters: toJsonSchema(fn.parameters),
      ...(fn.returnType ? { returnType: fn.returnType } : {}),
      allowedCallers:
        callers.renderer && callers.agent ? "rendererOrAgent" : "rendererOnly",
    };
  }
  return {
    catalogId: ui.id,
    components: ui.manifestComponents,
    functions,
  };
}

const fromUI = exportA2UICatalog(shopUI, { title: "Shop" });
const fromManifest = exportA2UICatalogFromManifest(clientManifestOf(shopUI), {
  title: "Shop",
});

describe("exportA2UICatalogFromManifest", () => {
  it("writes the same catalog as the generative UI that the manifest comes from", () => {
    expect(fromManifest).toEqual(fromUI);
    expect(JSON.stringify(fromManifest)).toBe(JSON.stringify(fromUI));
    expect(fromManifest.catalogId).toBe("test/shop@1");
    expect(Object.keys(fromManifest.components)).toEqual(["Card", "Badge"]);
    // A built-in keeps the typed args of its short signature.
    expect(fromManifest.functions.required).toMatchObject({
      returnType: "validationResult",
      allowedCallers: "rendererOnly",
      properties: {
        "@call": { const: "required" },
        args: {
          type: "object",
          properties: { value: ref("DynamicValue") },
          required: ["value"],
          additionalProperties: false,
        },
      },
    });
  });

  it("writes the prop order of a component with parameterOrder to the standard_ui extension", () => {
    const order = ["subtitle", "title", "children", "onOpen"];
    for (const catalog of [fromUI, fromManifest]) {
      const card = catalog.components.Card;
      expect(card.metadata).toEqual({
        extensions: { standard_ui: { order } },
      });
      expect(Object.keys(card.properties ?? {})).toEqual([
        "component",
        ...order,
      ]);
      expect(catalog.components.Badge).not.toHaveProperty("metadata");
    }
  });

  it("keeps the app schema for an app function with a built-in name", () => {
    for (const catalog of [fromUI, fromManifest]) {
      expect(catalog.functions.formatNumber).toEqual({
        type: "object",
        returnType: "string",
        allowedCallers: "rendererOnly",
        requiresUserActivation: false,
        properties: {
          "@call": { const: "formatNumber" },
          args: expect.objectContaining({
            type: "object",
            properties: { amount: dynamic({ type: "number" }) },
            required: ["amount"],
          }),
        },
        required: ["@call", "args"],
      });
    }
  });

  it("writes an app function with no returnType as any, with its callers", () => {
    expect(fromManifest.functions.addToCart).toMatchObject({
      description: "Adds a product to the cart.",
      returnType: "any",
      allowedCallers: "rendererOrAgent",
      properties: {
        args: {
          properties: { productId: dynamic({ type: "string" }) },
          required: ["productId"],
        },
      },
    });
  });
});

const smallManifest: Pick<
  GenerativeUIManifest,
  "catalogId" | "components" | "functions"
> = {
  catalogId: "test-catalog",
  components: {
    Card: {
      description: "A box around its children",
      props: {
        type: "object",
        properties: {
          title: { type: "string" },
          children: { $ref: A2UI_CHILD_LIST_REF },
        },
        required: ["children"],
      },
      slots: { children: "multiple" },
      events: { onClick: { parameters: { type: "object" } } },
    },
  },
  functions: {
    addToCart: {
      description: "Adds the item to the cart",
      allowedCallers: "any",
      parameters: {
        type: "object",
        properties: { sku: { type: "string" } },
        required: ["sku"],
      },
    },
  },
};

describe("exportA2UICatalogFromManifest on a small manifest", () => {
  it("writes one component entry with its child list, prop and event", () => {
    const catalog = exportA2UICatalogFromManifest(smallManifest);

    expect(catalog.catalogId).toBe("test-catalog");
    const card = JSON.stringify(catalog.components.Card);
    expect(card).toContain('"component":{"const":"Card"}');
    expect(card).toContain('"$ref":"common_types.json#/$defs/ChildList"');
    expect(card).toContain('"$ref":"common_types.json#/$defs/Action"');
  });

  it("writes the declared function with its args and caller", () => {
    const catalog = exportA2UICatalogFromManifest(smallManifest);
    const entry = JSON.stringify(catalog.functions.addToCart);

    expect(entry).toContain('"@call":{"const":"addToCart"}');
    expect(entry).toContain('"sku"');
    expect(entry).toContain('"allowedCallers":"rendererOrAgent"');
  });
});

describe("exportA2UICatalogFromManifest on a Checkable input", () => {
  const catalog = exportA2UICatalogFromManifest({
    catalogId: "checks@1",
    components: {
      Field: {
        props: {
          type: "object",
          properties: {
            value: { type: "string" },
            checks: { type: "array", items: {} },
          },
        },
      },
      Label: {
        props: { type: "object", properties: { value: { type: "string" } } },
      },
    },
    functions: {},
  });

  it("marks a component with value and checks as Checkable", () => {
    expect(catalog.components.Field?.allOf).toEqual([
      { $ref: "common_types.json#/$defs/Checkable" },
    ]);
  });

  it("does not mark a component without checks", () => {
    expect(catalog.components.Label?.allOf).toBeUndefined();
  });
});
