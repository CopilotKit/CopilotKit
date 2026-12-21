import { afterEach, describe, expect, it } from "vitest";
import {
  BASIC_CATALOG_ID,
  BASIC_CATALOG_ID_V09,
  basicCatalog,
  basicCatalogV09,
} from "../../catalogs/basic/catalog";
import { MessageProcessor } from "../../processing/message-processor";
import type { ActionPayload } from "../../state/surface-model";
import type {
  ComponentInstance,
  CreateSurfaceV09,
  ProtocolVersion,
  UpdateComponents,
  UpdateDataModelV10,
} from "../../types";
import { el, setText } from "../bind";
import { renderSurface } from "../renderer";
import type { DomComponentRenderer } from "../renderer";
import { layoutComponents } from "./layout";

const Text: DomComponentRenderer = (ctx) => {
  const span = el(ctx.document, "span", { class: "text" });
  ctx.prop("text", (text) => setText(span, text));
  return span;
};

const Button: DomComponentRenderer = (ctx) => {
  const { child } = ctx.props;
  const button = el(ctx.document, "button", { type: "button", class: "btn" }, [
    typeof child === "string" ? ctx.renderChild(child) : null,
  ]);
  button.addEventListener("click", () => void ctx.dispatch(ctx.props.action));
  return button;
};

const components = { ...layoutComponents, Text, Button };

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  cleanups = [];
});

type MessageBody =
  | { createSurface: CreateSurfaceV09 }
  | { updateComponents: UpdateComponents }
  | { updateDataModel: UpdateDataModelV10 };

function message(version: ProtocolVersion, body: MessageBody) {
  return version === "v0.9"
    ? { version: "v0.9" as const, ...body }
    : { version: "1.0" as const, ...body };
}

function setup(version: ProtocolVersion, data: unknown = {}) {
  const actions: ActionPayload[] = [];
  const processor = new MessageProcessor(
    [basicCatalog, basicCatalogV09],
    (action) => {
      actions.push(action);
    },
  );
  const setData = (path: string, value: unknown) =>
    processor.processMessages(
      message(version, { updateDataModel: { surfaceId: "main", path, value } }),
    );
  const catalogId =
    version === "v0.9" ? BASIC_CATALOG_ID_V09 : BASIC_CATALOG_ID;
  processor.processMessages(
    message(version, { createSurface: { surfaceId: "main", catalogId } }),
  );
  setData("/", data);
  const container = document.createElement("div");
  document.body.append(container);
  const send = (list: ComponentInstance[]) =>
    processor.processMessages(
      message(version, {
        updateComponents: { surfaceId: "main", components: list },
      }),
    );
  const render = (list: ComponentInstance[]) => {
    send(list);
    const surface = processor.getSurface("main");
    if (!surface) throw new Error("No surface");
    const view = renderSurface(surface, container, { components });
    cleanups.push(() => {
      view.dispose();
      container.remove();
    });
  };
  const get = <T extends Element>(selector: string, type: new () => T) => {
    const found = container.querySelector(selector);
    if (!(found instanceof type)) {
      throw new Error(`No ${type.name} at ${selector}`);
    }
    return found;
  };
  const texts = (selector = ".text") =>
    [...container.querySelectorAll(selector)].map((node) => node.textContent);
  return { actions, setData, send, render, get, texts, container };
}

function textNode(id: string, value: unknown) {
  return { id, component: "Text", text: value };
}

function key(target: Element, name: string) {
  target.dispatchEvent(
    new KeyboardEvent("keydown", { key: name, bubbles: true }),
  );
}

describe("Row and Column", () => {
  it("renders children in a flex box with known justify and align values", () => {
    const { render, get, texts } = setup("v1.0");
    render([
      {
        id: "root",
        component: "Row",
        children: ["a", "b"],
        justify: "spaceBetween",
        align: "center",
      },
      textNode("a", "A"),
      textNode("b", "B"),
    ]);

    const row = get(".a2ui-row", HTMLDivElement);
    expect(row.dataset.justify).toBe("spaceBetween");
    expect(row.dataset.align).toBe("center");
    expect(row.getAttribute("style")).toBeNull();
    expect(texts()).toEqual(["A", "B"]);
  });

  it("uses the schema defaults on a Column", () => {
    const { render, get } = setup("v0.9");
    render([
      { id: "root", component: "Column", children: ["a"] },
      textNode("a", "A"),
    ]);

    const column = get(".a2ui-column", HTMLDivElement);
    expect(column.dataset.justify).toBe("start");
    expect(column.dataset.align).toBe("stretch");
  });

  it("renders one template child per data item and follows the array", () => {
    const { render, setData, texts } = setup("v1.0", {
      people: [{ name: "Ada" }, { name: "Grace" }],
    });
    render([
      {
        id: "root",
        component: "Row",
        children: { componentId: "person", path: "/people" },
      },
      textNode("person", { "@path": "name" }),
    ]);
    expect(texts()).toEqual(["Ada", "Grace"]);

    setData("/people/2", { name: "Linus" });

    expect(texts()).toEqual(["Ada", "Grace", "Linus"]);
  });
});

describe("List", () => {
  const listOf = (props: Record<string, unknown>) => [
    { id: "root", component: "List", children: ["a", "b"], ...props },
    textNode("a", "A"),
    textNode("b", "B"),
  ];

  it.each([
    ["ordered", "OL", null],
    ["unordered", "UL", null],
    ["none", "UL", "list"],
  ])("maps v0.9 listStyle %s to %s", (listStyle, tag, role) => {
    const { render, get, container } = setup("v0.9");
    render(listOf({ listStyle }));

    const list = get(".a2ui-list", HTMLElement);
    expect(list.tagName).toBe(tag);
    expect(list.getAttribute("role")).toBe(role);
    const items = [...list.children].map((item) => [
      item.tagName,
      item.textContent,
    ]);
    expect(items).toEqual([
      ["LI", "A"],
      ["LI", "B"],
    ]);
    expect(container.querySelectorAll(".a2ui-list--plain").length).toBe(
      listStyle === "none" ? 1 : 0,
    );
  });

  it("renders a v1.0 list as a plain list with direction and align", () => {
    const { render, get } = setup("v1.0");
    render(listOf({ direction: "horizontal", align: "end" }));

    const list = get(".a2ui-list", HTMLUListElement);
    expect(list.getAttribute("role")).toBe("list");
    expect(list.classList.contains("a2ui-list--plain")).toBe(true);
    expect(list.dataset.direction).toBe("horizontal");
    expect(list.dataset.align).toBe("end");
  });
});

describe("Card", () => {
  it("wraps its child", () => {
    const { render, get } = setup("v1.0");
    render([
      { id: "root", component: "Card", child: "a" },
      textNode("a", "Inside"),
    ]);

    expect(get(".a2ui-card", HTMLDivElement).textContent).toBe("Inside");
  });
});

describe("Tabs", () => {
  function renderTabs() {
    const harness = setup("v1.0", { second: "Two" });
    harness.render([
      {
        id: "root",
        component: "Tabs",
        tabs: [
          { title: "One", child: "a" },
          { title: { "@path": "/second" }, child: "b" },
          { title: "Three", child: "c" },
        ],
      },
      textNode("a", "Panel A"),
      textNode("b", "Panel B"),
      textNode("c", "Panel C"),
    ]);
    const tabs = [
      ...harness.container.querySelectorAll<HTMLButtonElement>("[role=tab]"),
    ];
    const panels = [
      ...harness.container.querySelectorAll<HTMLElement>("[role=tabpanel]"),
    ];
    const state = () => ({
      selected: tabs.map((tab) => tab.getAttribute("aria-selected")),
      tabindex: tabs.map((tab) => tab.getAttribute("tabindex")),
      visible: panels
        .filter((panel) => !panel.hidden)
        .map((p) => p.textContent),
    });
    return { ...harness, tabs, panels, state };
  }

  it("renders the tabs pattern with the first tab selected", () => {
    const { tabs, panels, state, get } = renderTabs();

    expect(get("[role=tablist]", HTMLDivElement)).toBeDefined();
    expect(tabs.map((tab) => tab.textContent)).toEqual(["One", "Two", "Three"]);
    expect(tabs[1]?.getAttribute("aria-controls")).toBe(panels[1]?.id);
    expect(panels[1]?.getAttribute("aria-labelledby")).toBe(tabs[1]?.id);
    expect(state()).toEqual({
      selected: ["true", "false", "false"],
      tabindex: [null, "-1", "-1"],
      visible: ["Panel A"],
    });
    expect(panels[0]?.getAttribute("tabindex")).toBe("0");
  });

  it("selects a tab on click", () => {
    const { tabs, state } = renderTabs();

    tabs[2]?.click();

    expect(state().selected).toEqual(["false", "false", "true"]);
    expect(state().visible).toEqual(["Panel C"]);
  });

  it("moves selection and focus with arrow keys, Home and End", () => {
    const { tabs, state } = renderTabs();
    const [first, , last] = tabs;
    if (!first || !last) throw new Error("Missing tabs");
    first.focus();

    key(first, "ArrowLeft");
    expect(document.activeElement).toBe(last);
    expect(state().selected).toEqual(["false", "false", "true"]);

    key(last, "ArrowRight");
    expect(document.activeElement).toBe(first);

    key(first, "End");
    expect(document.activeElement).toBe(last);

    key(last, "Home");
    expect(document.activeElement).toBe(first);
    expect(state()).toEqual({
      selected: ["true", "false", "false"],
      tabindex: [null, "-1", "-1"],
      visible: ["Panel A"],
    });
  });

  it("keeps the selected tab after a data update", () => {
    const { tabs, state, setData } = renderTabs();
    tabs[1]?.click();

    setData("/second", "Deux");

    expect(tabs[1]?.textContent).toBe("Deux");
    expect(state().selected).toEqual(["false", "true", "false"]);
    expect(state().visible).toEqual(["Panel B"]);
  });
});

describe("Modal", () => {
  function renderModal(trigger: ComponentInstance[]) {
    const harness = setup("v1.0");
    harness.render([
      {
        id: "root",
        component: "Modal",
        trigger: "open",
        content: "body",
        "@accessibility": { label: "Details" },
      },
      ...trigger,
      textNode("body", "Dialog body"),
    ]);
    const dialog = harness.get("dialog", HTMLDialogElement);
    const close = harness.get(".a2ui-modal__close", HTMLButtonElement);
    return { ...harness, dialog, close };
  }

  it("wraps a non-button trigger in a button that opens the dialog", async () => {
    const { get, dialog, close, actions } = renderModal([
      textNode("open", "More"),
    ]);
    const trigger = get("button.a2ui-modal__trigger", HTMLButtonElement);
    expect(trigger.textContent).toBe("More");
    expect(dialog.open).toBe(false);
    expect(dialog.getAttribute("aria-label")).toBe("Details");
    expect(close.textContent).toBe("×Close");

    trigger.click();
    await Promise.resolve();

    expect(dialog.open).toBe(true);
    expect(dialog.textContent).toContain("Dialog body");
    expect(document.activeElement).toBe(close);
    expect(actions).toEqual([]);
  });

  it("closes on Escape and returns focus to the trigger", () => {
    const { get, dialog } = renderModal([textNode("open", "More")]);
    const trigger = get("button.a2ui-modal__trigger", HTMLButtonElement);
    trigger.click();

    key(dialog, "Escape");

    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(trigger);
  });

  it("closes from the close button and from a backdrop click", () => {
    const { get, dialog, close } = renderModal([textNode("open", "More")]);
    const trigger = get("button.a2ui-modal__trigger", HTMLButtonElement);

    trigger.click();
    close.click();
    expect(dialog.open).toBe(false);

    trigger.click();
    get(".a2ui-modal__body", HTMLDivElement).click();
    expect(dialog.open).toBe(true);
    dialog.click();
    expect(dialog.open).toBe(false);
  });

  it("keeps a Button trigger as the only button and runs only its action", async () => {
    const { get, dialog, close, container, actions } = renderModal([
      {
        id: "open",
        component: "Button",
        child: "label",
        action: { event: { name: "opened" } },
      },
      textNode("label", "Open"),
    ]);
    expect(get(".a2ui-modal__trigger", HTMLDivElement)).toBeDefined();
    const button = get(".btn", HTMLButtonElement);
    expect(container.querySelectorAll("button button")).toHaveLength(0);

    button.click();
    await Promise.resolve();

    expect(dialog.open).toBe(true);
    expect(actions.map((action) => action.name)).toEqual(["opened"]);
    close.click();
    expect(document.activeElement).toBe(button);
  });

  it("drops its own button when a Button trigger arrives after the modal", () => {
    const { send, render, get, container } = setup("v1.0");
    render([
      { id: "root", component: "Modal", trigger: "open", content: "body" },
      textNode("body", "Dialog body"),
    ]);
    expect(get(".a2ui-modal__trigger", HTMLButtonElement)).toBeDefined();

    send([
      {
        id: "open",
        component: "Button",
        child: "label",
        action: { event: { name: "opened" } },
      },
      textNode("label", "Open"),
    ]);

    expect(get(".a2ui-modal__trigger", HTMLDivElement).textContent).toBe(
      "Open",
    );
    expect(container.querySelectorAll("button button")).toHaveLength(0);
  });
});

describe("Divider", () => {
  it.each([
    [undefined, "horizontal", null],
    ["vertical", "vertical", "vertical"],
  ])("renders axis %s as an hr", (axis, dataAxis, orientation) => {
    const { render, get } = setup("v0.9");
    render([{ id: "root", component: "Divider", ...(axis ? { axis } : {}) }]);

    const hr = get(".a2ui-divider", HTMLHRElement);
    expect(hr.dataset.axis).toBe(dataAxis);
    expect(hr.getAttribute("aria-orientation")).toBe(orientation);
  });
});
