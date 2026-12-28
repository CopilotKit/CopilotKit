import { describe, expect, it } from "vitest";
import { meetingChoice, scheduleMeetingTool } from "./scheduling";
import type { MeetingChoice } from "./scheduling";
import { toolOptions } from "./test-support/mock-model";

const SLOT = {
  chosen_time: "2026-11-12T10:00:00Z",
  chosen_label: "Thu 10:00 AM",
};

/** The tool's `execute`, on a run that approved `call-1` with `value`. */
function executeApproved(value: MeetingChoice) {
  const run = {
    approvalValue: <T>(toolCallId: string) =>
      (toolCallId === "call-1" ? value : undefined) as T | undefined,
  };
  const execute = scheduleMeetingTool(run).execute!;
  return (topic: string) => execute({ topic }, toolOptions("call-1"));
}

describe("scheduleMeetingTool", () => {
  it("reports the slot the picker approved", async () => {
    await expect(executeApproved(SLOT)("Sales intro")).resolves.toBe(
      "Meeting scheduled for Thu 10:00 AM: Sales intro",
    );
  });

  it("names the slot by its time when it has no label", async () => {
    await expect(
      executeApproved({ chosen_time: SLOT.chosen_time })("Sales intro"),
    ).resolves.toBe(`Meeting scheduled for ${SLOT.chosen_time}: Sales intro`);
  });
});

describe("meetingChoice", () => {
  it("accepts the picker's slot", () => {
    expect(meetingChoice.safeParse(SLOT).success).toBe(true);
  });

  it("refuses an answer without a picked time", () => {
    for (const answer of [{}, { cancelled: true }, { chosen_label: "Thu" }]) {
      expect(meetingChoice.safeParse(answer).success).toBe(false);
    }
  });

  it("accepts an ISO date-time from toISOString or with an offset", () => {
    for (const chosen_time of [
      new Date("2026-11-12T10:00:00Z").toISOString(),
      "2026-11-12T10:00:00+01:00",
    ]) {
      expect(meetingChoice.safeParse({ chosen_time }).success).toBe(true);
    }
  });

  it("refuses a picked time that is not an ISO date-time", () => {
    for (const chosen_time of ["", "tomorrow", "10:00", "2026-11-12"]) {
      expect(meetingChoice.safeParse({ chosen_time }).success).toBe(false);
    }
  });
});
