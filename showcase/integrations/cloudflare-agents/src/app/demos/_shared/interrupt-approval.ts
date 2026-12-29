// The answers the interrupt demos (`gen-ui-interrupt`, `interrupt-headless`)
// resume `schedule_meeting`'s approval with. The Cloudflare agent declares
// the picked slot as the value its approval carries
// (`src/agent/scheduling.ts`), so a pick approves the call with the slot, and
// Cancel denies it with a reason the model reads.

export interface PickedSlot {
  chosen_time: string;
  chosen_label: string;
}

/** Why a cancelled booking did not run; the cancel fixtures key on "cancelled". */
export const CANCELLED_REASON = "User cancelled. Meeting NOT scheduled.";

/** Approves the call with the picked slot. */
export function approveSlot(slot: PickedSlot) {
  return { approved: true, value: slot };
}

/** Denies the call: the user cancelled. */
export function cancelBooking() {
  return { approved: false, reason: CANCELLED_REASON };
}
