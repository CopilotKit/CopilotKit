import { describe, expect, test, vi } from "vitest";

vi.mock("@/data/docs-modes.json", () => ({ default: {} }));
vi.mock(
  "@/lib/frontends",
  () => import("../../../shell-docs/src/lib/frontends"),
);

import { surfaceOf } from "../../../shell-docs/src/lib/frontends";
import { whereIs } from "../../../shell-docs/src/lib/live-pages";
import type { PageIndex } from "../../../shell-docs/src/lib/live-pages";

const INDEX: PageIndex = {
  folders: { "frontends/react-native": [""] },
  react: ["browser-only", "quickstart"],
  shared: ["webmcp", "inspector", "generative-ui", "app-only"],
  unsupported: {},
  surfaces: {
    webmcp: ["web"],
    inspector: ["web"],
    "browser-only": ["web"],
    "app-only": ["web", "mobile"],
  },
};

const at = (frontend: Parameters<typeof whereIs>[1], slug: string) =>
  whereIs(INDEX, frontend, null, slug);

describe("a page limited to some surfaces", () => {
  test("exists on every web frontend", () => {
    for (const frontend of ["react", "vue", "angular"] as const) {
      expect(at(frontend, "webmcp"), frontend).toEqual({
        kind: "shared",
        slug: "webmcp",
      });
      expect(at(frontend, "inspector"), frontend).not.toBeNull();
    }
    expect(at("react", "browser-only")).toEqual({
      kind: "react",
      slug: "browser-only",
    });
  });

  test("is gone on a frontend whose surface it leaves out", () => {
    for (const frontend of ["react-native", "slack", "teams"] as const) {
      expect(at(frontend, "webmcp"), frontend).toBeNull();
      expect(at(frontend, "inspector"), frontend).toBeNull();
    }
  });

  test("stays on each surface it names", () => {
    expect(at("react-native", "app-only")).not.toBeNull();
    expect(at("vue", "app-only")).not.toBeNull();
    expect(at("slack", "app-only")).toBeNull();
  });

  test("leaves pages that name no surface on every frontend", () => {
    for (const frontend of ["react", "vue", "react-native", "slack"] as const) {
      expect(at(frontend, "generative-ui"), frontend).not.toBeNull();
    }
  });
});

test("gives each frontend the surface its quickstart group names", () => {
  expect(surfaceOf("react")).toBe("web");
  expect(surfaceOf("angular")).toBe("web");
  expect(surfaceOf("react-native")).toBe("mobile");
  expect(surfaceOf("flutter")).toBe("mobile");
  expect(surfaceOf("slack")).toBe("channel");
  expect(surfaceOf("whatsapp")).toBe("channel");
});
