import { afterEach, describe, expect, it } from "vitest";
import { Catalog } from "../catalog/catalog";
import { coerceToString } from "../functions/basic-functions";
import { ComponentModel } from "../state/component-model";
import { SurfaceModel } from "../state/surface-model";
import type { A2uiErrorPayload, ActionPayload } from "../state/surface-model";
import type { ProtocolVersion } from "../types";
import { asNumber, asStringArray, el, safeUrl, setAttr, setText } from "./bind";
import { renderSurface } from "./renderer";
import type { DomCatalog, DomComponentRenderer } from "./renderer";

const CHILD_LIST = { $ref: "common_types.json#/$defs/ChildList" };

const catalog = new Catalog("test", [
  {
    name: "Box",
    schema: { type: "object", properties: { children: CHILD_LIST } },
  },
  {
    name: "Label",
    schema: {
      type: "object",
      properties: { text: {}, tone: { type: "string", default: "plain" } },
    },
  },
  { name: "Field", schema: { type: "object" } },
  { name: "Act", schema: { type: "object" } },
  { name: "Boom", schema: { type: "object" } },
]);

const Box: DomComponentRenderer = (ctx) =>
  el(
    ctx.document,
    "div",
    { class: "box" },
    ctx.renderChildList(ctx.props.children),
  );

const Label: DomComponentRenderer = (ctx) => {
  const span = el(ctx.document, "span", { class: "label" });
  ctx.prop("text", (text) => setText(span, text));
  ctx.prop("tone", (tone) => setAttr(span, "data-tone", coerceToString(tone)));
  return span;
};

const Field: DomComponentRenderer = (ctx) => {
  const id = ctx.uniqueId("input");
  const input = el(ctx.document, "input", { id });
  const label = el(ctx.document, "label", { for: ctx.uniqueId("input") }, [
    "Name",
  ]);
  ctx.bind(ctx.props.value, (value) => {
    input.value = coerceToString(value);
  });
  ctx.checks((result) => setAttr(input, "aria-invalid", !result.valid));
  input.addEventListener("input", () =>
    ctx.write(ctx.props.value, input.value),
  );
  ctx.setAccessibilityTarget(input);
  return el(ctx.document, "div", { class: "field" }, [label, input]);
};

const Act: DomComponentRenderer = (ctx) => {
  const button = el(ctx.document, "button", { type: "button" }, ["Go"]);
  button.addEventListener("click", () => void ctx.dispatch(ctx.props.action));
  return button;
};

const Boom: DomComponentRenderer = () => {
  throw new Error("kaboom");
};

const components: DomCatalog = { Box, Label, Field, Act, Boom };

type Props = Record<string, unknown>;

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  cleanups = [];
});

function setup(version: ProtocolVersion = "v1.0", data: Props = {}) {
  const surface = new SurfaceModel("main", catalog, { version });
  surface.dataModel.set("/", data);
  const errors: A2uiErrorPayload[] = [];
  const actions: ActionPayload[] = [];
  surface.onError.subscribe((error) => void errors.push(error));
  surface.onAction.subscribe((action) => void actions.push(action));
  const container = document.createElement("div");
  document.body.append(container);
  const add = (id: string, type: string, props: Props = {}) =>
    surface.componentsModel.addComponent(new ComponentModel(id, type, props));
  const update = (id: string, props: Props) =>
    surface.componentsModel.get(id)?.applyUpdate(props, undefined);
  const render = () => {
    const view = renderSurface(surface, container, { components });
    cleanups.push(() => {
      view.dispose();
      container.remove();
    });
    return view;
  };
  const query = (selector: string) => container.querySelector(selector);
  const queryAs = <T extends Element>(selector: string, type: new () => T) => {
    const found = container.querySelector(selector);
    if (!(found instanceof type))
      throw new Error(`No ${type.name} at ${selector}`);
    return found;
  };
  const texts = (selector = ".label") =>
    [...container.querySelectorAll(selector)].map((node) => node.textContent);
  return {
    surface,
    errors,
    actions,
    container,
    add,
    update,
    render,
    query,
    queryAs,
    texts,
  };
}

describe("renderSurface", () => {
  it("renders an empty surface wrapper until the root exists, then the root", () => {
    const { add, render, container, texts } = setup();
    const view = render();
    expect(view.element.className).toBe("a2ui-surface");
    expect(view.element.dataset.surfaceId).toBe("main");
    expect(container.textContent).toBe("");

    add("root", "Label", { text: "Hello" });

    expect(texts()).toEqual(["Hello"]);
  });

  it("renders a child list of ids and children created later", () => {
    const { add, render, texts } = setup();
    add("root", "Box", { children: ["a", "b"] });
    add("a", "Label", { text: "A" });
    render();
    expect(texts()).toEqual(["A"]);

    add("b", "Label", { text: "B" });

    expect(texts()).toEqual(["A", "B"]);
  });

  it("renders one template child per array item and follows the array length", () => {
    const { add, render, surface, texts, query } = setup("v1.0", {
      items: [{ name: "x" }, { name: "y" }],
    });
    add("root", "Box", { children: { componentId: "item", path: "/items" } });
    add("item", "Label", { text: { "@path": "name" } });
    render();
    expect(texts()).toEqual(["x", "y"]);
    const first = query(".label");

    surface.dataModel.set("/items/2", { name: "z" });
    expect(texts()).toEqual(["x", "y", "z"]);
    expect(query(".label")).toBe(first);

    surface.dataModel.set("/items", [{ name: "only" }]);
    expect(texts()).toEqual(["only"]);
  });

  it("updates only the bound text on a data change", () => {
    const { add, render, surface, query } = setup("v1.0", { name: "Ada" });
    add("root", "Box", { children: ["name"] });
    add("name", "Label", { text: { "@path": "/name" } });
    render();
    const box = query(".box");
    const label = query(".label");

    surface.dataModel.set("/name", "Grace");

    expect(query(".box")).toBe(box);
    expect(query(".label")).toBe(label);
    expect(label?.textContent).toBe("Grace");
  });

  it("re-renders an updated component in place and keeps the other elements", () => {
    const { add, update, render, query, texts } = setup();
    add("root", "Box", { children: ["a", "b"] });
    add("a", "Label", { text: "A" });
    add("b", "Label", { text: "B" });
    render();
    const box = query(".box");
    const [a, b] = box?.children ?? [];

    update("a", { text: "A2" });
    const a2 = box?.children[0];
    expect(texts()).toEqual(["A2", "B"]);
    expect(a2).not.toBe(a);
    expect(query(".box")).toBe(box);
    expect(box?.children[1]).toBe(b);

    update("root", { children: ["b", "a"] });
    const reordered = query(".box");
    expect(texts()).toEqual(["B", "A2"]);
    expect(reordered).not.toBe(box);
    expect([...(reordered?.children ?? [])]).toEqual([b, a2]);
  });

  it("removes a deleted component and renders it again when it comes back", () => {
    const { add, render, surface, texts } = setup();
    add("root", "Box", { children: ["a"] });
    add("a", "Label", { text: "A" });
    render();

    surface.componentsModel.removeComponent("a");
    expect(texts()).toEqual([]);

    add("a", "Label", { text: "back" });
    expect(texts()).toEqual(["back"]);
  });

  it("renders an unknown type as a note with its type name", () => {
    const { add, render, query } = setup();
    add("root", "Chart");
    render();

    const note = query(".a2ui-unknown");
    expect(note?.getAttribute("role")).toBe("note");
    expect(note?.textContent).toBe("Unknown component: Chart");
  });

  it("does not treat Object.prototype keys as component types", () => {
    const { add, render, query } = setup();
    add("root", "constructor");
    render();

    expect(query(".a2ui-unknown")?.textContent).toBe(
      "Unknown component: constructor",
    );
  });

  it("shows an error box for a throwing renderer, reports it, and keeps the siblings", () => {
    const { add, render, query, texts, errors } = setup();
    add("root", "Box", { children: ["bad", "ok"] });
    add("bad", "Boom");
    add("ok", "Label", { text: "fine" });
    render();

    expect(query(".a2ui-error")?.getAttribute("role")).toBe("alert");
    expect(texts()).toEqual(["fine"]);
    expect(errors).toEqual([
      { code: "RENDER_ERROR", message: "kaboom", surfaceId: "main" },
    ]);
  });

  it("shows an error box for a component that contains itself", () => {
    const { add, render, query, errors } = setup();
    add("root", "Box", { children: ["root"] });
    render();

    expect(query(".a2ui-error")).not.toBeNull();
    expect(errors.map((error) => error.code)).toEqual(["RECURSION_ERROR"]);
  });

  it.each([
    ["v1.0", { "@path": "/name" }],
    ["v0.9", { path: "/name" }],
  ] as const)("writes input back to the bound path on %s", (version, value) => {
    const { add, render, surface, queryAs, texts } = setup(version, {
      name: "Ada",
    });
    add("root", "Box", { children: ["field", "echo"] });
    add("field", "Field", { value });
    add("echo", "Label", { text: value });
    render();
    const input = queryAs("input", HTMLInputElement);
    expect(input.value).toBe("Ada");

    input.value = "Grace";
    input.dispatchEvent(new Event("input"));

    expect(surface.dataModel.get("/name")).toBe("Grace");
    expect(texts()).toEqual(["Grace"]);
  });

  it("does not write back a literal value", () => {
    const { add, render, surface, queryAs } = setup("v1.0", { name: "Ada" });
    add("root", "Field", { value: "literal" });
    render();
    const input = queryAs("input", HTMLInputElement);

    input.value = "typed";
    input.dispatchEvent(new Event("input"));

    expect(surface.dataModel.get("/")).toEqual({ name: "Ada" });
  });

  it("links a label to its input with a unique id per component", () => {
    const { add, render, container } = setup();
    add("root", "Box", { children: ["one", "two"] });
    add("one", "Field", { value: "a" });
    add("two", "Field", { value: "b" });
    render();

    const inputs = [...container.querySelectorAll("input")];
    const labels = [...container.querySelectorAll("label")];
    expect(labels.map((label) => label.htmlFor)).toEqual(
      inputs.map((input) => input.id),
    );
    expect(new Set(inputs.map((input) => input.id)).size).toBe(2);
  });

  it("reports check results and follows the data", () => {
    const { add, render, surface, query } = setup("v1.0", { name: "" });
    add("root", "Field", {
      value: { "@path": "/name" },
      "@checks": [{ condition: { "@path": "/name" }, message: "Required" }],
    });
    render();
    expect(query("input")?.getAttribute("aria-invalid")).toBe("");

    surface.dataModel.set("/name", "true");

    expect(query("input")?.hasAttribute("aria-invalid")).toBe(false);
  });

  it("dispatches a resolved action to surface.onAction on click", async () => {
    const { add, render, queryAs, actions } = setup("v1.0", { who: "Ada" });
    add("root", "Act", {
      action: {
        event: { name: "greet", context: { who: { "@path": "/who" } } },
      },
    });
    render();

    queryAs("button", HTMLButtonElement).click();
    await Promise.resolve();

    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      name: "greet",
      surfaceId: "main",
      sourceComponentId: "root",
      context: { who: "Ada" },
    });
  });

  it("reports an invalid action instead of throwing", () => {
    const { add, render, queryAs, errors, actions } = setup();
    add("root", "Act", { action: "nope" });
    render();

    queryAs("button", HTMLButtonElement).click();

    expect(actions).toEqual([]);
    expect(errors.map((error) => error.code)).toEqual(["INVALID_ACTION"]);
  });

  it("uses the catalog schema default for an absent prop", () => {
    const { add, render, query } = setup();
    add("root", "Box", { children: ["a", "b"] });
    add("a", "Label", { text: "A" });
    add("b", "Label", { text: "B", tone: "loud" });
    render();

    const tones = [...(query(".box")?.children ?? [])].map((node) =>
      node.getAttribute("data-tone"),
    );
    expect(tones).toEqual(["plain", "loud"]);
  });

  it("sets flex-grow from a numeric weight", () => {
    const { add, render, queryAs } = setup();
    add("root", "Label", { text: "A", weight: 2 });
    render();

    expect(queryAs(".label", HTMLElement).style.flexGrow).toBe("2");
  });

  it("binds the accessibility label and names a generic element as a group", () => {
    const { add, render, surface, query } = setup("v1.0", { title: "Profile" });
    add("root", "Box", {
      children: [],
      "@accessibility": {
        label: { "@path": "/title" },
        description: "Your data",
      },
    });
    render();
    const box = query(".box");
    expect(box?.getAttribute("role")).toBe("group");
    expect(box?.getAttribute("aria-label")).toBe("Profile");
    expect(box?.getAttribute("aria-description")).toBe("Your data");

    surface.dataModel.set("/title", "Account");

    expect(box?.getAttribute("aria-label")).toBe("Account");
  });

  it("labels the accessibility target the component chose", () => {
    const { add, render, query } = setup("v0.9");
    add("root", "Field", { value: "x", accessibility: { label: "Email" } });
    render();

    expect(query("input")?.getAttribute("aria-label")).toBe("Email");
    expect(query(".field")?.hasAttribute("aria-label")).toBe(false);
  });

  it("hides a subtree from assistive technology with accessibility.hidden", () => {
    const { add, render, query } = setup();
    add("root", "Label", { text: "A", "@accessibility": { hidden: true } });
    render();

    expect(query(".label")?.getAttribute("aria-hidden")).toBe("true");
    expect(query(".label")?.hasAttribute("inert")).toBe(true);
  });

  it("stops every update after dispose", () => {
    const { add, update, render, surface, container } = setup("v1.0", {
      name: "Ada",
    });
    add("root", "Box", { children: { componentId: "item", path: "/items" } });
    add("item", "Label", { text: { "@path": "/name" } });
    surface.dataModel.set("/items", [1]);
    const view = render();
    const label = container.querySelector(".label");

    view.dispose();
    surface.dataModel.set("/name", "Grace");
    surface.dataModel.set("/items", [1, 2]);
    update("item", { text: "changed" });
    add("late", "Label");

    expect(container.children).toHaveLength(0);
    expect(view.element.isConnected).toBe(false);
    expect(label?.textContent).toBe("Ada");
    expect(view.element.querySelectorAll(".label")).toHaveLength(1);
  });
});

describe("dom helpers", () => {
  it("el sets attributes and text children without parsing HTML", () => {
    const node = el(document, "p", { class: "x", hidden: true, title: null }, [
      "<b>bold</b>",
    ]);

    expect(node.outerHTML).toBe(
      '<p class="x" hidden="">&lt;b&gt;bold&lt;/b&gt;</p>',
    );
  });

  it("refuses inline event handler attributes", () => {
    expect(() => el(document, "img", { onerror: "alert(1)" })).toThrow(
      "Refusing to set the event handler attribute 'onerror'.",
    );
  });

  it.each([
    ["https://a.test/x.png", "media", "https://a.test/x.png"],
    ["  /img/x.png ", "media", "/img/x.png"],
    ["blob:https://a.test/1", "media", "blob:https://a.test/1"],
    ["data:image/png;base64,AA", "media", "data:image/png;base64,AA"],
    ["data:text/html,<script>", "media", undefined],
    ["javascript:alert(1)", "link", undefined],
    ["java\tscript:alert(1)", "link", undefined],
    ["mailto:a@b.test", "link", "mailto:a@b.test"],
    ["mailto:a@b.test", "media", undefined],
    ["blob:https://a.test/1", "link", undefined],
    ["data:image/png;base64,AA", "link", undefined],
  ] as const)("safeUrl(%j, %s) is %j", (url, kind, expected) => {
    expect(safeUrl(url, kind)).toBe(expected);
  });

  it("coerces resolved values", () => {
    expect([
      asNumber(3),
      asNumber("4.5"),
      asNumber(""),
      asNumber("x"),
      asNumber(Infinity),
    ]).toEqual([3, 4.5, undefined, undefined, undefined]);
    expect(asStringArray(["a", 1, "b"])).toEqual(["a", "b"]);
    expect(asStringArray("a")).toEqual([]);
  });
});
