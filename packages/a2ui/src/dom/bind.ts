import { coerceToString } from "../functions/basic-functions";

/** An attribute value for {@link el} and {@link setAttr}: `null`, `undefined` and `false` remove it, `true` sets it empty. */
export type AttrValue = string | number | boolean | null | undefined;

/** A child for {@link el}: a node, or a string that becomes a text node. Nullish children are skipped. */
export type ElChild = Node | string | null | undefined;

const EVENT_HANDLER_ATTRIBUTE = /^on/i;

/**
 * Sets or removes one attribute. Inline event handler attributes (`on*`)
 * are refused: add listeners with `addEventListener`.
 *
 * @param element - The element to change.
 * @param name - The attribute name, for example `"aria-label"`.
 * @param value - The value. `null`, `undefined` and `false` remove the attribute; `true` sets it to `""`.
 * @throws Error when `name` starts with `on`.
 * @example
 * ```ts
 * setAttr(input, "aria-invalid", !result.valid);
 * ```
 */
export function setAttr(element: Element, name: string, value: AttrValue) {
  if (EVENT_HANDLER_ATTRIBUTE.test(name)) {
    throw new Error(`Refusing to set the event handler attribute '${name}'.`);
  }
  const isRemoved = value === null || value === undefined || value === false;
  if (isRemoved) {
    element.removeAttribute(name);
    return;
  }
  element.setAttribute(name, value === true ? "" : String(value));
}

/**
 * Creates an element with attributes and children. Strings become text
 * nodes, so agent data is never parsed as HTML.
 *
 * @param doc - The document that owns the element.
 * @param tag - The tag name, for example `"button"`.
 * @param attrs - Attributes, set with {@link setAttr}.
 * @param children - Nodes or strings to append.
 * @example
 * ```ts
 * const button = el(ctx.document, "button", { type: "button", class: "a2ui-button" }, ["Send"]);
 * ```
 */
export function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  attrs: Readonly<Record<string, AttrValue>> = {},
  children: readonly ElChild[] = [],
) {
  const element = doc.createElement(tag);
  const entries = Object.entries(attrs);
  for (const [name, value] of entries) setAttr(element, name, value);
  for (const child of children) {
    if (child !== null && child !== undefined) element.append(child);
  }
  return element;
}

/**
 * Shows a resolved value as the element's text (`""` for nullish, JSON for
 * objects). Never parses HTML.
 *
 * @param element - The element whose text to replace.
 * @param value - A resolved prop value.
 */
export function setText(element: Node, value: unknown) {
  const text = coerceToString(value);
  if (element.textContent !== text) element.textContent = text;
}

/**
 * A finite number from a number or a numeric string, else `undefined`.
 *
 * @param value - A resolved prop value.
 */
export function asNumber(value: unknown) {
  if (typeof value === "number")
    return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * The strings of an array; `[]` for anything that is not an array.
 *
 * @param value - A resolved prop value.
 */
export function asStringArray(value: unknown) {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

/** What a URL is for: `"media"` (img, video, audio src) or `"link"` (a href). */
export type UrlKind = "media" | "link";

const URL_BASE = "https://a2ui.invalid/";
const MEDIA_DATA_URL = /^data:(?:image|audio|video)\//i;

/**
 * The trimmed URL when it is safe to put in a `src` or `href`, else
 * `undefined`. Allowed: `http:`, `https:` and relative URLs; for media also
 * `blob:` and `data:image/*`, `data:audio/*`, `data:video/*`; for links also
 * `mailto:`. Everything else (`javascript:`, `data:text/html`, ...) is refused.
 *
 * @param value - A resolved prop value.
 * @param kind - `"media"` or `"link"`.
 * @example
 * ```ts
 * safeUrl("javascript:alert(1)", "link"); // undefined
 * safeUrl("/logo.png", "media"); // "/logo.png"
 * ```
 */
export function safeUrl(value: unknown, kind: UrlKind) {
  if (typeof value !== "string") return undefined;
  const url = value.trim();
  if (!url) return undefined;
  let protocol: string;
  try {
    protocol = new URL(url, URL_BASE).protocol;
  } catch {
    return undefined;
  }
  switch (protocol) {
    case "http:":
    case "https:":
      return url;
    case "mailto:":
      return kind === "link" ? url : undefined;
    case "blob:":
      return kind === "media" ? url : undefined;
    case "data:":
      return kind === "media" && MEDIA_DATA_URL.test(url) ? url : undefined;
    default:
      return undefined;
  }
}
