import {
  CircleAlert,
  CircleSlash,
  ClipboardCheck,
  LoaderCircle,
} from "lucide-react";
import { FORM_FILLED, FORM_NOT_FILLED } from "@/lib/incident-report-tool";
import {
  toolFailureReason,
  toolOutcome,
  useAgentIsRunning,
} from "@/components/tool-outcome";

const INCIDENT_TYPES: Record<string, string> = {
  phishing: "Phishing attack",
  malware: "Malware",
  data_breach: "Data breach",
  unauthorized_access: "Unauthorized access",
  ddos: "DDoS attack",
  other: "Other",
};

type RowState = "running" | "unfinished" | "stopped" | "failed" | "done";

const LABELS: Record<RowState, string> = {
  running: "Filling in the incident report…",
  unfinished: "Filling in the report did not finish",
  stopped: "Stopped filling in the report",
  failed: "Couldn't fill in the report",
  done: "Filled in the incident report",
};

/**
 * Where the call stands, from its result. A call with no result is still
 * working while its handler runs ("executing") or the agent runs; otherwise
 * its result is never coming. A finished call counts as filled only when the
 * handler says so; it answers with FORM_NOT_FILLED when validation fails.
 */
function rowState(
  status: string,
  result: string | undefined,
  agentRunning: boolean,
): { state: RowState; reason?: string } {
  const outcome = toolOutcome(result);
  if (outcome === "pending") {
    return {
      state: status === "executing" || agentRunning ? "running" : "unfinished",
    };
  }
  if (outcome === "stopped") return { state: "stopped" };
  if (outcome === "failed") {
    return { state: "failed", reason: toolFailureReason(result) };
  }
  if (result === FORM_FILLED) return { state: "done" };
  return {
    state: "failed",
    reason: result?.startsWith(FORM_NOT_FILLED)
      ? result.slice(FORM_NOT_FILLED.length)
      : undefined,
  };
}

/** One transcript line for the fillIncidentReportForm tool call. */
export function FillFormRow({
  args,
  status,
  result,
}: {
  args: { incidentType?: string; date?: string };
  status: string;
  result?: string;
}) {
  const agentRunning = useAgentIsRunning();
  const { state, reason } = rowState(status, result, agentRunning);
  const failed = state === "failed";
  const detail = failed
    ? reason
    : state === "running" || state === "done"
      ? [args.incidentType && INCIDENT_TYPES[args.incidentType], args.date]
          .filter(Boolean)
          .join(", ")
      : undefined;

  return (
    <div
      role={failed ? "alert" : undefined}
      data-tool-state={state}
      className="my-1.5 flex min-w-0 items-start gap-2 text-sm leading-6"
    >
      <span
        aria-hidden="true"
        className={`flex size-6 shrink-0 items-center justify-center rounded-[var(--ck-radius-item)] ${
          failed
            ? "bg-[#fdecec] text-[#b42318]"
            : "bg-[var(--ck-grey-100)] text-[var(--ck-text-secondary)]"
        }`}
      >
        {state === "running" ? (
          <LoaderCircle className="size-3.5 animate-spin" />
        ) : failed ? (
          <CircleAlert className="size-3.5" />
        ) : state === "done" ? (
          <ClipboardCheck className="size-3.5" />
        ) : (
          <CircleSlash className="size-3.5" />
        )}
      </span>
      <span
        className={`min-w-0 ${failed ? "" : "truncate"} text-[var(--ck-text-secondary)]`}
      >
        <span
          className={`font-medium ${failed ? "text-[#b42318]" : "text-[var(--ck-text-primary)]"}`}
        >
          {LABELS[state]}
        </span>
        {detail ? <span> · {detail}</span> : null}
      </span>
    </div>
  );
}
