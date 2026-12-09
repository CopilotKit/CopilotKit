import { describe, expect, it } from "vitest";
import { GENERATIVE_UI_FUNCTIONS } from "../basic-functions";
import { GenerativeUIError } from "../catalog/errors";
import { importA2UICatalog } from "../catalog/catalog-import";

const COMMON = "common_types.json#/$defs/";
const ref = (name: string) => ({ $ref: `${COMMON}${name}` });

/** A value that takes `literal`, a data binding or a function call, as the export writes it. */
function dynamic(literal: Record<string, unknown>, description?: string) {
  return {
    ...(description === undefined ? {} : { description }),
    anyOf: [literal, ref("DataBinding"), ref("FunctionCall")],
  };
}

/** A components entry with `component` as a const, then `properties`. */
function componentEntry(
  name: string,
  properties: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  return {
    type: "object",
    properties: { component: { const: name }, ...properties },
    required: ["component"],
    ...extra,
  };
}

/** A functions entry with `@call` as a const and the given args. */
function functionEntry(
  name: string,
  args: Record<string, unknown> | undefined,
  extra: Record<string, unknown> = {},
) {
  return {
    type: "object",
    properties: {
      "@call": { const: name },
      ...(args === undefined ? {} : { args }),
    },
    required: ["@call"],
    ...extra,
  };
}

/** The manifest of the one component of a catalog. */
function importComponent(name: string, entry: Record<string, unknown>) {
  return importA2UICatalog({
    catalogId: "acme/test@1",
    components: { [name]: entry },
  }).components[name];
}

/** The manifest of the one function of a catalog. */
function importFunction(name: string, entry: Record<string, unknown>) {
  return importA2UICatalog({
    catalogId: "acme/test@1",
    components: {},
    functions: { [name]: entry },
  }).functions[name];
}

const EMPTY_PARAMETERS = { type: "object", properties: {} };
// The parameters of an event that the catalog states no params for.
const NO_PARAMS = { type: "object", properties: {} };

describe("importA2UICatalog", () => {
  it("reads props, events and slots, and the default order gives no parameterOrder", () => {
    const imported = importA2UICatalog({
      catalogId: "acme/shop@1",
      components: {
        Card: componentEntry(
          "Card",
          {
            title: dynamic({ type: "string" }, "The card title"),
            onSelect: { ...ref("Action"), description: "The user picks it" },
            header: ref("ComponentId"),
            body: ref("ChildList"),
          },
          { description: "A card", required: ["component", "title"] },
        ),
      },
    });
    expect(imported).toStrictEqual({
      catalogId: "acme/shop@1",
      components: {
        Card: {
          description: "A card",
          props: {
            type: "object",
            properties: {
              title: { type: "string", description: "The card title" },
            },
            required: ["title"],
          },
          events: {
            onSelect: {
              description: "The user picks it",
              parameters: NO_PARAMS,
            },
          },
          slots: { header: "single", body: "multiple" },
        },
      },
      functions: {},
    });
  });

  it("reads a Child ref as a single slot and keeps a nested component ref in the props", () => {
    const manifest = importComponent(
      "Tabs",
      componentEntry("Tabs", {
        tabs: dynamic({
          type: "array",
          items: dynamic({
            type: "object",
            properties: {
              title: dynamic({ type: "string" }),
              child: ref("ComponentId"),
            },
          }),
        }),
        footer: ref("Child"),
      }),
    );
    expect(manifest.slots).toStrictEqual({ footer: "single" });
    expect(manifest.props.properties).toStrictEqual({
      tabs: {
        type: "array",
        items: {
          type: "object",
          properties: { title: { type: "string" }, child: ref("ComponentId") },
        },
      },
    });
  });

  it("removes the dynamic wrapping at any depth and keeps every variant of a literal anyOf", () => {
    const manifest = importComponent(
      "Form",
      componentEntry("Form", {
        address: dynamic({
          type: "object",
          properties: {
            street: dynamic({ type: "string" }, "Street and number"),
            tags: dynamic({
              type: "array",
              items: dynamic({ type: "string" }),
            }),
          },
          additionalProperties: dynamic({ type: "number" }),
        }),
        size: dynamic({
          anyOf: [{ type: "string", enum: ["s", "m"] }, { type: "number" }],
        }),
        name: ref("DynamicString"),
        count: ref("DynamicNumber"),
        open: ref("DynamicBoolean"),
        labels: ref("DynamicStringList"),
        extra: { ...ref("DynamicValue"), description: "Anything" },
      }),
    );
    expect(manifest.props.properties).toStrictEqual({
      address: {
        type: "object",
        properties: {
          street: { type: "string", description: "Street and number" },
          tags: { type: "array", items: { type: "string" } },
        },
        additionalProperties: { type: "number" },
      },
      size: {
        anyOf: [{ type: "string", enum: ["s", "m"] }, { type: "number" }],
      },
      name: { type: "string" },
      count: { type: "number" },
      open: { type: "boolean" },
      labels: { type: "array", items: { type: "string" } },
      extra: { description: "Anything" },
    });
  });

  it("keeps the $defs of an entry with plain values and refs rebased to the props root", () => {
    const base = "#/components/acme~1Map";
    const manifest = importComponent(
      "acme/Map",
      componentEntry(
        "acme/Map",
        {
          home: dynamic({ $ref: `${base}/$defs/Address` }),
          self: dynamic({ $ref: base }),
        },
        {
          $defs: {
            Address: {
              type: "object",
              properties: { city: dynamic({ type: "string" }) },
            },
          },
        },
      ),
    );
    expect(manifest.props).toStrictEqual({
      type: "object",
      properties: {
        home: { $ref: "#/$defs/Address" },
        self: { $ref: "#" },
      },
      $defs: {
        Address: {
          type: "object",
          properties: { city: { type: "string" } },
        },
      },
    });
  });

  it("turns prefixItems back into a tuple with additionalItems", () => {
    const manifest = importComponent(
      "Chart",
      componentEntry("Chart", {
        point: dynamic({
          type: "array",
          prefixItems: [
            dynamic({ type: "number" }),
            dynamic({ type: "number" }),
          ],
          items: dynamic({ type: "string" }),
        }),
      }),
    );
    expect(manifest.props.properties).toStrictEqual({
      point: {
        type: "array",
        items: [{ type: "number" }, { type: "number" }],
        additionalItems: { type: "string" },
      },
    });
  });

  it("takes parameterOrder from the standard_ui extension, without unknown names", () => {
    const manifest = importComponent(
      "Button",
      componentEntry(
        "Button",
        {
          label: dynamic({ type: "string" }),
          onClick: ref("Action"),
          child: ref("ComponentId"),
        },
        {
          metadata: {
            extensions: {
              standard_ui: { order: ["child", "missing", "label"] },
            },
          },
        },
      ),
    );
    expect(manifest.parameterOrder).toStrictEqual(["child", "label"]);
  });

  it("takes parameterOrder from the property order when it is not the default", () => {
    const manifest = importComponent(
      "Button",
      componentEntry("Button", {
        child: ref("ComponentId"),
        label: dynamic({ type: "string" }),
        onClick: ref("Action"),
      }),
    );
    expect(manifest.parameterOrder).toStrictEqual([
      "child",
      "label",
      "onClick",
    ]);
  });

  it("reads a declared function with its callers, return type and user activation", () => {
    const base = "#/functions/score/properties/args";
    const manifest = importFunction(
      "score",
      functionEntry(
        "score",
        {
          type: "object",
          properties: {
            value: dynamic({ type: "number" }),
            weight: dynamic({ $ref: `${base}/$defs/Weight` }),
          },
          required: ["value"],
          $defs: { Weight: { type: "number", minimum: 0 } },
        },
        {
          description: "Scores a value",
          returnType: "number",
          allowedCallers: "rendererOrAgent",
          requiresUserActivation: true,
        },
      ),
    );
    expect(manifest).toStrictEqual({
      description: "Scores a value",
      parameters: {
        type: "object",
        properties: {
          value: { type: "number" },
          weight: { $ref: "#/$defs/Weight" },
        },
        required: ["value"],
        $defs: { Weight: { type: "number", minimum: 0 } },
      },
      returnType: "number",
      allowedCallers: "rendererOrAgent",
      requiresUserActivation: true,
    });
  });

  it("gives a function without args an empty object, and leaves out an unknown return type and a false activation", () => {
    const manifest = importFunction(
      "refresh",
      functionEntry("refresh", undefined, {
        returnType: "date",
        allowedCallers: "anyone",
        requiresUserActivation: false,
      }),
    );
    expect(manifest).toStrictEqual({ parameters: EMPTY_PARAMETERS });
  });

  it("gives back the built-in manifest for a built-in name with the built-in args", () => {
    const imported = importA2UICatalog({
      catalogId: "acme/test@1",
      components: {},
      functions: {
        email: functionEntry(
          "email",
          {
            type: "object",
            properties: { value: ref("DynamicString") },
            required: ["value"],
            additionalProperties: false,
          },
          { returnType: "validationResult", allowedCallers: "rendererOnly" },
        ),
        openUrl: functionEntry(
          "openUrl",
          {
            type: "object",
            properties: { url: ref("DynamicString") },
            required: ["url"],
            additionalProperties: false,
          },
          {
            returnType: "void",
            allowedCallers: "rendererOnly",
            requiresUserActivation: true,
          },
        ),
      },
    });
    expect(imported.functions).toStrictEqual({
      email: {
        description: GENERATIVE_UI_FUNCTIONS.email.description,
        parameters: { type: "object", description: "{ value: string }" },
        returnType: "validationResult",
        allowedCallers: "rendererOnly",
      },
      openUrl: {
        description: GENERATIVE_UI_FUNCTIONS.openUrl.description,
        parameters: { type: "object", description: "{ url: string }" },
        returnType: "void",
        allowedCallers: "rendererOnly",
        requiresUserActivation: true,
      },
    });
  });

  it("keeps the app schema of a function with a built-in name and other args", () => {
    const manifest = importFunction(
      "email",
      functionEntry(
        "email",
        {
          type: "object",
          properties: { to: dynamic({ type: "string" }) },
        },
        { returnType: "boolean", allowedCallers: "agentOnly" },
      ),
    );
    expect(manifest).toStrictEqual({
      parameters: {
        type: "object",
        properties: { to: { type: "string" } },
      },
      returnType: "boolean",
      allowedCallers: "agentOnly",
    });
  });

  it("reads a catalog shaped like Standard UI's catalogFromStandard output", () => {
    const imported = importA2UICatalog({
      catalogId: "standard/demo@1",
      title: "Demo",
      components: {
        Button: {
          type: "object",
          description: "A button",
          properties: {
            component: { const: "Button" },
            label: { type: "string" },
            variant: { type: "string", enum: ["primary", "ghost"] },
            icon: { $ref: `${COMMON}Child` },
            children: { $ref: `${COMMON}ChildList` },
            onPress: { $ref: `${COMMON}Action`, description: "Pressed" },
          },
          required: ["component", "label"],
          metadata: {
            extensions: {
              standard_ui: {
                bindable: ["label"],
                order: ["label", "icon"],
                events: {
                  onPress: {
                    params: {
                      type: "object",
                      properties: { id: { type: "string" } },
                    },
                  },
                },
              },
            },
          },
        },
      },
      functions: {
        greet: {
          type: "object",
          description: "Says hello",
          properties: {
            "@call": { const: "greet" },
            args: {
              type: "object",
              properties: { name: { type: "string" } },
              required: ["name"],
            },
          },
          required: ["@call", "args"],
          returnType: "string",
          allowedCallers: "rendererOrAgent",
        },
      },
    });
    expect(imported).toStrictEqual({
      catalogId: "standard/demo@1",
      components: {
        Button: {
          description: "A button",
          props: {
            type: "object",
            properties: {
              label: { type: "string" },
              variant: { type: "string", enum: ["primary", "ghost"] },
            },
            required: ["label"],
          },
          events: {
            onPress: {
              description: "Pressed",
              parameters: {
                type: "object",
                properties: { id: { type: "string" } },
              },
            },
          },
          slots: { icon: "single", children: "multiple" },
          parameterOrder: ["label", "icon"],
        },
      },
      functions: {
        greet: {
          description: "Says hello",
          parameters: {
            type: "object",
            properties: { name: { type: "string" } },
            required: ["name"],
          },
          returnType: "string",
          allowedCallers: "rendererOrAgent",
        },
      },
    });
  });

  it("throws a GenerativeUIError that names a component without its component const", () => {
    const read = () =>
      importComponent("Card", {
        type: "object",
        properties: { title: { type: "string" } },
      });
    expect(read).toThrow(GenerativeUIError);
    expect(read).toThrow(
      '[generativeUI] importA2UICatalog: component "Card" must have properties.component with const "Card".',
    );
  });

  it("throws a GenerativeUIError that names a function without @call", () => {
    const read = () =>
      importFunction("score", {
        type: "object",
        properties: { args: { type: "object" } },
      });
    expect(read).toThrow(GenerativeUIError);
    expect(read).toThrow(
      '[generativeUI] importA2UICatalog: function "score" must have properties["@call"] with const "score".',
    );
  });

  it("throws a GenerativeUIError for a catalog without a catalogId", () => {
    expect(() => importA2UICatalog({ components: {} })).toThrow(
      "[generativeUI] importA2UICatalog: the catalog must have a string catalogId.",
    );
  });
});
