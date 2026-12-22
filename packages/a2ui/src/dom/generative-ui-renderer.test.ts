import { afterEach, describe, expect, it, vi } from "vitest";
import { Catalog } from "../catalog/catalog";
import { BASIC_CATALOG_ID, basicCatalog } from "../catalogs/basic/catalog";
import type { ComponentInstance } from "../types";
import { basicDomCatalog } from "./basic-catalog";
import { el } from "./bind";
import { a2uiRenderer } from "./generative-ui-renderer";
import type { DomRenderContext } from "./renderer";
import type {
  A2uiRendererOptions,
  A2uiRendererProps,
} from "./generative-ui-renderer";

const SURFACE = "s1";

const create = (catalogId?: string) => ({
  version: "1.0",
  createSurface: { surfaceId: SURFACE, ...(catalogId ? { catalogId } : {}) },
});

const components = (...list: ComponentInstance[]) => ({
  version: "1.0",
  updateComponents: { surfaceId: SURFACE, components: list },
});

const column = (...children: string[]) => ({
  id: "root",
  component: "Column",
  children,
});

const text = (id: string, value: string) => ({
  id,
  component: "Text",
  text: value,
});

const chartCatalog = new Catalog("my-catalog", [
  {
    name: "Chart",
    schema: {
      type: "object",
      properties: { title: { type: "string" } },
      required: ["title"],
      additionalProperties: false,
    },
  },
]);

const chartComponents = {
  ...basicDomCatalog,
  Chart: (ctx: DomRenderContext) => {
    const figure = el(ctx.document, "figure", { class: "chart" });
    ctx.prop("title", (title) => {
      figure.textContent = String(title);
    });
    return figure;
  },
};

afterEach(() => {
  document.body.replaceChildren();
  document.head.replaceChildren();
});

function mountWith(
  operations: readonly unknown[],
  options: A2uiRendererOptions = {},
  extra: Partial<A2uiRendererProps> = {},
) {
  const element = document.createElement("div");
  document.body.append(element);
  const sendAction = vi.fn<A2uiRendererProps["sendAction"]>();
  const reportError = vi.fn<A2uiRendererProps["reportError"]>();
  const props = (
    ops: readonly unknown[],
    more: Partial<A2uiRendererProps> = {},
  ) => ({
    surfaceId: SURFACE,
    operations: ops,
    sendAction,
    reportError,
    ...more,
  });
  const view = a2uiRenderer(options).mount(element, props(operations, extra));
  const texts = () =>
    [...element.querySelectorAll(".a2ui-text")].map((node) => node.textContent);
  const style = (name: string) =>
    element
      .querySelector<HTMLElement>(".a2ui-client-surface")
      ?.style.getPropertyValue(name);
  return { element, view, props, sendAction, reportError, texts, style };
}

describe("a2uiRenderer", () => {
  it("sends the basic catalog as JSON by default", () => {
    const { kind, catalog } = a2uiRenderer();
    expect(kind).toBe("a2ui");
    expect(catalog.catalogId).toBe(BASIC_CATALOG_ID);
    expect(Object.keys(catalog.components)).toHaveLength(18);
    const textEntry = catalog.components.Text;
    expect(textEntry?.properties?.component).toEqual({ const: "Text" });
    expect(textEntry?.required).toEqual(["component", "text"]);
    expect(textEntry).not.toHaveProperty("additionalProperties");
    expect(catalog.functions?.formatString?.properties["@call"]).toEqual({
      const: "formatString",
    });
  });

  it("merges several catalogs under the first catalog's id", () => {
    const { catalog } = a2uiRenderer({
      catalog: chartCatalog,
      catalogs: [basicCatalog],
    });
    expect(catalog.catalogId).toBe("my-catalog");
    expect(Object.keys(catalog.components)).toContain("Chart");
    expect(Object.keys(catalog.components)).toContain("Text");
  });

  it("renders a surface from createSurface and updateComponents", () => {
    const { texts, reportError } = mountWith([
      create(BASIC_CATALOG_ID),
      components(column("a"), text("a", "Hello")),
    ]);
    expect(texts()).toEqual(["Hello"]);
    expect(reportError).not.toHaveBeenCalled();
  });

  it("applies only the new operations on update", () => {
    const first = [create(), components(column("a"), text("a", "One"))];
    const { view, props, texts, reportError } = mountWith(first);
    const next = [...first, components(column("a", "b"), text("b", "Two"))];
    view.update(props(next));
    view.update(props(next));
    expect(texts()).toEqual(["One", "Two"]);
    expect(reportError).not.toHaveBeenCalled();
  });

  it("draws the surface again when the operation list gets shorter", () => {
    const { view, props, texts, reportError } = mountWith([
      create(),
      components(column("a"), text("a", "One")),
      components(column("a", "b"), text("b", "Two")),
    ]);
    view.update(props([create(), components(column("c"), text("c", "Three"))]));
    expect(texts()).toEqual(["Three"]);
    expect(reportError).not.toHaveBeenCalled();
  });

  it("skips operations that are not A2UI messages", () => {
    const { texts, reportError } = mountWith([
      create(),
      {
        version: "1.0",
        callRendererFunction: {
          functionCallId: "f1",
          callFunction: { "@call": "openUrl", args: { url: "https://x.y" } },
        },
      },
      components(column("a"), text("a", "Hello")),
    ]);
    expect(texts()).toEqual(["Hello"]);
    expect(reportError).not.toHaveBeenCalled();
  });

  it("sends a user action with its resolved context", async () => {
    const { element, sendAction } = mountWith([
      create(),
      components(
        column("go"),
        {
          id: "go",
          component: "Button",
          child: "go-label",
          action: {
            event: { name: "greet", context: { name: { "@path": "/name" } } },
          },
        },
        text("go-label", "Greet"),
      ),
      {
        version: "1.0",
        updateDataModel: { surfaceId: SURFACE, path: "/name", value: "Ada" },
      },
    ]);
    element.querySelector("button")?.click();
    await vi.waitFor(() => expect(sendAction).toHaveBeenCalledTimes(1));
    expect(sendAction).toHaveBeenCalledWith({
      name: "greet",
      sourceComponentId: "go",
      context: { name: "Ada" },
    });
  });

  it("reports an unknown component and still renders its siblings", () => {
    const onError = vi.fn();
    const { texts, reportError } = mountWith(
      [
        create(),
        components(column("a", "x"), text("a", "Hello"), {
          id: "x",
          component: "Nope",
        }),
      ],
      { onError },
    );
    expect(texts()).toEqual(["Hello"]);
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(reportError.mock.calls[0]?.[0]).toMatchObject({
      code: "VALIDATION_FAILED",
      componentId: "x",
    });
    expect(onError.mock.calls[0]?.[0]).toMatchObject({
      code: "VALIDATION_FAILED",
    });
  });

  it("renders a custom component of the merged catalog", () => {
    const { element, reportError } = mountWith(
      [
        create(),
        components(column("c"), {
          id: "c",
          component: "Chart",
          title: "Sales",
        }),
      ],
      { catalogs: [chartCatalog, basicCatalog], components: chartComponents },
    );
    expect(element.querySelector(".chart")?.textContent).toBe("Sales");
    expect(reportError).not.toHaveBeenCalled();
  });

  it("sets the theme variables on the surface root", () => {
    const { view, props, style } = mountWith(
      [create()],
      {
        theme: {
          "--a2ui-color-accent": "red",
          "--a2ui-font-family": "serif",
          components: { Text: { all: { color: "blue" } } },
        },
      },
      { theme: { "--a2ui-font-family": "monospace", "--a2ui-radius": "4px" } },
    );
    expect(style("--a2ui-color-accent")).toBe("red");
    expect(style("--a2ui-color-primary")).toBe("red");
    expect(style("--a2ui-font-family")).toBe("monospace");
    expect(style("--a2ui-radius")).toBe("4px");
    expect(style("components")).toBe("");

    view.update(props([create()], { theme: {} }));
    expect(style("--a2ui-radius")).toBe("");
    expect(style("--a2ui-font-family")).toBe("serif");
  });

  it("lets a catalog variable name win over the CopilotKit name", () => {
    const { style } = mountWith([], {
      theme: { "--a2ui-color-primary": "blue", "--a2ui-color-accent": "red" },
    });
    expect(style("--a2ui-color-primary")).toBe("blue");
  });

  it("leaves the element empty after dispose, also after an update", () => {
    const { element, view, props } = mountWith([
      create(),
      components(column("a"), text("a", "Hello")),
    ]);
    view.dispose();
    view.update(props([create(), components(column("a"), text("a", "Hi"))]));
    expect(element.childNodes).toHaveLength(0);
  });
});
