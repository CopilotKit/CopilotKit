import { describe, expect, it } from "vitest";
import { A2UI_CHILD_LIST_REF } from "../child-refs";
import { exportA2UICatalogFromManifest } from "../catalog/catalog-export";
import type { GenerativeUIManifest } from "../types";

const manifest: Pick<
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

describe("exportA2UICatalogFromManifest", () => {
  it("writes one component entry with its child list, prop and event", () => {
    const catalog = exportA2UICatalogFromManifest(manifest);

    expect(catalog.catalogId).toBe("test-catalog");
    const card = JSON.stringify(catalog.components.Card);
    expect(card).toContain('"component":{"const":"Card"}');
    expect(card).toContain('"$ref":"common_types.json#/$defs/ChildList"');
    expect(card).toContain('"$ref":"common_types.json#/$defs/Action"');
  });

  it("writes the declared function with its args and caller", () => {
    const catalog = exportA2UICatalogFromManifest(manifest);
    const entry = JSON.stringify(catalog.functions.addToCart);

    expect(entry).toContain('"@call":{"const":"addToCart"}');
    expect(entry).toContain('"sku"');
    expect(entry).toContain('"allowedCallers":"rendererOrAgent"');
  });
});
