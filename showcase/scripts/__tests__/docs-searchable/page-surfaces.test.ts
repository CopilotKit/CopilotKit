import { expect, test } from "vitest";

import "./shell-docs-cwd";

import { loadDoc } from "../../lib/docs-searchable/docs-render";
import type { NavNode } from "../../lib/docs-searchable/docs-render";
import {
  frontendHasPage,
  getFrontendQuickstartNavTree,
} from "../../lib/docs-searchable/frontend-page-content";
import type { FrontendPageId } from "../../lib/docs-searchable/frontend-page-content";

const WEB_ONLY = ["webmcp", "inspector"];

function sidebarSlugs(nodes: NavNode[]): string[] {
  return nodes.flatMap((node) => {
    if (node.type === "page") return [node.slug];
    if (node.type === "group") return sidebarSlugs(node.children);
    return [];
  });
}

const sidebar = (id: FrontendPageId) =>
  sidebarSlugs(getFrontendQuickstartNavTree(id));

test("marks WebMCP and Inspector as web-only", () => {
  for (const slug of WEB_ONLY) {
    expect(loadDoc(`(shared)/${slug}`)?.fm.surfaces, slug).toEqual(["web"]);
  }
});

test("gives web frontends the web-only pages", () => {
  for (const id of ["react", "react-spa", "vue", "angular"] as const) {
    for (const slug of WEB_ONLY) {
      expect(frontendHasPage(id, slug), `${id} ${slug}`).toBe(true);
    }
  }
  for (const slug of WEB_ONLY) expect(sidebar("vue")).toContain(slug);
});

test("keeps web-only pages off mobile and channel frontends", () => {
  for (const id of ["react-native", "flutter", "slack", "teams"] as const) {
    for (const slug of WEB_ONLY) {
      expect(frontendHasPage(id, slug), `${id} ${slug}`).toBe(false);
    }
  }
  for (const id of ["react-native", "flutter"] as const) {
    for (const slug of WEB_ONLY) expect(sidebar(id), id).not.toContain(slug);
  }
});

test("leaves shared pages without surfaces on every frontend", () => {
  for (const id of ["react", "vue", "react-native", "slack"] as const) {
    expect(frontendHasPage(id, "vs-code-extension"), id).toBe(true);
  }
});
