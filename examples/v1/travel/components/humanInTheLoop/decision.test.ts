import { ToolCallStatus } from "@copilotkit/react-core/v2";
import { expect, test, vi } from "vitest";

vi.mock("@copilotkit/react-core/v2", () => ({
  ToolCallStatus: {
    InProgress: "inProgress",
    Executing: "executing",
    Complete: "complete",
  },
}));

import { decisionTitle, readDecision } from "./decision";

const titles = {
  pending: "Delete this trip?",
  approved: "Deleted",
  cancelled: "Kept",
};

const selection = (operation: string) =>
  JSON.stringify({ operation, selections: [{ tripId: "trip-1" }] });

test("asks the question until the call has its result", () => {
  expect(decisionTitle(ToolCallStatus.InProgress, undefined, titles)).toBe(
    "Delete this trip?",
  );
  expect(decisionTitle(ToolCallStatus.Executing, undefined, titles)).toBe(
    "Delete this trip?",
  );
});

test("reads approval from SEND and from a place selection", () => {
  expect(decisionTitle(ToolCallStatus.Complete, "SEND", titles)).toBe(
    "Deleted",
  );
  expect(
    decisionTitle(ToolCallStatus.Complete, selection("select"), titles),
  ).toBe("Deleted");
  expect(
    decisionTitle(ToolCallStatus.Complete, selection("replace"), titles),
  ).toBe("Deleted");
});

test("reads a cancel", () => {
  expect(decisionTitle(ToolCallStatus.Complete, "CANCEL", titles)).toBe("Kept");
});

test.each([
  ["a stopped run", JSON.stringify({ status: "stopped", message: "Stopped" })],
  [
    "a run that died",
    JSON.stringify({
      status: "error",
      reason: "missing_terminal_event",
      message: "terminated",
    }),
  ],
  ["an aborted wait", "Error: Human-in-the-loop interaction aborted"],
  ["a thrown handler", "Error: CANCEL failed"],
  ["an unknown selection operation", selection("merge")],
  ["no result at all", undefined],
])("does not claim a decision after %s", (_case, result) => {
  expect(decisionTitle(ToolCallStatus.Complete, result, titles)).toBe(
    "Not completed",
  );
  expect(readDecision(result)).toBe("unfinished");
});
