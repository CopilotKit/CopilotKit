import { describe, expect, it } from "vitest";
import { GENERATIVE_UI_FUNCTIONS } from "../basic-functions";
import type { A2UIBasicFunctionInfo } from "../basic-functions";
import { createGenerativeUI } from "../catalog/catalog";
import { exportA2UICatalogFromManifest } from "../catalog/catalog-export";
import { importA2UICatalog } from "../catalog/catalog-import";
import type { ImportedA2UICatalog } from "../catalog/catalog-import";
import { defaultGenerativeUIPromptSpec } from "../prompt-spec";
import { applyDescriptionOverrides } from "../schema-render";
import { withComponents } from "../standard/components";
import {
  standardDeclarations,
  withStandardParameterOrder,
} from "../standard/declarations";
import type { StandardComponentName } from "../standard/declarations";
import { STANDARD_CATALOG_ID } from "../standard/tokens";
import type {
  GenerativeUIComponentManifest,
  GenerativeUIFunctionManifest,
} from "../types";

// These tests send manifest data through `exportA2UICatalogFromManifest`, then through
// `importA2UICatalog`, and compare the result with the manifest data. The
// one-way cases are in `catalog-export-manifest.test.ts` and
// `catalog-import.test.ts`.

const COMMON = "common_types.json#/$defs/";
// The parameters of an event with no params, as `z.object({})` writes them.
const NO_PARAMS = { type: "object", properties: {} };

/** Export the manifest data to a catalog, then import that catalog. */
function roundTrip(manifest: ImportedA2UICatalog) {
  return importA2UICatalog(exportA2UICatalogFromManifest(manifest));
}

/** Manifest data with only the given components and functions. */
function manifestOf(parts: Partial<ImportedA2UICatalog>) {
  return {
    catalogId: "acme/shop@1",
    components: {},
    functions: {},
    ...parts,
  };
}

/**
 * A built-in function as the client sends it: the short signature is the
 * description of `parameters`.
 */
function builtInManifest(info: A2UIBasicFunctionInfo) {
  return {
    description: info.description,
    parameters: { type: "object", description: info.parameters },
    returnType: info.returnType,
    allowedCallers: info.allowedCallers,
    ...(info.requiresUserActivation ? { requiresUserActivation: true } : {}),
  };
}

describe("importA2UICatalog(exportA2UICatalogFromManifest(manifest))", () => {
  it("gives back props, events, single and multiple slots, and parameterOrder", () => {
    const manifest = manifestOf({
      components: {
        Card: {
          description: "A card with a header and a body",
          props: {
            type: "object",
            properties: {
              title: { type: "string", description: "The card title" },
              subtitle: { type: "string" },
            },
            required: ["title"],
          },
          events: {
            onOpen: {
              description: "The user opens the card",
              parameters: NO_PARAMS,
            },
          },
          slots: { header: "single", body: "multiple" },
          parameterOrder: ["header", "title", "body", "onOpen", "subtitle"],
        },
        // The default order (props, events, slots): no parameterOrder.
        Badge: {
          props: {
            type: "object",
            properties: { label: { type: "string" } },
          },
          events: {
            onDismiss: { parameters: NO_PARAMS },
          },
          slots: { icon: "single" },
        },
      },
    });
    expect(roundTrip(manifest)).toStrictEqual(manifest);
  });

  it("gives back nested objects, arrays, records and tuples with plain values", () => {
    const manifest = manifestOf({
      components: {
        Form: {
          props: {
            type: "object",
            properties: {
              address: {
                type: "object",
                properties: {
                  street: { type: "string", description: "Street and number" },
                  geo: {
                    type: "object",
                    properties: {
                      lat: { type: "number" },
                      lng: { type: "number" },
                    },
                    required: ["lat", "lng"],
                    additionalProperties: false,
                  },
                },
                required: ["street"],
                additionalProperties: false,
              },
              rows: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    label: { type: "string" },
                    tags: { type: "array", items: { type: "string" } },
                  },
                },
                minItems: 1,
              },
              prices: {
                type: "object",
                additionalProperties: { type: "number", minimum: 0 },
              },
              headers: {
                type: "object",
                patternProperties: { "^x-": { type: "string" } },
              },
              point: {
                type: "array",
                items: [{ type: "number" }, { type: "number" }],
                additionalItems: { type: "string" },
                minItems: 2,
              },
              size: {
                type: "string",
                enum: ["s", "m", "l"],
                default: "m",
              },
              note: { type: ["string", "null"] },
              extra: { description: "Any value" },
            },
            required: ["address"],
          },
        },
      },
    });
    expect(roundTrip(manifest)).toStrictEqual(manifest);
  });

  it("gives back $defs and definitions with the local refs, also a ref to the root", () => {
    const manifest = manifestOf({
      components: {
        "acme/Map": {
          props: {
            type: "object",
            properties: {
              home: { $ref: "#/$defs/Address", description: "Where they live" },
              stops: { type: "array", items: { $ref: "#/$defs/Address" } },
              unit: { $ref: "#/definitions/Unit" },
              inset: { $ref: "#" },
            },
            $defs: {
              Address: {
                type: "object",
                properties: {
                  city: { type: "string" },
                  country: { $ref: "#/$defs/Country" },
                },
                required: ["city"],
              },
              Country: { type: "string", minLength: 2, maxLength: 2 },
            },
            definitions: { Unit: { type: "string", enum: ["km", "mi"] } },
          },
        },
      },
    });
    expect(roundTrip(manifest)).toStrictEqual(manifest);
  });

  it("keeps every variant of a prop whose literal schema is an anyOf", () => {
    const manifest = manifestOf({
      components: {
        Price: {
          props: {
            type: "object",
            properties: {
              amount: {
                description: "A number, a preset name, or a money object",
                anyOf: [
                  { type: "number" },
                  { type: "string", enum: ["free", "contact"] },
                  {
                    type: "object",
                    properties: {
                      value: { type: "number" },
                      currency: { type: "string" },
                    },
                    required: ["value", "currency"],
                  },
                ],
              },
              // Two variants, inside an object prop.
              range: {
                type: "object",
                properties: {
                  min: { anyOf: [{ type: "number" }, { type: "null" }] },
                },
              },
              mode: {
                oneOf: [{ const: "auto" }, { type: "integer", minimum: 1 }],
              },
            },
          },
        },
      },
    });
    expect(roundTrip(manifest)).toStrictEqual(manifest);
  });

  it("gives back built-in functions in the client shape and app functions with their permissions", () => {
    const manifest = manifestOf({
      functions: {
        required: builtInManifest(GENERATIVE_UI_FUNCTIONS.required),
        openUrl: builtInManifest(GENERATIVE_UI_FUNCTIONS.openUrl),
        // An app function with the name of a built-in keeps its own schema.
        formatNumber: {
          description: "Formats an amount in the shop currency",
          parameters: {
            type: "object",
            properties: { amount: { type: "number" } },
            required: ["amount"],
            additionalProperties: false,
          },
          returnType: "string",
          allowedCallers: "rendererOrAgent",
        },
        addToCart: {
          description: "Adds a product to the cart",
          parameters: {
            type: "object",
            properties: {
              productId: { type: "string" },
              price: { $ref: "#/$defs/Money" },
            },
            required: ["productId"],
            $defs: {
              Money: {
                type: "object",
                properties: { value: { type: "number" } },
              },
            },
          },
          returnType: "boolean",
          allowedCallers: "agentOnly",
        },
        confirmOrder: {
          parameters: { type: "object", properties: {} },
          returnType: "void",
          allowedCallers: "rendererOnly",
          requiresUserActivation: true,
        },
      },
    });
    expect(roundTrip(manifest)).toStrictEqual(manifest);
  });

  it("writes out the defaults of an app function that states no returnType or allowedCallers", () => {
    const manifest = manifestOf({
      functions: {
        refresh: { parameters: { type: "object", properties: {} } },
      },
    });
    expect(roundTrip(manifest).functions).toStrictEqual({
      refresh: {
        parameters: { type: "object", properties: {} },
        returnType: "any",
        allowedCallers: "rendererOnly",
      },
    });
  });

  it("drops the top-level additionalProperties of the props, which the catalog does not state", () => {
    const manifest = manifestOf({
      components: {
        Tag: {
          props: {
            type: "object",
            properties: { label: { type: "string" } },
            required: ["label"],
            additionalProperties: false,
          },
        },
      },
    });
    expect(roundTrip(manifest).components).toStrictEqual({
      Tag: {
        props: {
          type: "object",
          properties: { label: { type: "string" } },
          required: ["label"],
        },
      },
    });
  });

  it("gives back the parameters of an event", () => {
    const manifest = manifestOf({
      components: {
        List: {
          props: { type: "object", properties: {} },
          events: {
            onSelect: {
              parameters: {
                type: "object",
                properties: { id: { type: "string" } },
                required: ["id"],
              },
            },
          },
        },
      },
    });
    expect(roundTrip(manifest)).toStrictEqual(manifest);
  });

  it("gives back event params that have no direct properties", () => {
    const manifest = manifestOf({
      components: {
        Form: {
          props: { type: "object", properties: {} },
          events: {
            onSubmit: {
              parameters: {
                type: "object",
                additionalProperties: { type: "string" },
              },
            },
            onReset: {
              parameters: {
                allOf: [
                  { type: "object", properties: { at: { type: "number" } } },
                ],
              },
            },
          },
        },
      },
    });
    expect(roundTrip(manifest)).toStrictEqual(manifest);
  });

  it("gives back a tuple in the params of an event", () => {
    const manifest = manifestOf({
      components: {
        Map: {
          props: { type: "object", properties: {} },
          events: {
            onMove: {
              parameters: {
                type: "object",
                properties: {
                  point: {
                    type: "array",
                    items: [{ type: "number" }, { type: "number" }],
                    additionalItems: false,
                  },
                },
                required: ["point"],
              },
            },
          },
        },
      },
    });
    expect(roundTrip(manifest)).toStrictEqual(manifest);
  });

  it("keeps an app function with a built-in name and args but other callers", () => {
    const openUrl = {
      ...builtInManifest(GENERATIVE_UI_FUNCTIONS.openUrl),
      returnType: "string" as const,
    };
    const manifest = manifestOf({ functions: { openUrl } });
    const { functions } = roundTrip(manifest);
    expect(functions.openUrl).toMatchObject({ returnType: "string" });
    expect(functions.openUrl?.parameters).toStrictEqual({
      type: "object",
      properties: { url: { type: "string" } },
      required: ["url"],
      additionalProperties: false,
    });
  });

  // An A2UI catalog states a `child()` prop and a single slot the same way,
  // as a `ComponentId` ref, so the import gives back a slot.
  it("gives back a top-level child() prop as a single slot", () => {
    const manifest = manifestOf({
      components: {
        Tile: {
          props: {
            type: "object",
            properties: {
              icon: {
                $ref: `${COMMON}ComponentId`,
                description: "The icon",
              },
            },
          },
        },
      },
    });
    expect(roundTrip(manifest).components.Tile).toStrictEqual({
      props: { type: "object", properties: {} },
      slots: { icon: "single" },
    });
  });
});

const View = () => null;

// A test component for every standard component. The cast is needed:
// Object.fromEntries gives string keys, and TypeScript cannot keep the
// names of the declarations through it.
const standardViews = Object.fromEntries(
  Object.keys(standardDeclarations).map((name) => [name, View]),
) as Record<StandardComponentName, typeof View>;

// Standard UI as each framework builds it, with test components.
const standardUI = createGenerativeUI({
  id: STANDARD_CATALOG_ID,
  components: withStandardParameterOrder(
    withComponents(standardDeclarations, standardViews),
  ),
});

/**
 * The catalog part of the manifest of `standardUI`, as `buildCatalogManifest`
 * in `@copilotkit/core` builds it: the components with the description
 * overrides of the default prompt spec, and every built-in function.
 */
function standardManifest() {
  const functions: Record<string, GenerativeUIFunctionManifest> = {};
  const builtIns = Object.entries(GENERATIVE_UI_FUNCTIONS);
  for (const [name, info] of builtIns) {
    if (standardUI.functions.has(name)) continue;
    functions[name] = builtInManifest(info);
  }
  return {
    catalogId: standardUI.id,
    components: applyDescriptionOverrides(
      { components: standardUI.manifestComponents },
      defaultGenerativeUIPromptSpec().descriptions,
    ).manifest.components,
    functions,
  };
}

/**
 * The components without the top-level `additionalProperties` of the props,
 * which the catalog does not state. Everything else is compared: props at
 * any depth, slots, events with their parameters, descriptions and
 * `parameterOrder`.
 */
function catalogViewOf(
  components: Record<string, GenerativeUIComponentManifest>,
) {
  return Object.fromEntries(
    Object.entries(components).map(([name, component]) => {
      const { additionalProperties: _notInCatalog, ...props } = component.props;
      return [name, { ...component, props }];
    }),
  );
}

describe("the standardUI catalog through a round trip", () => {
  const manifest = standardManifest();
  const first = exportA2UICatalogFromManifest(manifest);
  const imported = importA2UICatalog(first);
  const second = exportA2UICatalogFromManifest(imported);

  it("exports the same catalog again, in the same key order", () => {
    expect(Object.keys(first.components)).toEqual(
      Object.keys(standardDeclarations),
    );
    expect(second).toStrictEqual(first);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it("gives back every built-in function", () => {
    expect(imported.functions).toStrictEqual(manifest.functions);
  });

  it("gives back every component", () => {
    expect(Object.keys(imported.components)).toEqual(
      Object.keys(manifest.components),
    );
    expect(catalogViewOf(imported.components)).toStrictEqual(
      catalogViewOf(manifest.components),
    );
  });
});
