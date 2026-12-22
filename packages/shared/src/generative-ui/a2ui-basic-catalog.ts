/**
 * The changes that put a component of the A2UI basic catalog on the
 * standard catalog. The standard catalog uses the names of the basic
 * catalog, but some of its props differ. The runtime applies them to the
 * surfaces of an A2UI agent, and the Standard UI bridge of core to a surface
 * whose A2UI catalog is the basic catalog.
 */

import type { A2UIComponentNode } from "./types";

/** v0.9 `Text` heading variants as `Title` sizes, largest first. */
const HEADING_SIZES: Readonly<Record<string, string>> = {
  h1: "2xl",
  h2: "xl",
  h3: "lg",
  h4: "md",
  h5: "sm",
};

/**
 * A line that starts a Markdown block: a heading, a list item, a quote or a
 * code fence. A2UI 1.0 writes a heading as Markdown in `Text`.
 */
const BLOCK_MARKDOWN =
  /^ {0,3}(?:#{1,6}[ \t]|[-*+][ \t]|\d{1,9}[.)][ \t]|>|```|~~~)/m;

/**
 * One component of the A2UI basic catalog (an A2UI 1.0 component, with bare
 * envelope keys such as `checks`) as a component of the standard catalog.
 * Every other component, and every other prop, stays.
 *
 * - `Text` with `variant` `caption` becomes `Caption`. A v0.9 heading
 *   variant (`h1` to `h5`) becomes `Title`, of size `2xl` to `sm`. Caption
 *   and Title have no `weight`, so it goes too. `body` only goes.
 * - `Text` whose literal text has a Markdown block (a heading, a list, a
 *   quote or a code fence) becomes `Markdown`, with no `weight`: the
 *   standard `Text` shows only inline Markdown.
 * - `Button.action` becomes `onClick`.
 * - `TextField.validationRegexp` becomes a `regex` check on its value.
 *
 * @param node - The component, for example from an `updateComponents`.
 * @returns The component for the standard catalog: a new object when it
 *   changes, else `node`.
 *
 * @example
 * ```ts
 * ɵapplyA2UIBasicCatalogChanges({ id: "t", component: "Text", text: "## Flights" });
 * // { id: "t", component: "Markdown", text: "## Flights" }
 * ```
 */
export function ɵapplyA2UIBasicCatalogChanges(
  node: A2UIComponentNode,
): A2UIComponentNode;
export function ɵapplyA2UIBasicCatalogChanges(
  node: Record<string, unknown>,
): Record<string, unknown>;
export function ɵapplyA2UIBasicCatalogChanges(
  node: Record<string, unknown>,
): Record<string, unknown> {
  if (node.component === "Text") return textChanges(node);
  if (node.component === "Button" && "action" in node) {
    const { action, ...rest } = node;
    return { ...rest, onClick: action };
  }
  if (node.component === "TextField" && "validationRegexp" in node) {
    const { validationRegexp, ...rest } = node;
    if (typeof validationRegexp !== "string" || rest.value === undefined) {
      return rest;
    }
    const check = {
      condition: {
        "@call": "regex",
        args: { value: rest.value, pattern: validationRegexp },
      },
    };
    const checks = Array.isArray(rest.checks) ? rest.checks : [];
    return { ...rest, checks: [...checks, check] };
  }
  return node;
}

/** The changes of one basic catalog `Text`. */
function textChanges(node: Record<string, unknown>): Record<string, unknown> {
  const { variant, weight, ...rest } = node;
  const size = typeof variant === "string" ? HEADING_SIZES[variant] : undefined;
  if (size !== undefined) return { ...rest, component: "Title", size };
  if (variant === "caption") return { ...rest, component: "Caption" };
  const isBlock =
    typeof rest.text === "string" && BLOCK_MARKDOWN.test(rest.text);
  if (isBlock) return { ...rest, component: "Markdown" };
  if (variant === undefined) return node;
  return weight === undefined ? rest : { ...rest, weight };
}
