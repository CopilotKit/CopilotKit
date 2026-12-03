/** @vitest-environment jsdom */

import { ToolCallStatus } from "@copilotkit/react-core/v2";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";

import type { Trip } from "../../lib/types";

vi.mock("./review-status", () => ({
  useReviewStatus: (status: unknown) => status,
}));

vi.mock("@copilotkit/react-core/v2", () => ({
  ToolCallStatus: { Executing: "executing", Complete: "complete" },
}));

import { AddTrips } from "./AddTrips";

const trip: Trip = {
  id: "trip-1",
  name: "Weekend in Lisbon",
  center_latitude: 38.72,
  center_longitude: -9.14,
  zoom: 13,
  places: ["castle", "tram"].map((id) => ({
    id,
    name: id,
    address: "",
    latitude: 0,
    longitude: 0,
    rating: 0,
    description: null,
  })),
};

test("keeps each place checkbox controlled from the first render", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  // Radix reports a checkbox switching between modes with console.warn.
  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <AddTrips
          args={{ trips: [trip] }}
          status={ToolCallStatus.Executing}
          respond={async () => {}}
        />,
      );
    });
    const checkboxes =
      container.querySelectorAll<HTMLButtonElement>('[role="checkbox"]');
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0].getAttribute("aria-checked")).toBe("false");

    await act(async () => checkboxes[0].click());

    expect(checkboxes[0].getAttribute("aria-checked")).toBe("true");
    expect(warnings.mock.calls.flat().join(" ")).not.toMatch(
      /changing from (un)?controlled/,
    );
  } finally {
    act(() => root.unmount());
    container.remove();
    warnings.mockRestore();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
  }
});

test("a finished card lists its places with nothing left to tick", async () => {
  // Approved, cancelled, or cut off by Stop: either way the choice is over.
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <AddTrips args={{ trips: [trip] }} status={ToolCallStatus.Complete} />,
      );
    });
    expect(container.querySelectorAll('[role="checkbox"]')).toHaveLength(0);
    expect(container.textContent).toContain("castle");
  } finally {
    act(() => root.unmount());
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
  }
});
