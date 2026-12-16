import { FRONTEND_OPTIONS, isChannelFrontend } from "./frontend-options";
import type { FrontendId } from "./frontend-options";
import { CHANNEL_GUIDE_ROUTES } from "./channel-guide-routes";
import type { ChannelGuideSection } from "./channel-guide-routes";
import { buildFrameworkNav, loadDoc, SHARED_GROUP } from "./docs-render";
import { getDocsFolder, ROOT_FRAMEWORK } from "./registry";
import type { NavNode } from "./docs-render";

export type FrontendPageId = Exclude<FrontendId, "react">;

export const FRONTEND_PAGE_IDS = FRONTEND_OPTIONS.filter(
  (option) => option.id !== "react",
).map((option) => option.id) as FrontendPageId[];

export function getFrontendContentSlug(id: FrontendPageId): string {
  return `frontends/${id}`;
}

/**
 * A frontend's page for a topic has the topic's own slug (Angular's frontend
 * tools page is `/angular/frontend-tools`), so the canonical slug is the
 * slug, without a route group.
 */
export function getFrontendCanonicalSlug(
  _id: FrontendPageId,
  slugPath: string,
): string {
  return slugPath.startsWith("(other)/")
    ? slugPath.slice("(other)/".length)
    : slugPath;
}

/**
 * Each frontend's reference docs: a path on this site, or an absolute URL
 * when the reference lives elsewhere.
 */
const FRONTEND_REFERENCE_HREFS = {
  // A React SPA uses the root React reference unchanged.
  "react-spa": "/reference",
  vue: "/reference/vue",
  "react-native": "/reference/react-native",
  angular: "/reference/angular",
  // The Dart API docs are on pub.dev, pinned to the version the guide installs.
  flutter: "https://pub.dev/documentation/copilotkit_flutter/0.1.0/",
  slack: "/reference/channels",
  teams: "/reference/channels",
} satisfies Record<FrontendPageId, string>;

export function getFrontendReferenceHref(id: FrontendPageId): string {
  return FRONTEND_REFERENCE_HREFS[id];
}

function getChannelGuidePages(
  section: ChannelGuideSection,
  excludeSlugs: readonly string[] = [],
): NavNode[] {
  return CHANNEL_GUIDE_ROUTES.filter(
    (route) => route.section === section && !excludeSlugs.includes(route.slug),
  ).map((route) => ({
    type: "page",
    title: route.navTitle,
    slug: route.slug,
  }));
}

export function getFrontendQuickstartNavTree(id: FrontendPageId): NavNode[] {
  if (isChannelFrontend(id)) {
    return [
      { type: "section", title: "Getting Started", icon: "lucide/Rocket" },
      { type: "page", title: "Overview", slug: "" },
      ...getChannelGuidePages("getting-started", ["overview"]),
      {
        type: "page",
        title: "Connect and run your agent",
        slug: "connect",
      },
      { type: "section", title: "Build", icon: "lucide/Wand2" },
      ...getChannelGuidePages("build"),
      { type: "section", title: "Production", icon: "lucide/ServerCog" },
      ...getChannelGuidePages("production"),
      {
        type: "page",
        title: "API reference",
        slug: "reference/channels",
        href: "/reference/channels",
      },
    ];
  }
  return buildAppFrontendNavTree(id === "react-spa" ? "vue" : id);
}

/** First segments that are folders of their own, never a frontend's page. */
const NON_PAGE_ROOTS = new Set(["frontends", "channels", "integrations"]);

/**
 * Whether `frontend` has a page at `slugPath`, by where the page lives (the
 * docs app's rule, shell-docs/src/lib/live-pages.ts): the frontend's own
 * folder (`frontends/vue`; Slack and Teams also share `channels`), the
 * frontend-neutral pages in `docs/(shared)`, and on React the pages at the
 * content root as well.
 */
export function frontendHasPage(id: FrontendId, slugPath: string): boolean {
  const slug = slugPath.split("/").filter(Boolean).join("/");
  if (NON_PAGE_ROOTS.has(slug.split("/")[0])) return false;
  const isReact = id === "react" || id === "react-spa";
  const folders = isChannelFrontend(id)
    ? [`frontends/${id}`, "channels"]
    : [`frontends/${id}`];
  if (
    !isReact &&
    folders.some((folder) => loadDoc(slug ? `${folder}/${slug}` : folder))
  ) {
    return true;
  }
  if (slug === "") return false;
  const doc = loadDoc(isReact ? slug : `${SHARED_GROUP}/${slug}`);
  return doc !== null && (doc.fm.surfaces?.includes(SURFACES[id]) ?? true);
}

const SURFACES = {
  react: "web",
  "react-spa": "web",
  vue: "web",
  angular: "web",
  "react-native": "mobile",
  flutter: "mobile",
  slack: "channel",
  teams: "channel",
} satisfies Record<FrontendId, "web" | "mobile" | "channel">;

function filterFrontendNavNodes(id: FrontendId, nodes: NavNode[]): NavNode[] {
  const filtered: NavNode[] = [];
  let sectionIndex: number | null = null;
  let sectionHasPages = false;

  for (const node of nodes) {
    if (node.type === "section") {
      if (sectionIndex !== null && !sectionHasPages) {
        filtered.splice(sectionIndex, 1);
      }
      filtered.push(node);
      sectionIndex = filtered.length - 1;
      sectionHasPages = false;
      continue;
    }

    if (node.type === "group") {
      const children = filterFrontendNavNodes(id, node.children);
      if (children.length === 0) continue;
      filtered.push({ ...node, children });
      sectionHasPages = true;
      continue;
    }

    if (node.slug === "" || !frontendHasPage(id, node.slug)) continue;
    filtered.push(node);
    sectionHasPages = true;
  }

  if (sectionIndex !== null && !sectionHasPages) {
    filtered.splice(sectionIndex, 1);
  }

  return filtered;
}

/**
 * An app frontend's sidebar (Vue, Angular, React Native): the built-in
 * agent's (`buildFrameworkNav`), keeping only the rows whose page the
 * frontend has (`frontendHasPage`), after its own quickstart. The docs app
 * draws the same rows (shell-docs/src/proto/live-tree.tsx).
 */
export function buildAppFrontendNavTree(id: FrontendPageId): NavNode[] {
  return [
    { type: "page", title: "Quickstart", slug: "" },
    ...filterFrontendNavNodes(
      id,
      buildFrameworkNav(getDocsFolder(ROOT_FRAMEWORK)),
    ),
    referenceRow(getFrontendReferenceHref(id)),
  ];
}

/** An off-site reference has no page here, so its row has no slug. */
function referenceRow(href: string): NavNode {
  return {
    type: "page",
    title: "Reference docs",
    slug: href.startsWith("/") ? href.slice(1) : "",
    href,
  };
}
