import { expect, test, vi } from "vitest";
import { submitOnce } from "./single-submit";

test("runs only one submission while a response is pending", async () => {
  let resolveAction: (() => void) | undefined;
  const response = new Promise<void>((resolve) => {
    resolveAction = resolve;
  });
  const action = vi.fn(() => response);
  const pending = { current: false };

  const firstSubmission = submitOnce({
    pending,
    action,
    onPendingChange: vi.fn(),
    onError: vi.fn(),
  });
  const secondSubmission = submitOnce({
    pending,
    action,
    onPendingChange: vi.fn(),
    onError: vi.fn(),
  });
  await Promise.resolve();

  expect(action).toHaveBeenCalledTimes(1);

  resolveAction?.();
  await Promise.all([firstSubmission, secondSubmission]);
});

test("keeps a successful submission latched until the controls unmount", async () => {
  const action = vi.fn().mockResolvedValue(undefined);
  const onPendingChange = vi.fn();
  const onError = vi.fn();
  const pending = { current: false };

  await submitOnce({
    pending,
    action,
    onPendingChange,
    onError,
  });
  await submitOnce({
    pending,
    action,
    onPendingChange,
    onError,
  });

  expect(action).toHaveBeenCalledTimes(1);
  expect(pending.current).toBe(true);
  expect(onPendingChange).toHaveBeenCalledOnce();
  expect(onPendingChange).toHaveBeenCalledWith(true);
  expect(onError).not.toHaveBeenCalled();
});

test("a failed response re-enables the controls and reports the error", async () => {
  const failure = new Error("respond failed");
  const action = vi
    .fn()
    .mockRejectedValueOnce(failure)
    .mockResolvedValueOnce(undefined);
  const onPendingChange = vi.fn();
  const onError = vi.fn();
  const pending = { current: false };

  // Resolves rather than rejecting, so a click handler never leaks the error.
  await expect(
    submitOnce({ pending, action, onPendingChange, onError }),
  ).resolves.toBeUndefined();

  expect(pending.current).toBe(false);
  expect(onPendingChange.mock.calls).toEqual([[true], [false]]);
  expect(onError).toHaveBeenCalledExactlyOnceWith(failure);

  // The call is still waiting for an answer, so a retry goes through.
  await submitOnce({ pending, action, onPendingChange, onError });

  expect(action).toHaveBeenCalledTimes(2);
  expect(pending.current).toBe(true);
});

test("an action that throws synchronously is handled the same way", async () => {
  const failure = new Error("no responder");
  const onError = vi.fn();
  const pending = { current: false };

  await submitOnce({
    pending,
    action: () => {
      throw failure;
    },
    onPendingChange: vi.fn(),
    onError,
  });

  expect(pending.current).toBe(false);
  expect(onError).toHaveBeenCalledExactlyOnceWith(failure);
});
