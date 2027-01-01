import { createContext } from "react";
import type { Interrupt } from "@ag-ui/client";
import type { InterruptEvent } from "../types/interrupt";
import type { A2UIUserAction } from "./A2UIMessageRenderer";

/** Activity type of an A2UI surface, whichever path delivers its operations. */
export const A2UI_SURFACE_ACTIVITY_TYPE = "a2ui-surface";

/** One interrupt that asks for its answer through an A2UI card. */
export type A2UIInterruptSurface = {
  /** Id to resume. Undefined for a legacy `on_interrupt` event, which has none. */
  interruptId: string | undefined;
  /** `a2ui-surface` activity content, the same shape a tool result produces. */
  content: { a2ui_operations: unknown[] };
  /** JSON Schema of the answer, when the interrupt declares one. */
  responseSchema?: Interrupt["responseSchema"];
};

/**
 * Sends an A2UI user action somewhere other than a new agent run.
 *
 * Provided around cards that belong to a paused interrupt, so that the action
 * answers the interrupt. `null` everywhere else.
 */
export const A2UIActionResumeContext = createContext<
  ((action: A2UIUserAction | undefined) => Promise<void>) | null
>(null);

/** Narrow a protocol value to a plain object, parsing JSON strings. */
function toRecord(value: unknown): Record<string, unknown> | null {
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

/** Read a non-empty `a2ui_operations` list from the first payload that has one. */
function findOperations(candidates: unknown[]): unknown[] | null {
  for (const candidate of candidates) {
    const operations = toRecord(candidate)?.a2ui_operations;
    if (Array.isArray(operations) && operations.length > 0) return operations;
  }
  return null;
}

/**
 * Collect the A2UI cards carried by a pending interrupt batch.
 *
 * Only documented payload positions are read, never tool arguments:
 * - `metadata.a2ui_operations`: any AG-UI interrupt.
 * - `metadata.mastra.suspendPayload`: a Mastra tool that calls `suspend()`.
 * - `message`: adapters that send the interrupt value as a JSON string.
 * - the legacy `on_interrupt` value, or its Mastra `suspendPayload`.
 *
 * @param interrupts - Open standard interrupts; empty for a legacy interrupt.
 * @param event - The legacy-compatible event for the same batch.
 * @returns One entry for each interrupt that carries operations.
 */
export function getA2UIInterruptSurfaces(
  interrupts: readonly Interrupt[],
  event: InterruptEvent,
): A2UIInterruptSurface[] {
  if (interrupts.length === 0) {
    const operations = findOperations([
      event.value,
      toRecord(event.value)?.suspendPayload,
    ]);
    return operations
      ? [{ interruptId: undefined, content: { a2ui_operations: operations } }]
      : [];
  }
  return interrupts.flatMap((interrupt) => {
    const operations = findOperations([
      interrupt.metadata,
      toRecord(interrupt.metadata?.mastra)?.suspendPayload,
      interrupt.message,
    ]);
    return operations
      ? [
          {
            interruptId: interrupt.id,
            content: { a2ui_operations: operations },
            responseSchema: interrupt.responseSchema,
          },
        ]
      : [];
  });
}

/**
 * Build the answer an interrupt receives for an A2UI action.
 *
 * The action's `context` is spread at the top level because the card's author
 * controls it, so it can match the fields the paused tool expects. `action`
 * holds the action name, which tells apart buttons that send no context. A
 * context field called `action` wins. The name is left out when the interrupt's
 * schema is closed and does not list `action`, so a strict tool still accepts
 * the answer.
 *
 * @param action - The dispatched action, after any `onAction` interceptor.
 * @param responseSchema - JSON Schema of the answer, if the interrupt has one.
 * @returns The payload to pass to `resolve`.
 */
export function toInterruptPayload(
  action: A2UIUserAction | undefined,
  responseSchema?: Interrupt["responseSchema"],
): Record<string, unknown> {
  const properties = toRecord(responseSchema?.properties) ?? {};
  if (
    responseSchema?.additionalProperties === false &&
    !Object.hasOwn(properties, "action")
  ) {
    return { ...action?.context };
  }
  return { action: action?.name, ...action?.context };
}
