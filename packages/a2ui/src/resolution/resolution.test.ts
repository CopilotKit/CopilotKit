import { afterEach, describe, expect, it, vi } from "vitest";
import { basicCatalog, basicCatalogV09 } from "../catalogs/basic/catalog";
import { A2uiExpressionError } from "../errors";
import { ComponentModel } from "../state/component-model";
import { SurfaceModel } from "../state/surface-model";
import type {
  A2uiErrorPayload,
  A2uiWarningPayload,
  ActionPayload,
} from "../state/surface-model";
import type { Action, CheckRule, ProtocolVersion } from "../types";
import {
  ComponentContext,
  evaluateChecks,
  subscribeChecks,
} from "./component-context";
import { DataContext, MAX_DYNAMIC_VALUE_DEPTH } from "./data-context";
import {
  MAX_EXPRESSION_PARTS,
  MAX_EXPRESSION_TEMPLATE_LENGTH,
  parseTemplate,
} from "./expression";

const DATA = {
  title: "Inbox",
  price: 1234.5,
  user: { name: "Ada" },
  items: [{ name: "first" }, { name: "second" }],
};

function createSurface(version: ProtocolVersion = "v1.0") {
  const surface = new SurfaceModel(
    "main",
    version === "v1.0" ? basicCatalog : basicCatalogV09,
    { version },
  );
  surface.dataModel.set("/", DATA);
  const errors: A2uiErrorPayload[] = [];
  const warnings: A2uiWarningPayload[] = [];
  const actions: ActionPayload[] = [];
  surface.onError.subscribe((error) => void errors.push(error));
  surface.onWarning.subscribe((warning) => void warnings.push(warning));
  surface.onAction.subscribe((action) => void actions.push(action));
  return {
    surface,
    errors,
    warnings,
    actions,
    root: new DataContext(surface, "/"),
  };
}

function addButton(surface: SurfaceModel, id = "button") {
  surface.componentsModel.addComponent(new ComponentModel(id, "Button", {}));
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("parseTemplate", () => {
  it("parses paths, nested calls and literals into v1.0 nodes", () => {
    expect(
      parseTemplate(
        "Total: ${formatNumber(value: ${/price}, decimals: 2)} for ${user/name}",
        "v1.0",
      ),
    ).toEqual([
      "Total: ",
      {
        "@call": "formatNumber",
        args: { value: { "@path": "/price" }, decimals: 2 },
      },
      " for ",
      { "@path": "user/name" },
    ]);
  });

  it("uses the v0.9 dialect for v0.9", () => {
    expect(
      parseTemplate(
        "${pluralize(value: ${count}, one: 'item', other: \"items\")}",
        "v0.9",
      ),
    ).toEqual([
      {
        call: "pluralize",
        args: { value: { path: "count" }, one: "item", other: "items" },
      },
    ]);
  });

  it("reads \\${ as a literal ${", () => {
    expect(parseTemplate("Cost \\${/price} is ${/price}", "v1.0")).toEqual([
      "Cost ",
      "${",
      "/price} is ",
      { "@path": "/price" },
    ]);
  });

  it.each([
    ["an unclosed block", "Hi ${/user/name"],
    ["a missing argument colon", "${formatNumber(value ${/price})}"],
    ["an unclosed string", "${'abc}"],
    ["a system name without a call", "${@index}"],
    [
      "a template over the length cap",
      "x".repeat(MAX_EXPRESSION_TEMPLATE_LENGTH + 1),
    ],
    ["a template over the parts cap", "${a}".repeat(MAX_EXPRESSION_PARTS + 1)],
  ])("rejects %s", (_name, template) => {
    expect(() => parseTemplate(template, "v1.0")).toThrow(A2uiExpressionError);
  });
});

describe("DataContext bindings", () => {
  it("resolves relative paths against nested contexts and absolute paths against the root", () => {
    const { root } = createSurface();
    const item = root.nested("items").nested("1");

    expect(item.path).toBe("/items/1");
    expect(item.resolveDynamicValue({ "@path": "name" })).toBe("second");
    expect(item.resolveDynamicValue({ "@path": "/title" })).toBe("Inbox");
    expect(item.resolveDynamicValue({ "@path": "." })).toEqual({
      name: "second",
    });
  });

  it("reads v0.9 bindings on a v0.9 surface and leaves v1.0 keys as literals", () => {
    const { root } = createSurface("v0.9");

    expect(root.resolveDynamicValue({ path: "user/name" })).toBe("Ada");
    expect(root.resolveDynamicValue({ "@path": "/title" })).toEqual({
      "@path": "/title",
    });
  });

  it("resolves bindings inside literal arrays and objects, and keeps a static value's identity", () => {
    const { root } = createSurface();
    const literal = { label: "fixed", tags: ["a"] };

    expect(
      root.resolveDynamicValue({ label: { "@path": "/title" }, "@@kind": "x" }),
    ).toEqual({ label: "Inbox", "@kind": "x" });
    expect(root.resolveDynamicValue(literal)).toBe(literal);
  });

  it("writes relative to its path", () => {
    const { surface, root } = createSurface();

    root.nested("items/0").set("name", "renamed");

    expect(surface.dataModel.get("/items/0/name")).toBe("renamed");
  });

  it("warns once per missing path", () => {
    const { root, warnings } = createSurface();

    expect(root.resolveDynamicValue({ "@path": "/missing" })).toBeUndefined();
    root.resolveDynamicValue({ "@path": "/missing" });

    expect(warnings).toEqual([
      expect.objectContaining({
        code: "MISSING_DATA_BINDING",
        path: "/missing",
        surfaceId: "main",
      }),
    ]);
  });

  it("reports a value nested deeper than the cap", () => {
    const { root, errors } = createSurface();
    let deep: unknown = "leaf";
    for (let i = 0; i <= MAX_DYNAMIC_VALUE_DEPTH; i++) deep = [deep];

    root.resolveDynamicValue(deep);

    expect(errors.map((error) => error.code)).toEqual(["EXPRESSION_ERROR"]);
  });
});

describe("DataContext function calls", () => {
  it("calls catalog functions with bound args", () => {
    const { root } = createSurface();

    expect(
      root.resolveDynamicValue({
        "@call": "formatNumber",
        args: { value: { "@path": "/price" }, decimals: 2 },
      }),
    ).toBe("1,234.50");
  });

  it("expands formatString templates, including nested calls and escapes", () => {
    const { root } = createSurface();
    const value =
      "Hi ${/user/name}, total ${formatNumber(value: ${/price}, decimals: 1)} (\\${kept})";

    expect(
      root.resolveDynamicValue({ "@call": "formatString", args: { value } }),
    ).toBe("Hi Ada, total 1,234.5 (${kept})");
  });

  it("expands v0.9 formatString templates relative to the item", () => {
    const { root } = createSurface("v0.9");

    expect(
      root.nested("items/0").resolveDynamicValue({
        call: "formatString",
        args: { value: "Item: ${name}" },
      }),
    ).toBe("Item: first");
  });

  it("returns the template index for @index, from the path or an explicit index", () => {
    const { surface, root } = createSurface();
    const call = { "@call": "@index", args: { offset: 1 } };

    expect(root.nested("items/1").resolveDynamicValue(call)).toBe(2);
    expect(new DataContext(surface, "/rows", 4).resolveDynamicValue(call)).toBe(
      5,
    );
    expect(
      root.nested("items/0").resolveDynamicValue({
        "@call": "formatString",
        args: { value: "Row ${@index(offset: 1)}" },
      }),
    ).toBe("Row 1");
  });

  it("reports @index outside a template", () => {
    const { root, errors } = createSurface();

    expect(root.resolveDynamicValue({ "@call": "@index" })).toBeUndefined();
    expect(errors).toEqual([
      expect.objectContaining({
        code: "EXPRESSION_ERROR",
        expression: "@index",
      }),
    ]);
  });

  it("reports an unknown function and resolves it to undefined", () => {
    const { root, errors } = createSurface();

    expect(
      root.resolveDynamicValue({ "@call": "nope", args: {} }),
    ).toBeUndefined();
    expect(errors).toEqual([
      expect.objectContaining({
        code: "EXPRESSION_ERROR",
        expression: "nope",
        surfaceId: "main",
      }),
    ]);
  });

  it("renders an unknown function inside a template as empty text", () => {
    const { root, errors } = createSurface();

    expect(
      root.resolveDynamicValue({
        "@call": "formatString",
        args: { value: "a${nope()}b" },
      }),
    ).toBe("ab");
    expect(errors).toHaveLength(1);
  });
});

describe("subscribeDynamicValue", () => {
  it("calls onChange only when the result changes, and stops after unsubscribe", () => {
    const { surface, root } = createSurface();
    surface.dataModel.set("/n", 1);
    const onChange = vi.fn();
    const sub = root.subscribeDynamicValue(
      { "@call": "not", args: { value: { "@path": "/n" } } },
      onChange,
    );

    surface.dataModel.set("/n", 2);
    surface.dataModel.set("/title", "Other");
    expect(onChange).not.toHaveBeenCalled();

    surface.dataModel.set("/n", 0);
    expect(onChange.mock.calls).toEqual([[true]]);
    expect(sub.value).toBe(true);

    sub.unsubscribe();
    surface.dataModel.set("/n", 5);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("follows the paths that template parts read", () => {
    const { surface, root } = createSurface();
    const onChange = vi.fn();
    const sub = root.subscribeDynamicValue(
      { "@call": "formatString", args: { value: "Hi ${/user/name}" } },
      onChange,
    );

    surface.dataModel.set("/user/name", "Grace");

    expect(sub.value).toBe("Hi Grace");
    expect(onChange.mock.calls).toEqual([["Hi Grace"]]);
  });
});

describe("ComponentContext.dispatchAction", () => {
  it("sends the full v1.0 payload with resolved context and userMessage", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T10:00:00.000Z"));
    const { surface, root, actions } = createSurface();
    addButton(surface);
    const context = new ComponentContext(surface, "button", "/items/1", root);
    const action: Action = {
      event: {
        name: "select",
        context: {
          item: { "@path": "name" },
          row: { "@call": "@index" },
          fixed: 7,
        },
        userMessage: {
          "@call": "formatString",
          args: { value: "Picked ${name}" },
        },
      },
    };

    await context.dispatchAction(action, { trace: "t1" });

    expect(actions).toEqual([
      {
        name: "select",
        surfaceId: "main",
        sourceComponentId: "button",
        timestamp: "2026-12-21T10:00:00.000Z",
        context: { item: "second", row: 1, fixed: 7 },
        catalogId:
          "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
        userMessage: "Picked second",
        metadata: { trace: "t1" },
      },
    ]);
  });

  it("sends a v0.9 event with the v0.9 catalog id", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T10:00:00.000Z"));
    const { surface, actions } = createSurface("v0.9");
    addButton(surface);
    const context = new ComponentContext(surface, "button");

    await context.dispatchAction({
      event: { name: "greet", context: { who: { path: "/user/name" } } },
    });

    expect(actions).toEqual([
      {
        name: "greet",
        surfaceId: "main",
        sourceComponentId: "button",
        timestamp: "2026-12-21T10:00:00.000Z",
        context: { who: "Ada" },
        catalogId:
          "https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json",
      },
    ]);
  });

  it("reports an event whose userMessage is not a string and sends nothing", async () => {
    const { surface, actions, errors } = createSurface();
    addButton(surface);

    await new ComponentContext(surface, "button").dispatchAction({
      event: { name: "x", userMessage: { "@path": "/price" } },
    });

    expect(actions).toEqual([]);
    expect(errors.map((error) => error.code)).toEqual(["INVALID_ACTION"]);
  });

  it("throws for a component that is not on the surface", () => {
    const { surface } = createSurface();

    expect(() => new ComponentContext(surface, "ghost")).toThrow(
      "Component not found: ghost",
    );
  });
});

describe("openUrl gating", () => {
  const openUrl = {
    "@call": "openUrl",
    args: { url: "https://example.com/docs" },
  } as const;

  it("refuses to run without user activation", () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const { root, errors } = createSurface();

    root.resolveDynamicValue(openUrl);

    expect(open).not.toHaveBeenCalled();
    expect(errors).toEqual([
      expect.objectContaining({
        code: "EXPRESSION_ERROR",
        expression: "openUrl",
      }),
    ]);
  });

  it("runs as a functionCall action inside dispatchAction and sends no event", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const { surface, actions } = createSurface();
    addButton(surface);

    await new ComponentContext(surface, "button").dispatchAction({
      functionCall: openUrl,
    });

    expect(open.mock.calls).toEqual([
      ["https://example.com/docs", "_blank", "noopener,noreferrer"],
    ]);
    expect(actions).toEqual([]);
  });

  it("runs a v0.9 functionCall action", () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const { root } = createSurface("v0.9");

    root.resolveAction({
      functionCall: { call: "openUrl", args: { url: { path: "/link" } } },
    });
    root.set("/link", "mailto:ada@example.com");
    root.resolveAction({
      functionCall: { call: "openUrl", args: { url: { path: "/link" } } },
    });

    expect(open.mock.calls).toEqual([
      ["mailto:ada@example.com", "_blank", "noopener,noreferrer"],
    ]);
  });
});

describe("checks", () => {
  const requiredEmail: CheckRule = {
    condition: { "@call": "required", args: { value: { "@path": "/email" } } },
  };

  it("collects the messages of failed checks", () => {
    const { surface, root } = createSurface();
    surface.dataModel.set("/email", "");
    surface.dataModel.set("/agreed", false);

    expect(
      evaluateChecks(
        [
          requiredEmail,
          { condition: { "@path": "/agreed" }, message: "Accept the terms" },
          { condition: true, message: "never shown" },
        ],
        root,
      ),
    ).toEqual({
      valid: false,
      messages: ["This field is required.", "Accept the terms"],
    });
  });

  it("prefers the rule message over a function's message", () => {
    const { surface, root } = createSurface();
    surface.dataModel.set("/email", "");

    expect(
      evaluateChecks(
        [{ ...requiredEmail, message: "Email is required" }],
        root,
      ),
    ).toEqual({ valid: false, messages: ["Email is required"] });
  });

  it("uses the message of a result read from a path, and ignores warnings", () => {
    const { surface, root } = createSurface();
    surface.dataModel.set("/server", { valid: false, message: "Name taken" });
    surface.dataModel.set("/hint", {
      valid: false,
      message: "Short",
      severity: "warning",
    });

    expect(
      evaluateChecks(
        [
          { condition: { "@path": "/server" }, message: "fallback" },
          { condition: { "@path": "/hint" } },
        ],
        root,
      ),
    ).toEqual({ valid: false, messages: ["Name taken"] });
  });

  it("treats no checks as valid", () => {
    const { root } = createSurface();

    expect(evaluateChecks(undefined, root)).toEqual({
      valid: true,
      messages: [],
    });
  });

  it("reports check changes after data writes", () => {
    const { surface, root } = createSurface();
    surface.dataModel.set("/email", "");
    const onChange = vi.fn();
    const sub = subscribeChecks([requiredEmail], root, onChange);

    surface.dataModel.set("/email", "ada@example.com");

    expect(sub.value).toEqual({ valid: true, messages: [] });
    expect(onChange.mock.calls).toEqual([[{ valid: true, messages: [] }]]);
    sub.unsubscribe();
    surface.dataModel.set("/email", "");
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});
