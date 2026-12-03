/** @vitest-environment jsdom */

import type { ImgHTMLAttributes } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";

vi.mock("next/image", () => ({
  default: ({ src, alt }: ImgHTMLAttributes<HTMLImageElement>) => (
    // A plain image: Next's optimiser doesn't run under Vitest.
    // eslint-disable-next-line @next/next/no-img-element
    <img src={String(src)} alt={alt} />
  ),
}));

import { defaultOrders } from "@/lib/types/orders";
import { OrderCard } from "./order-cards";

test("an order card lays out by its own width, stacking the photo when narrow", () => {
  const card = new DOMParser().parseFromString(
    renderToStaticMarkup(<OrderCard order={defaultOrders[0]} index={0} />),
    "text/html",
  ).body.firstElementChild!;
  const layout = card.firstElementChild!;
  const photo = layout.firstElementChild!;

  expect(card.className).toContain("@container");
  // Photo on top by default; beside the details once the card has room.
  expect(layout.className).toContain("flex-col");
  expect(layout.className).toContain("@min-[18rem]:flex-row");
  expect(photo.className).toContain("@min-[18rem]:w-28");
  expect(photo.className).not.toMatch(/(^| )sm:/);
});
