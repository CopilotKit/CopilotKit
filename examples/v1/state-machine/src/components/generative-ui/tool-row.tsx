import type { ReactNode } from "react";
import {
  toolFailureReason,
  toolOutcome,
  useAgentIsRunning,
} from "@/components/tool-outcome";

interface ToolRowProps {
  /** The tool call's status: "inProgress", "executing" or "complete". */
  status: string;
  /** The tool call's result; undefined until there is one. */
  result: string | undefined;
  /** Present-tense label shown while the tool runs, e.g. "Starting a new order…". */
  running: string;
  /** Past-tense label shown once its handler ran, e.g. "Started a new order". */
  done: string;
  /** Icon shown once the handler ran. */
  icon: ReactNode;
}

type RowState = "running" | "unfinished" | "stopped" | "failed" | "done";

/**
 * Where the call stands, read from its result rather than its status: a run
 * that is stopped or dies also closes the call ("complete") with a result,
 * though the handler never ran. A call with no result is still working while
 * its handler runs ("executing") or the agent runs; otherwise it never will.
 */
function rowState(
  status: string,
  result: string | undefined,
  agentRunning: boolean,
): RowState {
  const outcome = toolOutcome(result);
  if (outcome === "pending") {
    return status === "executing" || agentRunning ? "running" : "unfinished";
  }
  return outcome;
}

/**
 * One line in the transcript for a tool that changes the flow but draws no
 * card of its own, so the call never shows up as an empty row.
 */
export function ToolRow({ status, result, running, done, icon }: ToolRowProps) {
  const agentRunning = useAgentIsRunning();
  const state = rowState(status, result, agentRunning);
  // "Starting a new order…" becomes "Starting a new order stopped", and so on.
  const action = running.replace(/…$/, "");
  const reason = state === "failed" ? toolFailureReason(result) : undefined;

  const label = {
    running,
    unfinished: `${action} did not finish`,
    stopped: `${action} stopped`,
    failed: reason ? `${action} failed: ${reason}` : `${action} failed`,
    done,
  }[state];

  return (
    <p
      role={state === "failed" ? "alert" : undefined}
      data-tool-state={state}
      className={`my-1 flex items-center gap-2 text-sm ${
        state === "failed" ? "text-red-700" : "text-[var(--ck-text-secondary)]"
      }`}
    >
      <span
        aria-hidden="true"
        className="flex h-4 w-4 shrink-0 items-center justify-center"
      >
        {state === "running" ? (
          <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-[var(--ck-grey-600)] border-t-[var(--ck-text-primary)]" />
        ) : state === "done" ? (
          icon
        ) : state === "failed" ? (
          <AlertIcon />
        ) : (
          <NotDoneIcon />
        )}
      </span>
      <span>{label}</span>
    </p>
  );
}

const iconProps = {
  width: 16,
  height: 16,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.75,
  strokeLinecap: "round",
  strokeLinejoin: "round",
} as const;

/** A percent sign, for financing. */
export function FinancingIcon() {
  return (
    <svg {...iconProps}>
      <path d="M19 5 5 19" />
      <circle cx="6.5" cy="6.5" r="2.5" />
      <circle cx="17.5" cy="17.5" r="2.5" />
    </svg>
  );
}

/** A card, for paying up front. */
export function CardIcon() {
  return (
    <svg {...iconProps}>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="M3 10h18" />
    </svg>
  );
}

/** A circular arrow, for starting over. */
export function RestartIcon() {
  return (
    <svg {...iconProps}>
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
    </svg>
  );
}

/** A slashed circle, for a call that stopped or never finished. */
function NotDoneIcon() {
  return (
    <svg {...iconProps}>
      <circle cx="12" cy="12" r="9" />
      <path d="m5.6 5.6 12.8 12.8" />
    </svg>
  );
}

/** A circled exclamation mark, for a call that failed. */
function AlertIcon() {
  return (
    <svg {...iconProps}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 8v4" />
      <path d="M12 16h.01" />
    </svg>
  );
}
