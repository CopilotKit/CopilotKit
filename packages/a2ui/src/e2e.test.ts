import { afterEach, describe, expect, it } from "vitest";
import {
  basicDomCatalog,
  el,
  injectBasicCatalogStyles,
  renderSurface,
  setText,
} from "./dom/index";
import type { DomCatalog, DomComponentRenderer } from "./dom/index";
import {
  BASIC_CATALOG_ID,
  BASIC_COMPONENTS,
  BASIC_FUNCTIONS,
  Catalog,
  commonTypeRef,
  BASIC_CATALOG_ID_V09,
  BASIC_CATALOG_ID_V09_ALIAS,
  MessageProcessor,
  basicCatalog,
  basicCatalogV09,
} from "./index";
import type {
  A2uiMessageV09,
  A2uiMessageV10,
  ComponentInstance,
  OutboundMessage,
} from "./index";

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  cleanups = [];
});

/**
 * Wires a processor to a container the way an app does: render each surface
 * when it is created, dispose it when it is deleted, and collect every
 * message for the agent.
 */
function mountApp(
  catalogs: readonly Catalog[] = [basicCatalog, basicCatalogV09],
  components: DomCatalog = basicDomCatalog,
) {
  const sent: OutboundMessage[] = [];
  const container = document.createElement("div");
  document.body.append(container);
  const views = new Map<string, { dispose(): void }>();
  const processor = new MessageProcessor(catalogs, undefined, {
    outboundListener: (message) => void sent.push(message),
  });
  processor.onSurfaceCreated((surface) => {
    views.set(surface.id, renderSurface(surface, container, { components }));
  });
  processor.onSurfaceDeleted((id) => {
    views.get(id)?.dispose();
    views.delete(id);
  });
  cleanups.push(() => {
    processor.dispose();
    container.remove();
  });
  const stream = (...chunks: Array<A2uiMessageV09[] | A2uiMessageV10[]>) => {
    for (const chunk of chunks) processor.processMessages(chunk);
  };
  return { processor, container, sent, stream };
}

/** The control that the `<label>` with this text names. */
function byLabel(root: HTMLElement, text: string) {
  const labels = [...root.querySelectorAll("label")];
  const label = labels.find((item) => item.textContent?.trim() === text);
  const control = label && document.getElementById(label.htmlFor);
  if (!(control instanceof HTMLInputElement)) {
    throw new Error(`No input labelled "${text}"`);
  }
  return control;
}

function typeInto(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function buttonNamed(root: HTMLElement, name: string) {
  const buttons = [...root.querySelectorAll("button")];
  const button = buttons.find((item) => item.textContent?.trim() === name);
  if (!button) throw new Error(`No button "${name}"`);
  return button;
}

/** Lets action listeners settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("a v0.9 booking form streamed in chunks", () => {
  const surfaceId = "booking";
  const update = (components: ComponentInstance[]): A2uiMessageV09 => ({
    version: "v0.9",
    updateComponents: { surfaceId, components },
  });

  const create: A2uiMessageV09 = {
    version: "v0.9",
    createSurface: { surfaceId, catalogId: BASIC_CATALOG_ID_V09_ALIAS },
  };
  const firstComponents = update([
    {
      id: "root",
      component: "Column",
      children: ["heading", "name", "guests", "date", "submit", "echo"],
    },
    { id: "heading", component: "Text", text: "Book a table", variant: "h1" },
    {
      id: "name",
      component: "TextField",
      label: "Name",
      value: { path: "/name" },
    },
  ]);
  const restComponents = update([
    {
      id: "guests",
      component: "ChoicePicker",
      label: "Guests",
      options: [
        { label: "Two", value: "2" },
        { label: "Four", value: "4" },
      ],
      value: { path: "/guests" },
    },
    {
      id: "date",
      component: "DateTimeInput",
      label: "Date",
      enableDate: true,
      value: { path: "/date" },
    },
    {
      id: "submit",
      component: "Button",
      child: "submit-label",
      variant: "primary",
      action: {
        event: {
          name: "book",
          context: {
            name: { path: "/name" },
            guests: { path: "/guests" },
            date: { path: "/date" },
          },
        },
      },
    },
    { id: "submit-label", component: "Text", text: "Book" },
    { id: "echo", component: "Text", text: { path: "/name" } },
  ]);
  const data: A2uiMessageV09 = {
    version: "v0.9",
    updateDataModel: {
      surfaceId,
      path: "/",
      value: { name: "", guests: ["2"], date: "2026-12-24" },
    },
  };

  it("renders each chunk as it arrives", () => {
    const { container, stream } = mountApp();
    stream([create], [firstComponents]);

    expect(container.querySelector("h1")?.textContent).toBe("Book a table");
    expect(byLabel(container, "Name").value).toBe("");
    expect(container.querySelector("button")).toBeNull();

    stream([restComponents, data]);

    expect(byLabel(container, "Two").checked).toBe(true);
    expect(byLabel(container, "Four").checked).toBe(false);
    expect(byLabel(container, "Date").value).toBe("2026-12-24");
    expect(buttonNamed(container, "Book").type).toBe("button");
  });

  it("writes typed text to the data model and the bound Text", () => {
    const { processor, container, stream } = mountApp();
    stream([create, firstComponents, restComponents, data]);

    typeInto(byLabel(container, "Name"), "Ada");

    expect(processor.getSurface(surfaceId)?.dataModel.get("/name")).toBe("Ada");
    const echo = [...container.querySelectorAll(".a2ui-text")].at(-1);
    expect(echo?.textContent).toBe("Ada");
  });

  it("sends the button action with its resolved context in the v0.9 shape", async () => {
    const { container, sent, stream } = mountApp();
    stream([create, firstComponents, restComponents, data]);
    typeInto(byLabel(container, "Name"), "Ada");
    byLabel(container, "Four").click();

    buttonNamed(container, "Book").click();
    await settle();

    expect(sent).toEqual([
      {
        version: "v0.9",
        action: {
          name: "book",
          surfaceId,
          sourceComponentId: "submit",
          timestamp: expect.any(String),
          context: { name: "Ada", guests: ["4"], date: "2026-12-24" },
          catalogId: BASIC_CATALOG_ID_V09,
        },
      },
    ]);
  });
});

describe("a v1.0 menu streamed in chunks", () => {
  const surfaceId = "menu";
  const setData = (path: string, value: unknown): A2uiMessageV10 => ({
    version: "1.0",
    updateDataModel: { surfaceId, path, value },
  });

  const create: A2uiMessageV10 = {
    version: "1.0",
    createSurface: { surfaceId, catalogId: BASIC_CATALOG_ID },
  };
  const components: A2uiMessageV10 = {
    version: "1.0",
    updateComponents: {
      surfaceId,
      components: [
        {
          id: "root",
          component: "Column",
          children: ["title", "greeting", "card", "volume", "order"],
        },
        { id: "title", component: "Text", text: "## Tonight's menu" },
        {
          id: "greeting",
          component: "Text",
          text: {
            "@call": "formatString",
            args: { value: "Welcome, ${/guest}!" },
          },
        },
        { id: "card", component: "Card", child: "dishes" },
        {
          id: "dishes",
          component: "List",
          children: { componentId: "dish", path: "/items" },
        },
        { id: "dish", component: "Text", text: { "@path": "name" } },
        { id: "volume", component: "Slider", value: { "@path": "/volume" } },
        {
          id: "order",
          component: "Button",
          child: "order-label",
          action: {
            event: {
              name: "order",
              context: { guest: { "@path": "/guest" } },
            },
          },
        },
        { id: "order-label", component: "Text", text: "Order" },
      ],
    },
  };
  const data = setData("/", {
    guest: "Ada",
    items: [{ name: "Soup" }, { name: "Pasta" }],
  });

  const dishes = (root: HTMLElement) =>
    [...root.querySelectorAll(".a2ui-card li")].map((item) => item.textContent);

  it("renders Markdown, formatString templates and a template list in a card", () => {
    const { container, stream } = mountApp();
    stream([create], [components], [data]);

    expect(container.querySelector("h2")?.textContent).toBe("Tonight's menu");
    expect(container.textContent).toContain("Welcome, Ada!");
    expect(dishes(container)).toEqual(["Soup", "Pasta"]);
  });

  it("reports an invalid component to the agent and renders the rest", () => {
    const { container, sent, stream } = mountApp();
    stream([create, components, data]);

    expect(sent).toEqual([
      {
        version: "1.0",
        error: {
          code: "VALIDATION_FAILED",
          surfaceId,
          path: "/components/6/max",
          message: expect.any(String),
        },
      },
    ]);
    expect(container.querySelector("input[type=range]")).toBeNull();
    expect(buttonNamed(container, "Order")).toBeTruthy();
  });

  it("updates the DOM when the agent updates the data model", () => {
    const { container, stream } = mountApp();
    stream([create, components, data]);

    stream([setData("/items/2", { name: "Cake" }), setData("/guest", "Grace")]);

    expect(dishes(container)).toEqual(["Soup", "Pasta", "Cake"]);
    expect(container.textContent).toContain("Welcome, Grace!");
  });

  it("sends the button action in the v1.0 shape", async () => {
    const { container, sent, stream } = mountApp();
    stream([create, components, data]);
    sent.length = 0;

    buttonNamed(container, "Order").click();
    await settle();

    expect(sent).toEqual([
      {
        version: "1.0",
        action: {
          name: "order",
          surfaceId,
          sourceComponentId: "order",
          timestamp: expect.any(String),
          context: { guest: "Ada" },
          catalogId: BASIC_CATALOG_ID,
        },
      },
    ]);
  });

  it("removes the surface from the page on deleteSurface", () => {
    const { processor, container, stream } = mountApp();
    stream([create, components, data]);
    expect(
      container.querySelector(`[data-surface-id=${surfaceId}]`),
    ).not.toBeNull();

    stream([{ version: "1.0", deleteSurface: { surfaceId } }]);

    expect(container.children).toHaveLength(0);
    expect(processor.getSurface(surfaceId)).toBeUndefined();
  });
});

describe("a custom component next to the basic ones", () => {
  const catalogId = "https://example.com/catalogs/shop.json";
  const shopCatalog = new Catalog(
    catalogId,
    [
      ...BASIC_COMPONENTS,
      {
        name: "Badge",
        schema: {
          type: "object",
          properties: { label: commonTypeRef("DynamicString") },
          required: ["label"],
          additionalProperties: false,
        },
      },
    ],
    BASIC_FUNCTIONS,
  );
  const Badge: DomComponentRenderer = (ctx) => {
    const badge = el(ctx.document, "span", { class: "badge" });
    ctx.prop("label", (label) => setText(badge, label));
    return badge;
  };

  it("validates and renders it with live data", () => {
    const { container, sent, stream } = mountApp([shopCatalog], {
      ...basicDomCatalog,
      Badge,
    });
    const surfaceId = "shop";

    stream([
      { version: "1.0", createSurface: { surfaceId, catalogId } },
      {
        version: "1.0",
        updateComponents: {
          surfaceId,
          components: [
            { id: "root", component: "Row", children: ["badge", "bad"] },
            { id: "badge", component: "Badge", label: { "@path": "/status" } },
            { id: "bad", component: "Badge", label: "New", color: "red" },
          ],
        },
      },
      {
        version: "1.0",
        updateDataModel: { surfaceId, path: "/status", value: "In stock" },
      },
    ]);

    expect(
      [...container.querySelectorAll(".badge")].map(
        (badge) => badge.textContent,
      ),
    ).toEqual(["In stock"]);
    expect(sent).toEqual([
      {
        version: "1.0",
        error: {
          code: "VALIDATION_FAILED",
          surfaceId,
          path: "/components/2/color",
          message: expect.any(String),
        },
      },
    ]);
  });
});

describe("injectBasicCatalogStyles", () => {
  it("adds one style element per document", () => {
    const doc = document.implementation.createHTMLDocument();

    const first = injectBasicCatalogStyles(doc);
    const second = injectBasicCatalogStyles(doc);

    expect(second).toBe(first);
    expect(doc.head.querySelectorAll("style")).toHaveLength(1);
    expect(first.textContent).toContain(".a2ui-sr-only");
  });
});

describe("basicDomCatalog", () => {
  it("has a renderer for every basic component", () => {
    expect(Object.keys(basicDomCatalog).sort()).toEqual([
      "AudioPlayer",
      "Button",
      "Card",
      "CheckBox",
      "ChoicePicker",
      "Column",
      "DateTimeInput",
      "Divider",
      "Icon",
      "Image",
      "List",
      "Modal",
      "Row",
      "Slider",
      "Tabs",
      "Text",
      "TextField",
      "Video",
    ]);
  });
});
