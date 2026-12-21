import { contentComponents, contentStyles } from "./components/content";
import { inputComponents, inputStyles } from "./components/inputs";
import { layoutComponents, layoutStyles } from "./components/layout";
import type { DomCatalog } from "./renderer";

/**
 * The DOM renderers of all 18 basic catalog components, keyed by component
 * type. Pass it to `renderSurface`, or spread it to add or replace renderers.
 *
 * @example
 * ```ts
 * renderSurface(surface, element, { components: basicDomCatalog });
 * renderSurface(surface, element, {
 *   components: { ...basicDomCatalog, Card: MyCardRenderer },
 * });
 * ```
 */
export const basicDomCatalog: DomCatalog = {
  ...layoutComponents,
  ...contentComponents,
  ...inputComponents,
};

const baseStyles = `
:where(.a2ui-surface){font-family:var(--a2ui-font-family,inherit);color:var(--a2ui-color-text,inherit)}
:where(.a2ui-unknown,.a2ui-error){padding:.5rem .75rem;border:1px dashed currentColor;border-radius:var(--a2ui-radius,.5rem);font-size:.875em}
:where(.a2ui-error){color:var(--a2ui-color-error,#b3261e)}
:where(.a2ui-sr-only){position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}
`;

/**
 * The CSS of the basic catalog: the surface, the unknown-component and error
 * notes, and every component. Zero specificity, so your own rules win.
 * Theme it with the `--a2ui-*` custom properties, for example
 * `--a2ui-color-primary` and `--a2ui-radius`.
 */
export const basicCatalogStyles = [
  baseStyles,
  layoutStyles,
  contentStyles,
  inputStyles,
].join("\n");

const STYLE_ATTRIBUTE = "data-a2ui-basic-catalog";

/**
 * Adds {@link basicCatalogStyles} to the document head once. Later calls
 * for the same document return the same `<style>` element.
 *
 * @param doc - The document to style. Defaults to the global `document`.
 * @returns The `<style data-a2ui-basic-catalog>` element.
 * @example
 * ```ts
 * injectBasicCatalogStyles();
 * ```
 */
export function injectBasicCatalogStyles(doc: Document = document) {
  const existing = doc.head.querySelector<HTMLStyleElement>(
    `style[${STYLE_ATTRIBUTE}]`,
  );
  if (existing) return existing;
  const style = doc.createElement("style");
  style.setAttribute(STYLE_ATTRIBUTE, "");
  style.textContent = basicCatalogStyles;
  doc.head.append(style);
  return style;
}
