export type PendingSubmission = {
  current: boolean;
};

type SubmitOnceOptions = {
  pending: PendingSubmission;
  action: () => Promise<void> | void;
  onPendingChange: (pending: boolean) => void;
  /** Called when the action fails, after the controls are enabled again. */
  onError: (error: unknown) => void;
};

/**
 * Resolves a local human-in-the-loop response once per mounted control.
 *
 * A response that succeeds stays latched: the call is answered, and a second
 * click must not answer it again. One that fails never reached the agent, so
 * the call is still waiting; the latch opens so the person can try again, and
 * the error goes to `onError` instead of escaping a click handler unhandled.
 */
export async function submitOnce({
  pending,
  action,
  onPendingChange,
  onError,
}: SubmitOnceOptions): Promise<void> {
  if (pending.current) {
    return;
  }

  pending.current = true;
  onPendingChange(true);
  try {
    await action();
  } catch (error) {
    pending.current = false;
    onPendingChange(false);
    onError(error);
  }
}
