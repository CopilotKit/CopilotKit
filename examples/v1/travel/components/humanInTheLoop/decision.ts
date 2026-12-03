import { ToolCallStatus } from "@copilotkit/react-core/v2";

/** What the person sent back from a review card, read from the call's result. */
export type Decision = "approved" | "cancelled" | "unfinished";

/**
 * Reads the answer ActionButtons sent: "CANCEL" to cancel, and "SEND" or a
 * place selection ({"operation": "select" | "replace", "selections": [...]})
 * to approve.
 *
 * Anything else means the person never answered: the run was stopped or died
 * while the card waited ({"status": "stopped" | "error", ...}), or the wait
 * was aborted ("Error: Human-in-the-loop interaction aborted"). Nothing was
 * added, changed or deleted then, so the card must not say it was.
 */
export function readDecision(result: string | undefined): Decision {
  if (result === "CANCEL") return "cancelled";
  if (result === "SEND" || isPlaceSelection(result)) return "approved";
  return "unfinished";
}

function isPlaceSelection(result: string | undefined): boolean {
  if (!result?.trimStart().startsWith("{")) return false;
  try {
    const parsed: unknown = JSON.parse(result);
    if (parsed === null || typeof parsed !== "object") return false;
    const { operation, selections } = parsed as {
      operation?: unknown;
      selections?: unknown;
    };
    return (
      (operation === "select" || operation === "replace") &&
      Array.isArray(selections)
    );
  } catch {
    return false;
  }
}

/** The title once a call ends without an answer from the person. */
export const UNFINISHED_TITLE = "Not completed";

/**
 * Picks the card title for a review step: the question while it waits, then
 * what the person decided once the tool call has its result.
 */
export function decisionTitle(
  status: ToolCallStatus,
  result: string | undefined,
  titles: { pending: string; approved: string; cancelled: string },
): string {
  if (status !== ToolCallStatus.Complete) return titles.pending;
  const decision = readDecision(result);
  return decision === "unfinished" ? UNFINISHED_TITLE : titles[decision];
}
