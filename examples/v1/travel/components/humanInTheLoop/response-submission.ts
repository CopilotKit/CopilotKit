export type PendingResponse = {
  current: boolean;
};

type SubmitResponseOptions = {
  pending: PendingResponse;
  respond: (result: unknown) => Promise<void>;
  result: unknown;
  onPendingChange: (pending: boolean) => void;
};

/**
 * Resolves a local human-in-the-loop response once per mounted control.
 *
 * If `respond` rejects, the answer never reached the agent, so the control is
 * released for another try and the rejection is passed on to the caller to
 * show. Keeping it pending would leave both buttons disabled for good.
 */
export async function submitResponse({
  pending,
  respond,
  result,
  onPendingChange,
}: SubmitResponseOptions): Promise<void> {
  if (pending.current) {
    return;
  }

  pending.current = true;
  onPendingChange(true);
  try {
    await respond(result);
  } catch (error) {
    pending.current = false;
    onPendingChange(false);
    throw error;
  }
}
