"use client";

// Shared by the CopilotKit /examples demos. Copy verbatim into the demo's
// components folder.

import { UseAgentUpdate, useAgent } from "@copilotkit/react-core/v2";
import { useEffect, useReducer } from "react";

/**
 * How a tool call ended, read from its result.
 *
 * - "pending": no result yet.
 * - "failed": the tool threw (the result starts with "Error:"), or the run
 *   died while the call was open.
 * - "stopped": the person pressed Stop while the call was open.
 * - "done": anything else.
 *
 * When a run ends with a call still open, the runtime closes that call with a
 * JSON result whose `status` is "stopped" or "error". A row that only checks
 * for a result would report those as success.
 */
export type ToolOutcome = "pending" | "done" | "failed" | "stopped";

function closedCall(
  result: unknown,
): { status?: unknown; message?: unknown } | null {
  if (result !== null && typeof result === "object") {
    return result as { status?: unknown; message?: unknown };
  }
  if (typeof result !== "string" || !result.trimStart().startsWith("{")) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(result);
    return parsed !== null && typeof parsed === "object"
      ? (parsed as { status?: unknown; message?: unknown })
      : null;
  } catch {
    return null;
  }
}

export function toolOutcome(result: unknown): ToolOutcome {
  if (result === undefined || result === null) return "pending";
  if (typeof result === "string" && result.startsWith("Error:")) {
    return "failed";
  }
  const closed = closedCall(result);
  if (closed?.status === "stopped") return "stopped";
  if (closed?.status === "error") return "failed";
  return "done";
}

/** The reason a failed or stopped call gives, without the "Error:" prefix. */
export function toolFailureReason(result: unknown): string | undefined {
  if (typeof result === "string" && result.startsWith("Error:")) {
    return result.slice("Error:".length).trim() || undefined;
  }
  const message = closedCall(result)?.message;
  return typeof message === "string" && message ? message : undefined;
}

/**
 * Whether the agent is running now. A call with no result is still working
 * only while the agent runs: if the browser's stream breaks, the result never
 * arrives, and "no result" alone would spin forever.
 */
export function useAgentIsRunning(agentId = "default") {
  const { agent } = useAgent({
    agentId,
    updates: [UseAgentUpdate.OnRunStatusChanged],
  });
  const running = agent.isRunning;
  const [, recheck] = useReducer((count: number) => count + 1, 0);

  // The agent hands each run the subscribers it had when the run started, so
  // a tool row, which mounts during the run, is never told that run ended.
  // When the run ends with new messages the chat redraws the row anyway, but a
  // Stop changes no message. So while the run is on, look again twice a second.
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => {
      if (!agent.isRunning) recheck();
    }, 500);
    return () => clearInterval(timer);
  }, [agent, running]);

  return running;
}
