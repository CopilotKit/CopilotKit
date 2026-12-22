import { afterEach, describe, expect, it } from "vitest";
import {
  BASIC_CATALOG_ID,
  BASIC_CATALOG_ID_V09,
  basicCatalog,
  basicCatalogV09,
} from "../../catalogs/basic/catalog";
import { MessageProcessor } from "../../processing/message-processor";
import type { A2uiErrorPayload } from "../../state/surface-model";
import type {
  A2uiMessage,
  ComponentInstance,
  ProtocolVersion,
} from "../../types";
import { el } from "../bind";
import { renderSurface } from "../renderer";
import type { DomComponentRenderer } from "../renderer";
import {
  contentComponents,
  renderMarkdown,
  setMarkdownRenderer,
} from "./content";

const Column: DomComponentRenderer = (ctx) =>
  el(
    ctx.document,
    "div",
    { class: "column" },
    ctx.renderChildList(ctx.props.children),
  );

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  cleanups = [];
  setMarkdownRenderer(undefined);
});

function messages(
  version: ProtocolVersion,
  components: ComponentInstance[],
  data: unknown,
) {
  const surfaceId = "main";
  const list: A2uiMessage[] =
    version === "v0.9"
      ? [
          {
            version: "v0.9",
            createSurface: { surfaceId, catalogId: BASIC_CATALOG_ID_V09 },
          },
          { version: "v0.9", updateComponents: { surfaceId, components } },
        ]
      : [
          {
            version: "1.0",
            createSurface: { surfaceId, catalogId: BASIC_CATALOG_ID },
          },
          { version: "1.0", updateComponents: { surfaceId, components } },
        ];
  if (data === undefined) return list;
  list.push(
    version === "v0.9"
      ? {
          version: "v0.9",
          updateDataModel: { surfaceId, path: "/", value: data },
        }
      : {
          version: "1.0",
          updateDataModel: { surfaceId, path: "/", value: data },
        },
  );
  return list;
}

/** Renders `components` (root first) on a basic-catalog surface of `version`. */
function render(
  version: ProtocolVersion,
  components: ComponentInstance[],
  data?: unknown,
) {
  const processor = new MessageProcessor([basicCatalog, basicCatalogV09]);
  processor.processMessages(messages(version, components, data));
  const surface = processor.getSurface("main");
  if (!surface) throw new Error("The surface was not created.");
  const errors: A2uiErrorPayload[] = [];
  surface.onError.subscribe((error) => void errors.push(error));
  const container = document.createElement("div");
  document.body.append(container);
  const view = renderSurface(surface, container, {
    components: { ...contentComponents, Column },
  });
  cleanups.push(() => {
    view.dispose();
    container.remove();
    processor.dispose();
  });
  const root = container.querySelector(".a2ui-surface > *");
  if (!root) throw new Error("Nothing was rendered.");
  const setData = (path: string, value: unknown) =>
    processor.processMessages(
      version === "v0.9"
        ? {
            version: "v0.9",
            updateDataModel: { surfaceId: "main", path, value },
          }
        : {
            version: "1.0",
            updateDataModel: { surfaceId: "main", path, value },
          },
    );
  return { root, container, errors, setData };
}

function text(version: ProtocolVersion, value: string) {
  return render(version, [{ id: "root", component: "Text", text: value }]).root;
}

describe("Text", () => {
  it("renders v0.9 variants as headings, small and span with plain text", () => {
    const { container } = render("v0.9", [
      { id: "root", component: "Column", children: ["a", "b", "c", "d"] },
      { id: "a", component: "Text", text: "Title", variant: "h1" },
      { id: "b", component: "Text", text: "Section", variant: "h3" },
      { id: "c", component: "Text", text: "Note", variant: "caption" },
      { id: "d", component: "Text", text: "**not bold**" },
    ]);

    const rendered = [...container.querySelectorAll(".a2ui-text")].map(
      (node) => [node.tagName, node.className, node.innerHTML],
    );
    expect(rendered).toEqual([
      ["H1", "a2ui-text a2ui-text--h1", "Title"],
      ["H3", "a2ui-text a2ui-text--h3", "Section"],
      ["SMALL", "a2ui-text a2ui-text--caption", "Note"],
      ["SPAN", "a2ui-text a2ui-text--body", "**not bold**"],
    ]);
  });

  it("renders v1.0 Markdown headings, paragraphs, lists and inline marks", () => {
    const root = text(
      "v1.0",
      "## Welcome back\n\nHello **Ada** and *you*,\nsee `code` and _this_.\n\n- one\n* two\n\n3. three\n4. four",
    );

    expect(root.tagName).toBe("SPAN");
    expect(root.innerHTML).toBe(
      "<h2>Welcome back</h2>" +
        "<p>Hello <strong>Ada</strong> and <em>you</em>,<br>see <code>code</code> and <em>this</em>.</p>" +
        "<ul><li>one</li><li>two</li></ul>" +
        '<ol start="3"><li>three</li><li>four</li></ol>',
    );
  });

  it("keeps a single v1.0 paragraph inline and leaves other syntax literal", () => {
    const root = text("v1.0", "Send ###### now snake_case_name <b>x</b>");

    expect(root.innerHTML).toBe(
      "Send ###### now snake_case_name &lt;b&gt;x&lt;/b&gt;",
    );
  });

  it("links safe Markdown URLs in a new tab and shows unsafe ones as text", () => {
    const root = text(
      "v1.0",
      "[Docs](https://a2ui.org/docs) or [click](javascript:alert%281%29)",
    );

    const links = [...root.querySelectorAll("a")];
    expect(links.map((link) => [link.href, link.target, link.rel])).toEqual([
      ["https://a2ui.org/docs", "_blank", "noopener noreferrer"],
    ]);
    expect(links[0]?.textContent).toBe("Docs (opens in a new tab)");
    expect(root.textContent).toBe("Docs (opens in a new tab) or click");
  });

  it("uses the Markdown renderer set with setMarkdownRenderer", () => {
    setMarkdownRenderer((doc, markdown) =>
      el(doc, "mark", {}, [markdown.toUpperCase()]),
    );

    expect(text("v1.0", "# hi").innerHTML).toBe("<mark># HI</mark>");
  });

  it.each([
    ["v0.9", { path: "/name" }, "Ada", "Grace"],
    ["v1.0", { "@path": "/name" }, "Ada", "**Grace**"],
  ] as const)(
    "updates %s text in place when its data changes",
    (version, binding, first, next) => {
      const { root, setData } = render(
        version,
        [{ id: "root", component: "Text", text: binding }],
        { name: first },
      );
      expect(root.textContent).toBe("Ada");

      setData("/name", next);

      expect(root.isConnected).toBe(true);
      expect(root.innerHTML).toBe(
        version === "v0.9" ? "Grace" : "<strong>Grace</strong>",
      );
    },
  );
});

describe("renderMarkdown", () => {
  it("builds nodes without parsing HTML", () => {
    const fragment = renderMarkdown(document, "<img src=x onerror=alert(1)>");

    expect(fragment.querySelector("img")).toBeNull();
    expect(fragment.textContent).toBe("<img src=x onerror=alert(1)>");
  });
});

describe("Image", () => {
  function image(props: Omit<ComponentInstance, "id" | "component">) {
    const { root } = render("v1.0", [
      { id: "root", component: "Image", ...props },
    ]);
    if (!(root instanceof HTMLImageElement))
      throw new Error("No <img> was rendered.");
    return root;
  }

  it("renders a safe url, the description as alt and default classes", () => {
    const img = image({
      url: "https://cdn.test/cat.png",
      description: "A cat",
    });

    expect(img.getAttribute("src")).toBe("https://cdn.test/cat.png");
    expect(img.alt).toBe("A cat");
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.className).toBe(
      "a2ui-image a2ui-image--mediumFeature a2ui-image--fit-fill",
    );
  });

  it("maps variant and fit to classes and is decorative without a description", () => {
    const img = image({ url: "/me.png", variant: "avatar", fit: "scaleDown" });

    expect(img.className).toBe(
      "a2ui-image a2ui-image--avatar a2ui-image--fit-scaleDown",
    );
    expect(img.getAttribute("alt")).toBe("");
  });

  it.each(["javascript:alert(1)", "data:text/html,<script>alert(1)</script>"])(
    "leaves no src for %s",
    (url) => {
      expect(image({ url }).hasAttribute("src")).toBe(false);
    },
  );
});

describe("Icon", () => {
  it("renders a name as a hidden Material Symbols ligature", () => {
    const { root } = render("v1.0", [
      { id: "root", component: "Icon", name: "arrowBack" },
    ]);

    expect(root.outerHTML).toBe(
      '<span class="a2ui-icon" aria-hidden="true" data-icon="arrowBack">arrow_back</span>',
    );
  });

  it("names the icon as an image when accessibility.label is set", () => {
    const { root } = render("v1.0", [
      {
        id: "root",
        component: "Icon",
        name: "play",
        "@accessibility": { label: "Play" },
      },
    ]);

    expect(root.getAttribute("role")).toBe("img");
    expect(root.getAttribute("aria-label")).toBe("Play");
    expect(root.hasAttribute("aria-hidden")).toBe(false);
    expect(root.textContent).toBe("play_arrow");
  });

  it("renders a valid v0.9 svgPath as an svg path", () => {
    const { root } = render("v0.9", [
      { id: "root", component: "Icon", name: { svgPath: "M12 2L2 22h20z" } },
    ]);

    const svg = root.querySelector("svg");
    expect(svg?.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(svg?.querySelector("path")?.getAttribute("d")).toBe(
      "M12 2L2 22h20z",
    );
  });

  it("refuses and reports an svgPath that is not path data", () => {
    const { root, errors } = render("v1.0", [
      {
        id: "root",
        component: "Icon",
        name: { svgPath: 'M0 0" onload="alert(1)' },
      },
    ]);

    expect(root.querySelector("svg")).toBeNull();
    expect(errors.map((error) => error.message)).toEqual([
      "Icon 'root' has an invalid svgPath.",
    ]);
  });
});

describe("Video", () => {
  it("renders a v1.0 video with controls, a safe url and poster", () => {
    const { root } = render("v1.0", [
      {
        id: "root",
        component: "Video",
        url: "https://cdn.test/clip.mp4",
        posterUrl: "https://cdn.test/poster.jpg",
      },
    ]);

    expect(root.tagName).toBe("VIDEO");
    expect(root.hasAttribute("controls")).toBe(true);
    expect(root.getAttribute("src")).toBe("https://cdn.test/clip.mp4");
    expect(root.getAttribute("poster")).toBe("https://cdn.test/poster.jpg");
  });

  it("drops an unsafe poster", () => {
    const { root } = render("v1.0", [
      {
        id: "root",
        component: "Video",
        url: "/clip.mp4",
        posterUrl: "javascript:alert(1)",
      },
    ]);

    expect(root.hasAttribute("poster")).toBe(false);
  });
});

describe("AudioPlayer", () => {
  it("shows the description as a caption that names the player", () => {
    const { root } = render("v1.0", [
      {
        id: "root",
        component: "AudioPlayer",
        url: "/talk.mp3",
        description: "Episode 1",
      },
    ]);

    const caption = root.querySelector("figcaption");
    const audio = root.querySelector("audio");
    expect(root.tagName).toBe("FIGURE");
    expect(caption?.textContent).toBe("Episode 1");
    expect(caption?.hidden).toBe(false);
    expect(audio?.getAttribute("aria-labelledby")).toBe(caption?.id);
    expect(audio?.getAttribute("src")).toBe("/talk.mp3");
  });

  it("hides the empty caption without a description", () => {
    const { root } = render("v1.0", [
      { id: "root", component: "AudioPlayer", url: "/talk.mp3" },
    ]);

    expect(root.querySelector("figcaption")?.hidden).toBe(true);
    expect(root.querySelector("audio")?.hasAttribute("aria-labelledby")).toBe(
      false,
    );
  });
});
