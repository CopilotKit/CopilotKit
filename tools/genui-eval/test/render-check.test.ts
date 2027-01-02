import { afterAll, describe, expect, it } from "vitest";
import type {
  A2UIComponentNode,
  GenerativeUISurfaceContent,
} from "@copilotkit/shared";
import { RenderChecker } from "../src/render-check";

const checker = new RenderChecker();
afterAll(() => checker.close());

/** A ready surface of the standard catalog made of `components`. */
function surfaceOf(
  surfaceId: string,
  components: A2UIComponentNode[],
): GenerativeUISurfaceContent {
  return {
    surfaceId,
    target: "chat",
    catalogId: "copilotkit://standard",
    status: "ready",
    rejected: [],
    operations: [
      { version: "1.0", createSurface: { surfaceId } },
      { version: "1.0", updateComponents: { surfaceId, components } },
    ],
  };
}

async function checkOne(surface: GenerativeUISurfaceContent) {
  const [check] = await checker.check([surface]);
  return check;
}

describe("the rendered HTML of a surface", () => {
  it("holds the markup of a surface that rendered", async () => {
    const check = await checkOne(
      surfaceOf("greeting", [
        { id: "root", component: "Column", children: ["t"] },
        { id: "t", component: "Text", text: "Hello from the surface" },
      ]),
    );
    expect(check.rendered).toBe(true);
    expect(check.html).toContain("Hello from the surface");
  });

  it("is absent when the surface has no root", async () => {
    const check = await checkOne(
      surfaceOf("rootless", [
        { id: "t", component: "Text", text: "Nobody reaches me" },
      ]),
    );
    expect(check.rendered).toBe(false);
    expect(check.html).toBeUndefined();
  });

  it("is cut at 200000 characters with a marker", async () => {
    const check = await checkOne(
      surfaceOf("long", [
        { id: "root", component: "Text", text: "a".repeat(250_000) },
      ]),
    );
    const marker = "<!-- truncated -->";
    expect(check.html).toHaveLength(200_000 + marker.length);
    expect(check.html?.endsWith(marker)).toBe(true);
  });
});
