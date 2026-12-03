/** @vitest-environment jsdom */

import { ToolCallStatus } from "@copilotkit/react-core/v2";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";

const agent = { running: true };

vi.mock("@copilotkit/react-core/v2", () => ({
  ToolCallStatus: {
    InProgress: "inProgress",
    Executing: "executing",
    Complete: "complete",
  },
}));

vi.mock("@/components/tool-outcome", () => ({
  useAgentIsRunning: () => agent.running,
}));

import { useReviewStatus } from "./review-status";

function shownStatus(status: ToolCallStatus, running: boolean) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  agent.running = running;
  function Probe() {
    return <>{useReviewStatus(status)}</>;
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  act(() => root.render(<Probe />));
  const shown = container.textContent;
  act(() => root.unmount());
  return shown;
}

test("a card whose call is still streaming stays open while the agent runs", () => {
  expect(shownStatus(ToolCallStatus.InProgress, true)).toBe("inProgress");
});

test("a card whose run ended mid-call is over, not waiting", () => {
  // The person pressed Stop while the agent was still writing the card.
  expect(shownStatus(ToolCallStatus.InProgress, false)).toBe("complete");
});

test("a card waiting for an answer stays open after the run ends", () => {
  // The run ends on the review call by design; the card waits for the person.
  expect(shownStatus(ToolCallStatus.Executing, false)).toBe("executing");
});

test("an answered card stays answered", () => {
  expect(shownStatus(ToolCallStatus.Complete, false)).toBe("complete");
});
