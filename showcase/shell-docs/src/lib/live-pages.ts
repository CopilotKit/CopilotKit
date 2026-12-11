import { landingPage, surfaceOf } from "@/lib/frontends";
import type { FrontendId, Surface } from "@/lib/frontends";
import {
  FRONTEND_FOLDERS,
  LIVE_FRAMEWORKS,
  ROOT_FRAMEWORK,
} from "./live-scope";

/**
 * Which page a URL opens, decided the same way on the server (the page route,
 * sitemap, search) and in the browser (the sidebar, the stack picker). Pure
 * data, so the layout can ship it to the client.
 *
 * A reader's page is looked up, in order, in:
 *
 *   1. their frontend's own folders (`frontends/vue`; Slack's
 *      `frontends/slack`, then the `channels` guide it shares with Teams);
 *   2. their framework's own pages (`integrations/mastra`);
 *   3. on React, the pages at the content root;
 *   4. the shared pages every frontend has (`docs/(shared)`).
 *
 * A page that documents a showcase feature (`snippet_cell` frontmatter)
 * doesn't exist for a framework whose showcase manifest lists that feature
 * in `not_supported_features`.
 */
export interface PageIndex {
  /** Slugs (`""` is a folder's index) per folder: frontend folders and `integrations/<folder>`. */
  folders: Record<string, string[]>;
  /** Pages at the content root, React's. */
  react: string[];
  /** Pages in `docs/(shared)`, by slug (the route group isn't in URLs). */
  shared: string[];
  /** Per framework slug, the root and shared slugs it has no page for. */
  unsupported: Record<string, string[]>;
  surfaces: Record<string, Surface[]>;
}

export type PageLocation =
  | { kind: "frontend"; folder: string; slug: string }
  | { kind: "framework"; folder: string; slug: string }
  | { kind: "react"; slug: string }
  | { kind: "shared"; slug: string };

/**
 * Marks a sidebar row that came from a meta.json link
 * (`[Overview](/channels)`): the row keeps the title the link gives it.
 */
export const LINK_ROW = "link";

/** First segments that are folders, never pages, in any scope. */
const RESERVED = new Set(["frontends", "channels", "integrations"]);

/**
 * Where `slug` lives for a reader on `frontend` and `framework` (the URL's,
 * else the built-in agent), or null when it doesn't exist for them. On a
 * frontend other than React, `quickstart` is the frontend's own root page.
 */
export function whereIs(
  index: PageIndex,
  frontend: FrontendId,
  framework: string | null,
  slug: string,
): PageLocation | null {
  if (RESERVED.has(slug.split("/")[0])) return null;
  // A frontend in early access has no docs pages: its only page is its
  // landing page (`/whatsapp`), which isn't one of these.
  if (landingPage(frontend)) return null;
  const has = (folder: string, s: string) =>
    index.folders[folder]?.includes(s) ?? false;
  const fw = framework ?? ROOT_FRAMEWORK;
  // A frontend's own version of a feature page (`/vue/shared-state/streaming`)
  // documents the same showcase feature, so the framework decides it too.
  const unsupported = index.unsupported[fw]?.includes(slug) ?? false;
  for (const folder of FRONTEND_FOLDERS[frontend] ?? []) {
    const own = slug === "quickstart" && !has(folder, slug) ? "" : slug;
    if (!unsupported && has(folder, own)) {
      return { kind: "frontend", folder, slug: own };
    }
  }
  const fwFolder = LIVE_FRAMEWORKS[fw]?.folder;
  // A framework has no index page: `/mastra` redirects to its quickstart
  // (`goneRedirect`).
  if (slug && fwFolder && has(`integrations/${fwFolder}`, slug)) {
    return { kind: "framework", folder: `integrations/${fwFolder}`, slug };
  }
  if (!slug || unsupported) return null;
  if (index.surfaces[slug]?.includes(surfaceOf(frontend)) === false) {
    return null;
  }
  if (frontend === "react" && index.react.includes(slug)) {
    return { kind: "react", slug };
  }
  if (index.shared.includes(slug)) return { kind: "shared", slug };
  return null;
}
