/** @vitest-environment jsdom */

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const agent = { isRunning: true };

vi.mock("@copilotkit/react-core/v2", () => ({
  UseAgentUpdate: { OnRunStatusChanged: "OnRunStatusChanged" },
  useAgent: () => ({ agent }),
}));

import { useAgentIsRunning } from "@/components/tool-outcome";

function Probe() {
  return <span>{useAgentIsRunning("travel") ? "running" : "idle"}</span>;
}

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

afterEach(() => {
  vi.useRealTimers();
});

test("notices a run that ends without telling a row that mounted during it", () => {
  // A tool row mounts during the run, so the run never calls its subscriber;
  // after a Stop no message changes either. Here nothing re-renders the row.
  const container = document.createElement("div");
  const root = createRoot(container);
  agent.isRunning = true;
  act(() => root.render(<Probe />));
  expect(container.textContent).toBe("running");

  agent.isRunning = false;
  act(() => {
    vi.advanceTimersByTime(600);
  });
  expect(container.textContent).toBe("idle");

  act(() => root.unmount());
});

test("does not keep checking once the run is over", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  agent.isRunning = false;
  act(() => root.render(<Probe />));
  expect(container.textContent).toBe("idle");
  expect(vi.getTimerCount()).toBe(0);

  act(() => root.unmount());
});
