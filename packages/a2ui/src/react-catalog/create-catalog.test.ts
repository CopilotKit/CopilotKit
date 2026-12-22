import { act, fireEvent } from "@testing-library/react";
import { createElement, useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { a2uiRenderer } from "../dom/generative-ui-renderer";
import type {
  A2uiGenerativeUIRenderer,
  A2uiRendererProps,
} from "../dom/generative-ui-renderer";
import type { ComponentInstance } from "../types";
import { createCatalog } from "./create-catalog";
import type { CatalogDefinitions } from "./create-catalog";
import {
  ActionSchemaV1,
  ChildListSchemaV1,
  DynamicStringSchemaV1,
} from "./schemas";

const SURFACE = "s";

const definitions = {
  Greeting: {
    description: "Greets someone",
    props: z.object({
      name: DynamicStringSchemaV1,
      tone: z.string().optional(),
    }),
  },
  NameField: { props: z.object({ value: DynamicStringSchemaV1 }) },
  SaveButton: {
    props: z.object({ label: z.string(), action: ActionSchemaV1 }),
  },
  Frame: {
    props: z.object({ child: z.string(), title: z.string().optional() }),
  },
  Panel: { props: z.object({ items: ChildListSchemaV1 }) },
  Rows: {
    props: z.object({
      rows: z.array(z.object({ label: DynamicStringSchemaV1 })),
    }),
  },
} satisfies CatalogDefinitions;

const unmounted = vi.fn();

const catalog = createCatalog(definitions, {
  Greeting: ({ props }) => {
    useEffect(() => unmounted, []);
    const tone = props.tone ? ` (${props.tone})` : "";
    return createElement(
      "p",
      { className: "greeting" },
      `Hello, ${props.name}${tone}`,
    );
  },
  NameField: ({ props }) =>
    createElement("input", {
      className: "name-field",
      value: props.value,
      onChange: (event: { target: { value: string } }) =>
        props.setValue(event.target.value),
    }),
  SaveButton: ({ props }) =>
    createElement(
      "button",
      { className: "save", onClick: () => void props.action() },
      props.label,
    ),
  Frame: ({ props, children }) =>
    createElement(
      "section",
      { className: "frame", title: props.title },
      children(props.child),
    ),
  Panel: ({ props, children }) =>
    createElement(
      "ul",
      { className: "panel" },
      props.items.map((item) =>
        typeof item === "string"
          ? children(item)
          : children(item.id, item.basePath),
      ),
    ),
  Rows: ({ props }) =>
    createElement(
      "div",
      { className: "rows" },
      props.rows.map((row, index) =>
        createElement(
          "button",
          { key: index, onClick: () => row.setLabel("Changed") },
          row.label,
        ),
      ),
    ),
});

const operations = (
  catalogId: string,
  components: ComponentInstance[],
  data?: unknown,
) => [
  { version: "1.0", createSurface: { surfaceId: SURFACE, catalogId } },
  { version: "1.0", updateComponents: { surfaceId: SURFACE, components } },
  ...(data === undefined
    ? []
    : [
        {
          version: "1.0",
          updateDataModel: { surfaceId: SURFACE, path: "/", value: data },
        },
      ]),
];

/** Runs `fn` inside `act` and returns its result. */
function inAct<T>(fn: () => T) {
  let result!: T;
  act(() => {
    result = fn();
  });
  return result;
}

function mount(renderer: A2uiGenerativeUIRenderer, ops: readonly unknown[]) {
  const element = document.createElement("div");
  document.body.append(element);
  const sendAction = vi.fn<A2uiRendererProps["sendAction"]>();
  const reportError = vi.fn<A2uiRendererProps["reportError"]>();
  const props = (next: readonly unknown[]) => ({
    surfaceId: SURFACE,
    operations: next,
    sendAction,
    reportError,
  });
  const view = inAct(() => renderer.mount(element, props(ops)));
  const text = (selector: string) =>
    [...element.querySelectorAll(selector)].map((node) => node.textContent);
  return {
    element,
    sendAction,
    reportError,
    text,
    update: (next: readonly unknown[]) => act(() => view.update(props(next))),
    dispose: () =>
      act(async () => {
        view.dispose();
        // The React roots unmount in a microtask.
        await Promise.resolve();
      }),
  };
}

afterEach(() => {
  document.body.replaceChildren();
  document.head.replaceChildren();
  unmounted.mockClear();
});

describe("createCatalog", () => {
  it("renders a custom component with its props", () => {
    const { text, reportError } = mount(
      catalog,
      operations(catalog.id, [
        { id: "root", component: "Greeting", name: "Ada", tone: "warm" },
      ]),
    );
    expect(text(".greeting")).toEqual(["Hello, Ada (warm)"]);
    expect(reportError).not.toHaveBeenCalled();
  });

  it("re-renders a bound prop when the data model changes", () => {
    const first = operations(
      catalog.id,
      [{ id: "root", component: "Greeting", name: { "@path": "/user" } }],
      { user: "Ada" },
    );
    const { text, update } = mount(catalog, first);
    expect(text(".greeting")).toEqual(["Hello, Ada"]);
    update([
      ...first,
      {
        version: "1.0",
        updateDataModel: { surfaceId: SURFACE, path: "/user", value: "Grace" },
      },
    ]);
    expect(text(".greeting")).toEqual(["Hello, Grace"]);
  });

  it("writes the data model through a set<Prop> setter", () => {
    const { element, text } = mount(
      catalog,
      operations(
        catalog.id,
        [
          { id: "root", component: "Panel", items: ["field", "hello"] },
          { id: "field", component: "NameField", value: { "@path": "/name" } },
          { id: "hello", component: "Greeting", name: { "@path": "/name" } },
        ],
        { name: "Ada" },
      ),
    );
    const input = element.querySelector<HTMLInputElement>(".name-field");
    expect(input?.value).toBe("Ada");
    act(() => {
      if (input) fireEvent.change(input, { target: { value: "Lin" } });
    });
    expect(text(".greeting")).toEqual(["Hello, Lin"]);
    expect(input?.value).toBe("Lin");
  });

  it("turns an action prop into a function that dispatches it", async () => {
    const { element, sendAction } = mount(
      catalog,
      operations(catalog.id, [
        {
          id: "root",
          component: "SaveButton",
          label: "Save",
          action: { event: { name: "save", context: { who: "Ada" } } },
        },
      ]),
    );
    act(() => element.querySelector<HTMLButtonElement>(".save")?.click());
    await vi.waitFor(() => expect(sendAction).toHaveBeenCalledTimes(1));
    expect(sendAction).toHaveBeenCalledWith({
      name: "save",
      sourceComponentId: "root",
      context: { who: "Ada" },
    });
  });

  it("renders a basic child through children(id)", () => {
    const withBasic = createCatalog(
      { Frame: definitions.Frame },
      {
        Frame: ({ props, children }) =>
          createElement(
            "section",
            { className: "frame" },
            children(props.child),
          ),
      },
      { includeBasicCatalog: true },
    );
    const { text } = mount(
      withBasic,
      operations(withBasic.id, [
        { id: "root", component: "Frame", child: "label" },
        { id: "label", component: "Text", text: "Inside" },
      ]),
    );
    expect(text(".frame .a2ui-text")).toEqual(["Inside"]);
  });

  it("keeps a child's element when the parent renders again", () => {
    const frame = (child: string) =>
      operations(catalog.id, [
        { id: "root", component: "Frame", child },
        { id: "a", component: "Greeting", name: "Ada" },
      ]);
    const first = frame("a");
    const { element, update } = mount(catalog, first);
    const before = element.querySelector(".greeting");
    update([
      ...first,
      {
        version: "1.0",
        updateComponents: {
          surfaceId: SURFACE,
          components: [
            { id: "root", component: "Frame", child: "a", title: "New" },
          ],
        },
      },
    ]);
    expect(element.querySelector(".frame")?.getAttribute("title")).toBe("New");
    const after = element.querySelector(".greeting");
    expect(after?.textContent).toBe("Hello, Ada");
    expect(after).toBe(before);
  });

  it("passes the result of the component's checks", () => {
    const checked = createCatalog(
      { Field: { props: z.object({ value: DynamicStringSchemaV1 }) } },
      {
        Field: ({ props }) =>
          createElement(
            "output",
            { className: "field" },
            props.isValid === false ? props.validationErrors?.join() : "ok",
          ),
      },
      { includeBasicCatalog: true },
    );
    const first = operations(
      checked.id,
      [
        {
          id: "root",
          component: "Field",
          value: { "@path": "/name" },
          "@checks": [
            { condition: { "@path": "/filled" }, message: "Name is required" },
          ],
        },
      ],
      { name: "", filled: false },
    );
    const { text, update } = mount(checked, first);
    expect(text(".field")).toEqual(["Name is required"]);
    update([
      ...first,
      {
        version: "1.0",
        updateDataModel: { surfaceId: SURFACE, path: "/filled", value: true },
      },
    ]);
    expect(text(".field")).toEqual(["ok"]);
  });

  it("renders each item of a template child list at its own data path", () => {
    const { text } = mount(
      catalog,
      operations(
        catalog.id,
        [
          {
            id: "root",
            component: "Panel",
            items: { componentId: "hello", path: "/people" },
          },
          { id: "hello", component: "Greeting", name: { "@path": "name" } },
        ],
        { people: [{ name: "Ada" }, { name: "Grace" }] },
      ),
    );
    expect(text(".panel .greeting")).toEqual(["Hello, Ada", "Hello, Grace"]);
  });

  it("resolves bindings and setters inside lists of objects", () => {
    const { element, text } = mount(
      catalog,
      operations(
        catalog.id,
        [
          {
            id: "root",
            component: "Rows",
            rows: [{ label: { "@path": "/first" } }, { label: "Fixed" }],
          },
        ],
        { first: "Bound" },
      ),
    );
    expect(text(".rows button")).toEqual(["Bound", "Fixed"]);
    act(() =>
      element.querySelector<HTMLButtonElement>(".rows button")?.click(),
    );
    expect(text(".rows button")).toEqual(["Changed", "Fixed"]);
  });

  it("merges the basic catalog when asked, and a custom component wins", () => {
    const Text = { props: z.object({ text: DynamicStringSchemaV1 }) };
    const textRenderer = ({ props }: { props: { text: string } }) =>
      createElement("em", { className: "custom-text" }, props.text);
    const merged = createCatalog(
      { Text },
      { Text: textRenderer },
      { includeBasicCatalog: true, catalogId: "mine" },
    );
    const alone = createCatalog({ Text }, { Text: textRenderer });

    expect(merged.id).toBe("mine");
    expect(merged.hasComponent("Button")).toBe(true);
    expect(merged.getFunction("required")?.name).toBe("required");
    expect(alone.id).toBe("copilotkit://custom-catalog");
    expect(alone.hasComponent("Button")).toBe(false);
    expect(alone.functions.size).toBe(0);

    const { text } = mount(
      merged,
      operations("mine", [
        { id: "root", component: "Column", children: ["t"] },
        { id: "t", component: "Text", text: "Mine" },
      ]),
    );
    expect(text(".custom-text")).toEqual(["Mine"]);
    expect(text(".a2ui-text")).toEqual([]);
  });

  it("puts the converted props schemas in the catalog JSON", () => {
    expect(catalog.catalog.catalogId).toBe("copilotkit://custom-catalog");
    expect(catalog.catalog.components.Greeting).toEqual({
      type: "object",
      description: "Greets someone",
      properties: {
        component: { const: "Greeting" },
        name: { $ref: "common_types.json#/$defs/DynamicString" },
        tone: { type: "string" },
      },
      required: ["component", "name"],
    });
    expect(catalog.catalog.components.Panel?.properties?.items).toEqual({
      $ref: "common_types.json#/$defs/ChildList",
    });
    expect(catalog.catalog.components.SaveButton?.properties?.action).toEqual({
      $ref: "common_types.json#/$defs/Action",
    });
  });

  it("accepts a binding or a call for a bindable prop", () => {
    expect(
      catalog.validateProps("Greeting", { name: { "@path": "/u" } }),
    ).toEqual([]);
    expect(catalog.validateProps("Greeting", { name: { path: "/u" } })).toEqual(
      [],
    );
    expect(
      catalog.validateProps("Greeting", { name: { "@call": "now" } }),
    ).toEqual([]);
    expect(catalog.validateProps("Greeting", { name: 5 })).not.toEqual([]);
  });

  it("resolves hand-written binding and child-list unions", () => {
    const legacy = createCatalog(
      {
        Title: {
          props: z.object({
            title: z.union([z.string(), z.object({ path: z.string() })]),
          }),
        },
        List: {
          props: z.object({
            items: z.union([
              z.array(z.string()),
              z.object({ componentId: z.string(), path: z.string() }),
            ]),
          }),
        },
      },
      {
        Title: ({ props }) =>
          createElement("h2", { className: "title" }, String(props.title)),
        List: ({ props, children }) =>
          createElement(
            "ol",
            null,
            props.items.map((item) =>
              typeof item === "string"
                ? children(item)
                : children(item.id, item.basePath),
            ),
          ),
      },
    );
    expect(legacy.validateProps("Title", { title: { "@path": "/t" } })).toEqual(
      [],
    );
    const { text } = mount(
      legacy,
      operations(
        legacy.id,
        [
          {
            id: "root",
            component: "List",
            items: { componentId: "row", path: "/titles" },
          },
          { id: "row", component: "Title", title: { "@path": "text" } },
        ],
        { titles: [{ text: "One" }, { text: "Two" }] },
      ),
    );
    expect(text("ol .title")).toEqual(["One", "Two"]);
  });

  it("works inside a2uiRenderer and as a renderer itself", () => {
    expect(catalog.kind).toBe("a2ui");
    const wrapped = a2uiRenderer({ catalog });
    expect(wrapped.catalog).toEqual(catalog.catalog);
    const ops = operations(catalog.id, [
      { id: "root", component: "Greeting", name: "Ada" },
    ]);
    expect(mount(wrapped, ops).text(".greeting")).toEqual(["Hello, Ada"]);
    expect(mount(catalog.renderer({}), ops).text(".greeting")).toEqual([
      "Hello, Ada",
    ]);
  });

  it("unmounts the React roots when the surface is disposed", async () => {
    const { element, dispose } = mount(
      catalog,
      operations(catalog.id, [
        { id: "root", component: "Panel", items: ["a", "b"] },
        { id: "a", component: "Greeting", name: "Ada" },
        { id: "b", component: "Greeting", name: "Grace" },
      ]),
    );
    expect(unmounted).not.toHaveBeenCalled();
    await dispose();
    expect(unmounted).toHaveBeenCalledTimes(2);
    expect(element.childElementCount).toBe(0);
  });
});
