import { isRecord } from "../../utils";
import { el, setAttr, setText } from "../bind";
import type {
  DomCatalog,
  DomComponentRenderer,
  DomRenderContext,
} from "../renderer";

const JUSTIFY: Readonly<Record<string, string>> = {
  start: "flex-start",
  center: "center",
  end: "flex-end",
  spaceBetween: "space-between",
  spaceAround: "space-around",
  spaceEvenly: "space-evenly",
  stretch: "stretch",
};

const ALIGN: Readonly<Record<string, string>> = {
  start: "flex-start",
  center: "center",
  end: "flex-end",
  stretch: "stretch",
};

const FOCUSABLE =
  "a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex='-1'])";

/** The value when it is a key of `map`, so only known values reach CSS selectors. */
function known(value: unknown, map: Readonly<Record<string, string>>) {
  return typeof value === "string" && Object.hasOwn(map, value) ? value : null;
}

function firstFocusable(root: HTMLElement) {
  return root.matches(FOCUSABLE)
    ? root
    : root.querySelector<HTMLElement>(FOCUSABLE);
}

function bindAlign(ctx: DomRenderContext, element: HTMLElement) {
  ctx.prop("align", (align) =>
    setAttr(element, "data-align", known(align, ALIGN)),
  );
}

const flex =
  (kind: "row" | "column"): DomComponentRenderer =>
  (ctx) => {
    const box = el(
      ctx.document,
      "div",
      { class: `a2ui-${kind}` },
      ctx.renderChildList(ctx.props.children),
    );
    ctx.prop("justify", (justify) =>
      setAttr(box, "data-justify", known(justify, JUSTIFY)),
    );
    bindAlign(ctx, box);
    return box;
  };

/** `Row`: children side by side; `justify` and `align` place them. */
export const RowRenderer = flex("row");

/** `Column`: children stacked; `justify` and `align` place them. */
export const ColumnRenderer = flex("column");

/**
 * `List`: one `<li>` per child. v0.9 `listStyle` `"ordered"` gives an `<ol>`,
 * `"unordered"` a `<ul>` with markers; otherwise a `<ul>` without markers.
 */
export const ListRenderer: DomComponentRenderer = (ctx) => {
  const doc = ctx.document;
  const { listStyle } = ctx.props;
  const hasMarkers = listStyle === "ordered" || listStyle === "unordered";
  const items = ctx
    .renderChildList(ctx.props.children)
    .map((child) => el(doc, "li", { class: "a2ui-list__item" }, [child]));
  const list = el(
    doc,
    listStyle === "ordered" ? "ol" : "ul",
    {
      class: hasMarkers ? "a2ui-list" : "a2ui-list a2ui-list--plain",
      role: hasMarkers ? null : "list",
    },
    items,
  );
  ctx.prop("direction", (direction) =>
    setAttr(
      list,
      "data-direction",
      direction === "horizontal" ? "horizontal" : "vertical",
    ),
  );
  bindAlign(ctx, list);
  return list;
};

/** `Card`: a bordered container around one child. */
export const CardRenderer: DomComponentRenderer = (ctx) => {
  const { child } = ctx.props;
  return el(ctx.document, "div", { class: "a2ui-card" }, [
    typeof child === "string" ? ctx.renderChild(child) : null,
  ]);
};

/**
 * `Tabs`: the WAI-ARIA tabs pattern. Every panel is rendered once and the
 * unselected ones are `hidden`. The selection is local and kept across data
 * updates. Arrow keys, Home and End move between tabs.
 */
export const TabsRenderer: DomComponentRenderer = (ctx) => {
  const doc = ctx.document;
  const tabs = Array.isArray(ctx.props.tabs)
    ? ctx.props.tabs.filter(isRecord)
    : [];
  const entries = tabs.map((tab, index) => {
    const tabId = ctx.uniqueId(`tab-${index}`);
    const panelId = ctx.uniqueId(`panel-${index}`);
    const button = el(doc, "button", {
      type: "button",
      role: "tab",
      id: tabId,
      "aria-controls": panelId,
      class: "a2ui-tabs__tab",
    });
    ctx.bind(tab.title, (title) => setText(button, title));
    button.addEventListener("click", () => select(index));
    const { child } = tab;
    const panel = el(
      doc,
      "div",
      {
        role: "tabpanel",
        id: panelId,
        "aria-labelledby": tabId,
        class: "a2ui-tabs__panel",
      },
      [typeof child === "string" ? ctx.renderChild(child) : null],
    );
    return { button, panel };
  });
  const select = (index: number) => {
    entries.forEach(({ button, panel }, i) => {
      const isSelected = i === index;
      setAttr(button, "aria-selected", String(isSelected));
      setAttr(button, "tabindex", isSelected ? null : -1);
      panel.hidden = !isSelected;
      const needsTabStop = isSelected && !panel.querySelector(FOCUSABLE);
      setAttr(panel, "tabindex", needsTabStop ? 0 : null);
    });
  };
  const buttons = entries.map((entry) => entry.button);
  const tablist = el(
    doc,
    "div",
    { role: "tablist", class: "a2ui-tabs__list" },
    buttons,
  );
  tablist.addEventListener("keydown", (event) => {
    const current = buttons.findIndex((button) => button === event.target);
    const count = buttons.length;
    if (current < 0) return;
    let next: number;
    switch (event.key) {
      case "ArrowRight":
        next = (current + 1) % count;
        break;
      case "ArrowLeft":
        next = (current - 1 + count) % count;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = count - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    select(next);
    buttons[next]?.focus();
  });
  select(0);
  ctx.setAccessibilityTarget(tablist);
  return el(doc, "div", { class: "a2ui-tabs" }, [
    tablist,
    ...entries.map((entry) => entry.panel),
  ]);
};

/**
 * `Modal`: the `trigger` child opens the `content` child in a native
 * `<dialog>` (`showModal()`, or the `open` attribute where it is missing).
 * A trigger that is a `Button` keeps its own button; any other trigger is
 * wrapped in one. Escape, the close button and a backdrop click close it;
 * focus then returns to the trigger. Opening dispatches no action.
 */
export const ModalRenderer: DomComponentRenderer = (ctx) => {
  const doc = ctx.document;
  const { trigger, content } = ctx.props;
  const triggerId = typeof trigger === "string" ? trigger : undefined;
  const closeButton = el(
    doc,
    "button",
    { type: "button", class: "a2ui-modal__close" },
    [
      el(doc, "span", { "aria-hidden": "true" }, ["×"]),
      el(doc, "span", { class: "a2ui-sr-only" }, ["Close"]),
    ],
  );
  const dialog = el(doc, "dialog", { class: "a2ui-modal__dialog" }, [
    el(doc, "div", { class: "a2ui-modal__body" }, [
      closeButton,
      typeof content === "string" ? ctx.renderChild(content) : null,
    ]),
  ]);

  const makeActivator = () => {
    const isButton =
      triggerId !== undefined &&
      ctx.surface.componentsModel.get(triggerId)?.type === "Button";
    return isButton
      ? el(doc, "div", { class: "a2ui-modal__trigger" })
      : el(doc, "button", { type: "button", class: "a2ui-modal__trigger" });
  };
  let activator = makeActivator();
  if (triggerId !== undefined) activator.append(ctx.renderChild(triggerId));

  const swapActivator = (id: string) => {
    if (id !== triggerId) return;
    const next = makeActivator();
    if (next.tagName === activator.tagName) return;
    next.append(...activator.childNodes);
    activator.replaceWith(next);
    activator = next;
  };
  const components = ctx.surface.componentsModel;
  const created = components.onCreated.subscribe((model) =>
    swapActivator(model.id),
  );
  const deleted = components.onDeleted.subscribe(swapActivator);
  ctx.onDispose(() => {
    created.unsubscribe();
    deleted.unsubscribe();
  });

  const returnFocus = () => firstFocusable(activator)?.focus();
  const open = () => {
    if (dialog.open) return;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    closeButton.focus();
  };
  const close = () => {
    if (!dialog.open) return;
    if (typeof dialog.close === "function") {
      dialog.close();
      return;
    }
    dialog.removeAttribute("open");
    returnFocus();
  };

  const wrapper = el(doc, "div", { class: "a2ui-modal" }, [activator, dialog]);
  wrapper.addEventListener("click", (event) => {
    const { target } = event;
    const isTriggerClick = target instanceof Node && activator.contains(target);
    if (isTriggerClick) open();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) close();
  });
  dialog.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    close();
  });
  dialog.addEventListener("close", returnFocus);
  closeButton.addEventListener("click", close);
  ctx.setAccessibilityTarget(dialog);
  return wrapper;
};

/** `Divider`: an `<hr>`; `axis: "vertical"` sets `aria-orientation`. */
export const DividerRenderer: DomComponentRenderer = (ctx) => {
  const hr = el(ctx.document, "hr", { class: "a2ui-divider" });
  ctx.prop("axis", (axis) => {
    const isVertical = axis === "vertical";
    setAttr(hr, "aria-orientation", isVertical ? "vertical" : null);
    setAttr(hr, "data-axis", isVertical ? "vertical" : "horizontal");
  });
  return hr;
};

/** The layout renderers of the basic catalog, keyed by component type. */
export const layoutComponents: DomCatalog = {
  Row: RowRenderer,
  Column: ColumnRenderer,
  List: ListRenderer,
  Card: CardRenderer,
  Tabs: TabsRenderer,
  Modal: ModalRenderer,
  Divider: DividerRenderer,
};

const BORDER =
  "var(--a2ui-color-border,color-mix(in srgb,currentColor 25%,transparent))";
const PRIMARY = "var(--a2ui-color-primary,currentColor)";
const SURFACE =
  "background:var(--a2ui-color-surface,canvas);color:var(--a2ui-color-text,canvastext)";
const FOCUS_RING = `outline:2px solid ${PRIMARY};outline-offset:2px`;
const BUTTON_RESET =
  "font:inherit;color:inherit;background:none;border:0;cursor:pointer;min-width:44px;min-height:44px";

const placement = (
  selector: string,
  attribute: string,
  property: string,
  map: Readonly<Record<string, string>>,
) =>
  Object.entries(map)
    .map(
      ([name, value]) =>
        `:where(${selector}):where([${attribute}=${name}]){${property}:${value}}`,
    )
    .join("");

/** The CSS of the layout components. Zero specificity; theme with `--a2ui-*` custom properties. */
export const layoutStyles = [
  ":where(.a2ui-row,.a2ui-column,.a2ui-list){display:flex;gap:var(--a2ui-gap,.5rem);margin:0;padding:0;min-width:0}",
  ":where(.a2ui-row){flex-direction:row}",
  ":where(.a2ui-column,.a2ui-list){flex-direction:column}",
  ":where(.a2ui-list[data-direction=horizontal]){flex-direction:row}",
  ":where(.a2ui-list){padding-inline-start:1.5em}",
  ":where(.a2ui-list--plain){list-style:none;padding-inline-start:0}",
  ":where(.a2ui-row,.a2ui-column):where([data-justify=stretch])>*{flex:1 1 0}",
  placement(
    ".a2ui-row,.a2ui-column",
    "data-justify",
    "justify-content",
    JUSTIFY,
  ),
  placement(
    ".a2ui-row,.a2ui-column,.a2ui-list",
    "data-align",
    "align-items",
    ALIGN,
  ),
  `:where(.a2ui-card){display:block;padding:1rem;border:1px solid ${BORDER};border-radius:var(--a2ui-radius,.5rem);${SURFACE}}`,
  `:where(.a2ui-tabs__list){display:flex;flex-wrap:wrap;gap:.25rem;border-bottom:1px solid ${BORDER}}`,
  `:where(.a2ui-tabs__tab){${BUTTON_RESET};padding:.5rem 1rem;border-bottom:2px solid transparent}`,
  `:where(.a2ui-tabs__tab[aria-selected=true]){border-bottom-color:${PRIMARY};font-weight:600}`,
  ":where(.a2ui-tabs__panel){padding-top:.75rem}",
  `:where(.a2ui-tabs__tab,.a2ui-tabs__panel,.a2ui-modal__trigger,.a2ui-modal__close):focus-visible{${FOCUS_RING}}`,
  `:where(button.a2ui-modal__trigger){${BUTTON_RESET};padding:0;text-align:inherit}`,
  `:where(.a2ui-modal__dialog){padding:0;max-width:min(90vw,40rem);max-height:85vh;border:1px solid ${BORDER};border-radius:var(--a2ui-radius,.5rem);${SURFACE};font-family:var(--a2ui-font-family,inherit)}`,
  ":where(.a2ui-modal__dialog)::backdrop{background:rgb(0 0 0/.5)}",
  ":where(.a2ui-modal__body){padding:1.5rem}",
  `:where(.a2ui-modal__close){${BUTTON_RESET};float:inline-end;margin:-1rem -1rem 0 0;font-size:1.5rem;line-height:1}`,
  `:where(.a2ui-divider){align-self:stretch;margin:.5rem 0;border:0;border-top:1px solid ${BORDER}}`,
  `:where(.a2ui-divider[data-axis=vertical]){margin:0 .5rem;border-top:0;border-inline-start:1px solid ${BORDER}}`,
].join("\n");
