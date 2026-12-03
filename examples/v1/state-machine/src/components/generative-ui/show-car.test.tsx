/** @vitest-environment jsdom */

import { act } from "react";
import type { ImgHTMLAttributes, ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("@copilotkit/react-core/v2", () => ({
  ToolCallStatus: {
    Complete: "complete",
    Executing: "executing",
    InProgress: "inProgress",
  },
}));
vi.mock("@/components/animated-card", () => ({
  AnimatedCard: ({ children }: { children: ReactNode }) => (
    <section>{children}</section>
  ),
}));
vi.mock("next/image", () => ({
  default: ({ src, alt }: ImgHTMLAttributes<HTMLImageElement>) => (
    // A plain image: Next's optimiser doesn't run under Vitest.
    // eslint-disable-next-line @next/next/no-img-element
    <img src={String(src)} alt={alt} />
  ),
}));

import { ToolCallStatus } from "@copilotkit/react-core/v2";
import { cars } from "@/lib/types/cars";
import { ShowCar, ShowCars, edgeFadeMask, scrollEdges } from "./show-car";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("ShowCar", () => {
  test("waits for complete arguments before requesting the photo", () => {
    // Mid-stream, the path may be cut short.
    const partial = {
      ...cars[0],
      image: { src: "/images/hy", alt: "", author: "" },
    };
    act(() =>
      root.render(
        <ShowCar
          car={partial}
          status={ToolCallStatus.InProgress}
          onSelect={() => {}}
        />,
      ),
    );
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector(".animate-pulse")).not.toBeNull();

    act(() =>
      root.render(
        <ShowCar
          car={cars[0]}
          status={ToolCallStatus.Executing}
          onSelect={() => {}}
        />,
      ),
    );
    expect(container.querySelector("img")?.getAttribute("src")).toBe(
      "/images/hyundai-kona.webp",
    );
    expect(container.querySelector(".animate-pulse")).toBeNull();
  });
});

describe("ShowCars", () => {
  function renderList() {
    act(() =>
      root.render(
        <ShowCars
          cars={cars.slice(0, 3)}
          status={ToolCallStatus.Executing}
          onSelect={() => {}}
        />,
      ),
    );
    return container.firstElementChild as HTMLDivElement;
  }

  test("cards fit a narrow list, with room for the next one to peek in", () => {
    const scroller = renderList();
    for (const card of Array.from(scroller.children)) {
      expect(card.className).toContain("w-[min(272px,85%)]");
      expect(card.className).not.toContain("w-[272px]");
    }
  });
});

// jsdom has no layout and drops gradients with calc(), so the scroll
// measurements and the mask are checked as the pure functions the list uses.
describe("the list's edge fade", () => {
  const width = 262;
  const content = 700;

  test("marks the edges with more cars past them", () => {
    expect(
      scrollEdges({ scrollLeft: 0, clientWidth: width, scrollWidth: content }),
    ).toEqual({
      start: false,
      end: true,
    });
    expect(
      scrollEdges({
        scrollLeft: 200,
        clientWidth: width,
        scrollWidth: content,
      }),
    ).toEqual({
      start: true,
      end: true,
    });
    expect(
      scrollEdges({
        scrollLeft: 438,
        clientWidth: width,
        scrollWidth: content,
      }),
    ).toEqual({
      start: true,
      end: false,
    });
    expect(
      scrollEdges({ scrollLeft: 0, clientWidth: 900, scrollWidth: 900 }),
    ).toEqual({
      start: false,
      end: false,
    });
  });

  test("fades only those edges", () => {
    expect(edgeFadeMask({ start: false, end: false })).toBeUndefined();
    expect(edgeFadeMask({ start: false, end: true })).toBe(
      "linear-gradient(to right, black, black calc(100% - 32px), transparent)",
    );
    expect(edgeFadeMask({ start: true, end: true })).toBe(
      "linear-gradient(to right, transparent, black 32px, black calc(100% - 32px), transparent)",
    );
    expect(edgeFadeMask({ start: true, end: false })).toBe(
      "linear-gradient(to right, transparent, black 32px, black)",
    );
  });
});
