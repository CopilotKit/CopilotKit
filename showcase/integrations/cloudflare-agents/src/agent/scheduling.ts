/**
 * The interrupt demos' scheduling tool.
 *
 * gen-ui-interrupt and interrupt-headless pause `schedule_meeting` until the
 * user picks a time. `@ag-ui/cloudflare-agents` pauses a tool through the AI
 * SDK's tool approval (`toolApproval`, set by the `Interrupt` agent): the run
 * ends with an AG-UI interrupt, and the next run's resume answers it. The
 * `Interrupt` agent declares the picked slot as the value the approval
 * carries, so the two pages approve with it,
 * `{ approved: true, value: { chosen_time, chosen_label } }`, or deny the call
 * from the Cancel button. The adapter checks the slot against `meetingChoice`
 * before the tool runs, and the tool reads it with `run.approvalValue()`.
 */
import { tool } from "ai";
import type { AGUIRun } from "@ag-ui/cloudflare-agents";
import { z } from "zod";

// @region[interrupt-resume-payload]
/** The slot the time picker approves `schedule_meeting` with. */
export const meetingChoice = z.object({
  chosen_time: z.iso
    .datetime({ offset: true })
    .describe("The picked slot, as an ISO date-time."),
  chosen_label: z
    .string()
    .optional()
    .describe("The slot as the picker showed it."),
});
export type MeetingChoice = z.infer<typeof meetingChoice>;

/**
 * `schedule_meeting`, paused for the user's pick (the `Interrupt` agent
 * requires approval for it, with a `meetingChoice` value). It runs once the
 * picker approved it, and reports the slot the approval carried.
 */
export function scheduleMeetingTool(run: Pick<AGUIRun, "approvalValue">) {
  return tool({
    description:
      "Ask the user to pick a meeting time, then confirm what was scheduled.",
    inputSchema: z.object({
      topic: z.string().describe("Short description of the meeting purpose."),
      attendee: z.string().optional().describe("Who the meeting is with."),
    }),
    execute: async ({ topic }, { toolCallId }) => {
      const choice = run.approvalValue<MeetingChoice>(toolCallId);
      return `Meeting scheduled for ${choice?.chosen_label || choice?.chosen_time}: ${topic}`;
    },
  });
}
// @endregion[interrupt-resume-payload]
