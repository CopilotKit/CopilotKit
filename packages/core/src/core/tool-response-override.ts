/**
 * Per-call override of a tool's `followUp` behavior, carried inside a tool
 * handler's return value.
 *
 * The override is wrapped in an object keyed by a symbol, so a handler that
 * returns a normal value (string, object, array, primitive) is untouched, and
 * the override never mutates the shared tool registration (`tool.followUp`).
 * Concurrent tool calls to the same tool therefore stay independent.
 */
export const TOOL_RESPONSE_OVERRIDE_SYMBOL = Symbol.for(
  "copilotkit.toolResponseOverride",
);

/**
 * Follow-up override for a single tool response.
 * - `false`: skip the follow-up agent run for this response.
 * - `true` or `"generate"`: run a follow-up agent for this response.
 * - Any other string: add that text as a user message, then run a follow-up.
 */
export type ToolResponseFollowUp = boolean | string;

interface ToolResponseOverrideEnvelope {
  [TOOL_RESPONSE_OVERRIDE_SYMBOL]: true;
  result: unknown;
  followUp: ToolResponseFollowUp;
}

/**
 * Wrap a tool result with a per-call follow-up override.
 * Use the result returned by this from a tool handler.
 */
export function createToolResponseWithFollowUp(
  result: unknown,
  followUp: ToolResponseFollowUp,
): ToolResponseOverrideEnvelope {
  return {
    [TOOL_RESPONSE_OVERRIDE_SYMBOL]: true,
    result,
    followUp,
  };
}

function isToolResponseOverride(
  value: unknown,
): value is ToolResponseOverrideEnvelope {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<symbol, unknown>)[TOOL_RESPONSE_OVERRIDE_SYMBOL] === true
  );
}

/**
 * Split a handler return value into the plain result and its optional
 * follow-up override. Values that were not wrapped with
 * `createToolResponseWithFollowUp` pass through unchanged, with `followUp`
 * left `undefined`.
 */
export function unwrapToolResponse(value: unknown): {
  result: unknown;
  followUp?: ToolResponseFollowUp;
} {
  if (isToolResponseOverride(value)) {
    return { result: value.result, followUp: value.followUp };
  }
  return { result: value };
}
