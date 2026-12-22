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
 * `--a2ui-color-primary` and `--a2ui-radius`. A theme given to
 * `a2uiRenderer` can also use the CopilotKit names of these variables; see
 * {@link basicCatalogThemeVariables}.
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

const THEME_VARIABLE = /^--a2ui-[a-z0-9-]+$/;

/**
 * The CopilotKit `generativeUI.theme` variables that the basic catalog
 * styles read under their own name, as CopilotKit name to catalog name.
 */
const COPILOTKIT_THEME_NAMES: Readonly<Record<string, string>> = {
  "--a2ui-color-accent": "--a2ui-color-primary",
  "--a2ui-color-on-accent": "--a2ui-color-on-primary",
  "--a2ui-color-text-default": "--a2ui-color-text",
  "--a2ui-color-text-secondary": "--a2ui-color-muted",
  "--a2ui-color-text-danger": "--a2ui-color-error",
  "--a2ui-color-border-default": "--a2ui-color-border",
  "--a2ui-radius-md": "--a2ui-radius",
};

/**
 * The CSS custom properties that a theme sets on a basic catalog surface.
 *
 * - A key that is an `--a2ui-*` variable name with a string value applies
 *   as is. Other keys, such as the `components` of a 1.x theme, are
 *   ignored.
 * - A CopilotKit name that the catalog styles read under another name
 *   also sets that name: `--a2ui-color-accent` sets `--a2ui-color-primary`,
 *   `--a2ui-color-on-accent` sets `--a2ui-color-on-primary`,
 *   `--a2ui-color-text-default` sets `--a2ui-color-text`,
 *   `--a2ui-color-text-secondary` sets `--a2ui-color-muted`,
 *   `--a2ui-color-text-danger` sets `--a2ui-color-error`,
 *   `--a2ui-color-border-default` sets `--a2ui-color-border` and
 *   `--a2ui-radius-md` sets `--a2ui-radius`. A catalog name in the same
 *   theme wins over the CopilotKit name.
 *
 * @param theme - The theme, for example a CopilotKit `generativeUI.theme`.
 * @returns Variable name to value.
 * @example
 * ```ts
 * basicCatalogThemeVariables({ "--a2ui-color-accent": "#5057cc" });
 * // Map { "--a2ui-color-primary" => "#5057cc", "--a2ui-color-accent" => "#5057cc" }
 * ```
 */
export function basicCatalogThemeVariables(
  theme: Readonly<Record<string, unknown>>,
) {
  const entries = Object.entries(theme).filter(
    (entry): entry is [string, string] =>
      THEME_VARIABLE.test(entry[0]) && typeof entry[1] === "string",
  );
  const variables = new Map<string, string>();
  for (const [name, value] of entries) {
    const catalogName = Object.hasOwn(COPILOTKIT_THEME_NAMES, name)
      ? COPILOTKIT_THEME_NAMES[name]
      : undefined;
    if (catalogName !== undefined) variables.set(catalogName, value);
  }
  for (const [name, value] of entries) variables.set(name, value);
  return variables;
}
