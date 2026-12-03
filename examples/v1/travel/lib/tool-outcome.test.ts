import { expect, test, vi } from "vitest";

// Only the pure helpers are tested here; this keeps the React bindings the
// module also exports from loading.
vi.mock("@copilotkit/react-core/v2", () => ({}));

import { toolFailureReason, toolOutcome } from "@/components/tool-outcome";

test("a call with no result is pending", () => {
  expect(toolOutcome(undefined)).toBe("pending");
  expect(toolOutcome(null)).toBe("pending");
  expect(toolFailureReason(undefined)).toBeUndefined();
});

test("a tool that threw has failed, with its message as the reason", () => {
  expect(toolOutcome("Error: x")).toBe("failed");
  expect(toolFailureReason("Error: x")).toBe("x");
});

test("an aborted review card has failed", () => {
  const aborted = "Error: Human-in-the-loop interaction aborted";
  expect(toolOutcome(aborted)).toBe("failed");
  expect(toolFailureReason(aborted)).toBe(
    "Human-in-the-loop interaction aborted",
  );
});

test("a call the runtime closed after Stop is stopped", () => {
  expect(toolOutcome('{"status":"stopped"}')).toBe("stopped");
  expect(toolFailureReason('{"status":"stopped"}')).toBeUndefined();
});

test("a call the runtime closed after the run died has failed", () => {
  const closed = JSON.stringify({ status: "error", message: "m" });
  expect(toolOutcome(closed)).toBe("failed");
  expect(toolFailureReason(closed)).toBe("m");
});

test("a plain success string is done", () => {
  expect(toolOutcome("Trip selected.")).toBe("done");
  expect(toolOutcome("SEND")).toBe("done");
  expect(toolFailureReason("Trip selected.")).toBeUndefined();
});

test("a JSON array result is done", () => {
  expect(toolOutcome('[{"id":"a"},{"id":"b"}]')).toBe("done");
  expect(toolOutcome("[]")).toBe("done");
});
