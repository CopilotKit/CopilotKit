import type { AppBridge } from "@modelcontextprotocol/ext-apps/app-bridge";
import type { CallToolResult } from "@modelcontextprotocol/client";

/** JSON key for dedup; falls back to empty string on a cyclic/unserializable value. */
export function keyOf(value: unknown): string {
  try {
    return JSON.stringify(value) || "";
  } catch {
    return "";
  }
}

/** One delivery path for store snapshots, adapter props and imperative sends. */
export function createToolDelivery(
  readyBridge: () => AppBridge | null,
  onPartial: () => void,
  stopWatching: () => void,
) {
  let partial: Record<string, unknown> | undefined;
  let input: Record<string, unknown> | undefined;
  let result: CallToolResult | undefined;
  let cancellation: { reason?: string } | undefined;
  let partialKey: string | undefined;
  let inputKey: string | undefined;
  let resultKey: string | undefined;
  let cancelled = false;

  function flush() {
    const bridge = readyBridge();
    if (!bridge) return;
    if (partial) void bridge.sendToolInputPartial({ arguments: partial });
    if (input) void bridge.sendToolInput({ arguments: input });
    if (result) void bridge.sendToolResult(result);
    if (cancellation) void bridge.sendToolCancelled(cancellation);
    partial = input = result = cancellation = undefined;
  }

  function sendInput(args: Record<string, unknown>) {
    const key = keyOf(args);
    if (cancelled || inputKey === key) return;
    inputKey = key;
    input = args;
    flush();
  }

  function cancel(reason?: string) {
    if (cancelled || resultKey !== undefined) return;
    stopWatching();
    cancelled = true;
    cancellation = { reason };
    flush();
  }

  return {
    flush,
    sendInput,
    cancel,
    get cancelled() {
      return cancelled;
    },
    resetSeed() {
      if (cancelled) return;
      partial = input = result = undefined;
      partialKey = inputKey = resultKey = undefined;
    },
    sendPartial(args: Record<string, unknown>) {
      if (cancelled || inputKey !== undefined) return;
      onPartial();
      const key = keyOf(args);
      if (key === partialKey) return;
      partialKey = key;
      partial = args;
      flush();
    },
    sendResult(value: CallToolResult, args?: Record<string, unknown>) {
      if (cancelled) return;
      stopWatching();
      if (args || inputKey === undefined) sendInput(args ?? {});
      const key = keyOf(value);
      if (key === resultKey) return;
      resultKey = key;
      result = value;
      flush();
    },
    finalize() {
      if (partialKey !== undefined) cancel();
    },
  };
}
