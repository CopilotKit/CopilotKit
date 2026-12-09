import { describe, expect, it } from "vitest";
import { createGenerativeUI } from "../catalog/catalog";
import { exportA2UICatalog } from "../catalog/catalog-export";
import { validateOperation } from "../validate-operation";
import type { ValidateOperationOptions } from "../validate-operation";
import type { GenerativeUIManifest } from "../types";

const manifest: Pick<GenerativeUIManifest, "catalogId" | "components"> = {
  catalogId: "shop",
  components: {
    Button: {
      props: { type: "object", properties: { label: { type: "string" } } },
      events: { onClick: { parameters: { type: "object" } } },
    },
  },
};
const appFunctions = {
  addToCart: {
    parameters: { type: "object" },
    allowedCallers: "rendererOrAgent" as const,
  },
};
const setDataCall = {
  "@call": "setData",
  args: { path: "/view", value: "compact" },
};

/** A Button with `props` added or replaced. */
const button = (props: Record<string, unknown>) => ({
  version: "1.0",
  updateComponents: {
    surfaceId: "s1",
    components: [{ id: "b1", component: "Button", label: "Go", ...props }],
  },
});
const reasonOf = (
  op: unknown,
  options?: Partial<Omit<ValidateOperationOptions, "manifest">>,
) => {
  const result = validateOperation(op, {
    manifest,
    knownSurfaces: new Set(["s1"]),
    ...options,
  });
  return result.ok ? "ok" : result.reason;
};

describe("setData in the validator", () => {
  it.each([
    ["with the app functions", { functions: appFunctions }],
    ["without the app functions", {}],
  ])("accepts setData as the functionCall of an event %s", (_case, options) => {
    expect(
      reasonOf(button({ onClick: { functionCall: setDataCall } }), options),
    ).toBe("ok");
  });

  it("rejects setData as a prop value, and leaves it out of the value functions", () => {
    const reason = reasonOf(button({ label: setDataCall }));
    expect(reason).toContain(
      'component "b1": label: "setData" runs only from an event; a data prop can call only @index and the built-in functions (',
    );
    const valueFunctions = reason.slice(reason.indexOf("("));
    expect(valueFunctions).toContain("calc");
    expect(valueFunctions).not.toContain("setData");
  });
});

describe("setData in the exported A2UI catalog", () => {
  const catalog = exportA2UICatalog(
    createGenerativeUI({ id: "test", components: {} }),
  );
  const entry = catalog.functions.setData;

  it("lists setData with the CopilotKit functions, for the UI and a user gesture only", () => {
    const names = Object.keys(catalog.functions);
    expect(names).toEqual(
      expect.arrayContaining(["openUrl", "calc", "series", "setData"]),
    );
    expect(entry).toMatchObject({
      returnType: "void",
      allowedCallers: "rendererOnly",
      requiresUserActivation: true,
      required: ["@call", "args"],
    });
  });

  it("takes a required path and a value of any type", () => {
    expect(entry?.properties).toEqual({
      "@call": { const: "setData" },
      args: {
        type: "object",
        properties: {
          path: { $ref: "common_types.json#/$defs/DynamicString" },
          value: { $ref: "common_types.json#/$defs/DynamicValue" },
        },
        required: ["path", "value"],
        additionalProperties: false,
      },
    });
  });

  it("tells the model to use setData from an event, with an example", () => {
    expect(entry?.description).toContain("Only from an event");
    expect(entry?.description).toContain(
      '{"functionCall":{"@call":"setData","args":{"path":"/view","value":"compact"}}}',
    );
  });
});
