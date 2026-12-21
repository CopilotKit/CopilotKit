import { coerceToString } from "../../functions/basic-functions";
import { isRecord } from "../../utils";
import { el, safeUrl, setAttr, setText } from "../bind";
import type { DomCatalog, DomComponentRenderer } from "../renderer";

/**
 * Renders the Markdown of a v1.0 `Text` to DOM nodes. It must build nodes
 * (never parse agent text as HTML) and must not trust link URLs.
 */
export type MarkdownRenderer = (doc: Document, markdown: string) => Node;

let markdownRenderer: MarkdownRenderer | undefined;

/**
 * Replaces the Markdown renderer of every v1.0 `Text`, for example to
 * support more syntax. Pass `undefined` to go back to {@link renderMarkdown}.
 * Texts that are already on the page change at their next text update.
 *
 * @param renderer - Builds DOM nodes from Markdown. It owns the safety of what it builds.
 * @example
 * ```ts
 * setMarkdownRenderer((doc, markdown) => doc.createTextNode(markdown));
 * ```
 */
export function setMarkdownRenderer(renderer: MarkdownRenderer | undefined) {
  markdownRenderer = renderer;
}

/** The Markdown renderer set with {@link setMarkdownRenderer}, if any. */
export function getMarkdownRenderer() {
  return markdownRenderer;
}

const HEADING = /^(#{1,5})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
const LIST_ITEM = /^[ \t]{0,3}(?:[-*]|(\d{1,9})\.)[ \t]+(.*)$/;
const CONTINUATION = /^[ \t]+\S/;
const INLINE =
  /`([^`]+)`|\[([^\]]+)\]\(([^()\s]+)\)|\*\*(?=\S)(.+?)(?<=\S)\*\*|\*(?=\S)(.+?)(?<=\S)\*|(?<!\w)_(?=\S)(.+?)(?<=\S)_(?!\w)/g;

function appendText(doc: Document, parent: Node, text: string) {
  if (text) parent.appendChild(doc.createTextNode(text));
}

function appendInline(
  doc: Document,
  parent: Node,
  text: string,
  allowLinks = true,
) {
  let last = 0;
  const matches = text.matchAll(INLINE);
  for (const match of matches) {
    const [whole, code, label, href, bold, star, underscore] = match;
    appendText(doc, parent, text.slice(last, match.index));
    last = match.index + whole.length;
    if (code !== undefined) {
      parent.appendChild(el(doc, "code", {}, [code]));
      continue;
    }
    if (label !== undefined) {
      const url = allowLinks ? safeUrl(href, "link") : undefined;
      if (!url) {
        appendInline(doc, parent, label, false);
        continue;
      }
      const link = el(doc, "a", {
        href: url,
        target: "_blank",
        rel: "noopener noreferrer",
      });
      appendInline(doc, link, label, false);
      link.append(
        el(doc, "span", { class: "a2ui-sr-only" }, [" (opens in a new tab)"]),
      );
      parent.appendChild(link);
      continue;
    }
    const emphasis = doc.createElement(bold === undefined ? "em" : "strong");
    appendInline(doc, emphasis, bold ?? star ?? underscore ?? "", allowLinks);
    parent.appendChild(emphasis);
  }
  appendText(doc, parent, text.slice(last));
}

/**
 * Renders a small, safe Markdown subset to DOM nodes, never through HTML
 * parsing. Blocks: `#` to `#####` headings, paragraphs split by blank
 * lines (a single line break stays a `<br>`), `-` / `*` and `1.` lists.
 * Inline: `**bold**`, `*italic*`, `_italic_`, `` `code` `` and
 * `[text](url)`. A link opens in a new tab; a link whose URL is not
 * `http(s):`, `mailto:` or relative shows only its text. Anything else
 * stays literal text.
 *
 * @param doc - The document to create the nodes in.
 * @param source - The Markdown text.
 * @example
 * ```ts
 * element.replaceChildren(renderMarkdown(document, "## Hi\n\nSee [docs](https://a2ui.org)."));
 * ```
 */
export function renderMarkdown(doc: Document, source: string) {
  const fragment = doc.createDocumentFragment();
  let paragraph: HTMLParagraphElement | undefined;
  let list: HTMLOListElement | HTMLUListElement | undefined;
  const lines = source.split(/\r\n?|\n/);
  for (const line of lines) {
    const heading = HEADING.exec(line);
    const item = LIST_ITEM.exec(line);
    if (!line.trim() || heading || item) {
      paragraph = undefined;
    }
    if (!line.trim()) {
      list = undefined;
      continue;
    }
    if (heading) {
      list = undefined;
      const level = heading[1]?.length ?? 1;
      const element = doc.createElement(`h${level}`);
      appendInline(doc, element, heading[2] ?? "");
      fragment.append(element);
      continue;
    }
    if (item) {
      const start = item[1];
      const tag = start === undefined ? "UL" : "OL";
      if (list?.tagName !== tag) {
        list = start === undefined ? el(doc, "ul") : el(doc, "ol");
        if (start !== undefined && start !== "1")
          list.setAttribute("start", String(Number(start)));
        fragment.append(list);
      }
      const entry = el(doc, "li");
      appendInline(doc, entry, item[2] ?? "");
      list.append(entry);
      continue;
    }
    const lastItem = list?.lastElementChild;
    if (lastItem && CONTINUATION.test(line)) {
      lastItem.append(el(doc, "br"));
      appendInline(doc, lastItem, line.trim());
      continue;
    }
    list = undefined;
    if (paragraph) {
      paragraph.append(el(doc, "br"));
    } else {
      paragraph = el(doc, "p");
      fragment.append(paragraph);
    }
    appendInline(doc, paragraph, line.trim());
  }
  return fragment;
}

/** The nodes to show: a lone paragraph is unwrapped so short text stays inline. */
function inlineNodes(content: Node) {
  const isFragment = content.nodeType === content.DOCUMENT_FRAGMENT_NODE;
  const only =
    isFragment && content.childNodes.length === 1 ? content.firstChild : null;
  return only?.nodeName === "P" ? [...only.childNodes] : [content];
}

const HEADING_VARIANTS = ["h1", "h2", "h3", "h4", "h5"] as const;

function hasAccessibilityLabel(props: Readonly<Record<string, unknown>>) {
  const attributes = props["@accessibility"] ?? props.accessibility;
  return isRecord(attributes) && "label" in attributes;
}

/**
 * `Text`. v0.9: `h1`..`h5` variants render as headings, `caption` as
 * `<small>`, `body` as `<span>`; the text is plain. v1.0: the text is
 * Markdown, rendered by {@link getMarkdownRenderer} or else
 * {@link renderMarkdown}; `caption` renders as `<small>`.
 */
export const TextRenderer: DomComponentRenderer = (ctx) => {
  const variant = ctx.props.variant;
  const heading = HEADING_VARIANTS.find((level) => level === variant);
  const isCaption = variant === "caption";
  const isV09 = ctx.surface.version === "v0.9";
  const tag = isV09 && heading ? heading : isCaption ? "small" : "span";
  const modifier = (isV09 && heading) || (isCaption ? "caption" : "body");
  const element = el(ctx.document, tag, {
    class: `a2ui-text a2ui-text--${modifier}`,
  });
  ctx.prop("text", (text) => {
    if (isV09) {
      setText(element, text);
      return;
    }
    const render = markdownRenderer ?? renderMarkdown;
    element.replaceChildren(
      ...inlineNodes(render(ctx.document, coerceToString(text))),
    );
  });
  return element;
};

const IMAGE_FITS = ["contain", "cover", "fill", "none", "scaleDown"] as const;
const IMAGE_VARIANTS = [
  "icon",
  "avatar",
  "smallFeature",
  "mediumFeature",
  "largeFeature",
  "header",
] as const;

/**
 * `Image`: an `<img loading="lazy">`. Its `alt` is the `description`, or
 * empty (decorative) without one. An unsafe `url` leaves no `src`.
 */
export const ImageRenderer: DomComponentRenderer = (ctx) => {
  const image = el(ctx.document, "img", {
    alt: "",
    loading: "lazy",
    decoding: "async",
  });
  let fit: string | undefined;
  let variant: string | undefined;
  const updateClass = () => {
    image.className = [
      "a2ui-image",
      variant && `a2ui-image--${variant}`,
      fit && `a2ui-image--fit-${fit}`,
    ]
      .filter(Boolean)
      .join(" ");
  };
  ctx.prop("url", (url) => setAttr(image, "src", safeUrl(url, "media")));
  ctx.prop("description", (description) =>
    setAttr(image, "alt", coerceToString(description)),
  );
  ctx.prop("fit", (value) => {
    fit = IMAGE_FITS.find((name) => name === value);
    updateClass();
  });
  ctx.prop("variant", (value) => {
    variant = IMAGE_VARIANTS.find((name) => name === value);
    updateClass();
  });
  return image;
};

const ICON_NAME_OVERRIDES = new Map([
  ["play", "play_arrow"],
  ["rewind", "fast_rewind"],
  ["favoriteOff", "favorite_border"],
  ["starOff", "star_border"],
]);
const SVG_NS = "http://www.w3.org/2000/svg";
const SVG_PATH = /^[MmLlHhVvCcSsQqTtAaZz0-9eE.,\s+-]+$/;
const MAX_SVG_PATH_LENGTH = 8192;

function ligatureName(name: string) {
  return (
    ICON_NAME_OVERRIDES.get(name) ??
    name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)
  );
}

function isSafeSvgPath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path.length <= MAX_SVG_PATH_LENGTH &&
    SVG_PATH.test(path)
  );
}

/**
 * `Icon`. A `name` renders as a Material Symbols ligature (`arrowBack` ->
 * `arrow_back`) in `span.a2ui-icon[data-icon]`. No icon font is bundled:
 * the host page loads one (set `--a2ui-icon-font-family`) or replaces
 * this renderer. `{ svgPath }` renders a 24x24 `<svg>`; a path with
 * anything but path commands and numbers is refused and reported. The
 * icon is hidden from assistive tech unless `accessibility.label` names it.
 */
export const IconRenderer: DomComponentRenderer = (ctx) => {
  const doc = ctx.document;
  const isLabelled = hasAccessibilityLabel(ctx.props);
  const icon = el(doc, "span", {
    class: "a2ui-icon",
    role: isLabelled ? "img" : null,
    "aria-hidden": isLabelled ? null : "true",
  });
  ctx.bind(ctx.props.name, (name) => {
    icon.replaceChildren();
    setAttr(icon, "data-icon", typeof name === "string" ? name : null);
    if (typeof name === "string") {
      icon.append(ligatureName(name));
      return;
    }
    if (!isRecord(name)) return;
    const path = name.svgPath;
    if (!isSafeSvgPath(path)) {
      ctx.reportError(
        new Error(`Icon '${ctx.componentId}' has an invalid svgPath.`),
      );
      return;
    }
    const svg = doc.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    const shape = doc.createElementNS(SVG_NS, "path");
    shape.setAttribute("d", path);
    svg.append(shape);
    icon.append(svg);
  });
  return icon;
};

/** `Video`: `<video controls preload="metadata">` with a safe `url` and v1.0 `posterUrl`. */
export const VideoRenderer: DomComponentRenderer = (ctx) => {
  const video = el(ctx.document, "video", {
    class: "a2ui-video",
    controls: true,
    preload: "metadata",
  });
  ctx.prop("url", (url) => setAttr(video, "src", safeUrl(url, "media")));
  ctx.prop("posterUrl", (url) =>
    setAttr(video, "poster", safeUrl(url, "media")),
  );
  return video;
};

/**
 * `AudioPlayer`: `<figure>` with `<audio controls>`. A `description` shows
 * as the `<figcaption>` and names the player, unless `accessibility.label` does.
 */
export const AudioPlayerRenderer: DomComponentRenderer = (ctx) => {
  const doc = ctx.document;
  const captionId = ctx.uniqueId("caption");
  const isLabelled = hasAccessibilityLabel(ctx.props);
  const audio = el(doc, "audio", {
    class: "a2ui-audio-player__audio",
    controls: true,
    preload: "metadata",
  });
  const caption = el(doc, "figcaption", {
    id: captionId,
    class: "a2ui-audio-player__caption",
    hidden: true,
  });
  ctx.prop("url", (url) => setAttr(audio, "src", safeUrl(url, "media")));
  ctx.prop("description", (description) => {
    const text = coerceToString(description);
    setText(caption, text);
    caption.hidden = !text;
    setAttr(audio, "aria-labelledby", text && !isLabelled ? captionId : null);
  });
  ctx.setAccessibilityTarget(audio);
  return el(doc, "figure", { class: "a2ui-audio-player" }, [caption, audio]);
};

/** The DOM renderers of the basic catalog content components. */
export const contentComponents: DomCatalog = {
  Text: TextRenderer,
  Image: ImageRenderer,
  Icon: IconRenderer,
  Video: VideoRenderer,
  AudioPlayer: AudioPlayerRenderer,
};

const MUTED =
  "var(--a2ui-color-muted,color-mix(in srgb,currentColor 72%,transparent))";

/** The CSS of {@link contentComponents}. Theme it with the `--a2ui-*` custom properties. */
export const contentStyles = `
:where(.a2ui-text){color:var(--a2ui-color-text,inherit);font-family:var(--a2ui-font-family,inherit)}
:where(h1,h2,h3,h4,h5).a2ui-text,:where(.a2ui-text) :where(h1,h2,h3,h4,h5){margin:0 0 .5em;line-height:1.2}
:where(.a2ui-text) :where(p,ul,ol){margin:0 0 .5em}
:where(.a2ui-text)>:where(:last-child),:where(h1,h2,h3,h4,h5).a2ui-text{margin-bottom:0}
:where(.a2ui-text--caption){font-size:.875em;color:${MUTED}}
:where(.a2ui-text) :where(code){font-family:ui-monospace,monospace;font-size:.9em;padding:0 .25em;border-radius:var(--a2ui-radius,.25rem);background:color-mix(in srgb,currentColor 10%,transparent)}
:where(.a2ui-text) :where(a){color:var(--a2ui-color-primary,LinkText)}
:where(.a2ui-text) :where(a):focus-visible{outline:2px solid currentColor;outline-offset:2px}
:where(.a2ui-image){display:block;max-width:100%;height:auto}
:where(.a2ui-image--icon){width:1.5rem;height:1.5rem}
:where(.a2ui-image--avatar){width:2.5rem;height:2.5rem;border-radius:50%}
:where(.a2ui-image--smallFeature){max-width:6.25rem}
:where(.a2ui-image--largeFeature){width:100%;max-height:25rem}
:where(.a2ui-image--header){width:100%;height:12.5rem}
:where(.a2ui-image--fit-contain){object-fit:contain}
:where(.a2ui-image--fit-cover){object-fit:cover}
:where(.a2ui-image--fit-fill){object-fit:fill}
:where(.a2ui-image--fit-none){object-fit:none}
:where(.a2ui-image--fit-scaleDown){object-fit:scale-down}
:where(.a2ui-icon){display:inline-flex;align-items:center;justify-content:center;flex:none;width:var(--a2ui-icon-size,1.5rem);height:var(--a2ui-icon-size,1.5rem);overflow:hidden;font-family:var(--a2ui-icon-font-family,"Material Symbols Outlined","Material Icons");font-size:var(--a2ui-icon-size,1.5rem);font-style:normal;font-weight:400;line-height:1;white-space:nowrap;font-feature-settings:"liga";vertical-align:middle}
:where(.a2ui-icon) :where(svg){width:100%;height:100%;fill:currentColor}
:where(.a2ui-video){display:block;width:100%;height:auto;border-radius:var(--a2ui-radius,0)}
:where(.a2ui-audio-player){display:flex;flex-direction:column;gap:.25rem;margin:0}
:where(.a2ui-audio-player__caption){font-size:.875em;color:${MUTED}}
:where(.a2ui-audio-player__audio){width:100%}
`;
