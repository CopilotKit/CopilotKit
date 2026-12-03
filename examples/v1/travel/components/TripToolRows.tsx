import { Map as MapIcon, Search } from "lucide-react";
import { SearchProgress } from "@/components/SearchProgress";
import { ToolCallRow } from "@/components/ToolCallRow";
import {
  toolFailureReason,
  toolOutcome,
  useAgentIsRunning,
} from "@/components/tool-outcome";
import { readSearchResult } from "@/lib/search-result";
import type { SearchProgress as SearchProgressType } from "@/lib/types";

type RenderStatus = "inProgress" | "executing" | "complete";

/**
 * The transcript row for one search_for_places call.
 *
 * search_for_places runs on the agent, so its call goes from "inProgress"
 * straight to "complete" and is never "executing". A call with no result is
 * still searching only while the agent runs: if the run ends without one
 * (the browser's stream broke, say), it did not finish.
 */
export function SearchForPlacesRow({
  status,
  queries,
  result,
  progress,
}: {
  status: RenderStatus;
  queries: string[];
  result?: string;
  /** The agent's live per-query progress, from its state. */
  progress: SearchProgressType[];
}) {
  const agentRunning = useAgentIsRunning("travel");
  const detail = queries.filter(Boolean).join(", ") || undefined;

  if (status !== "complete" || result === undefined) {
    if (!agentRunning) {
      return (
        <ToolCallRow
          icon={Search}
          state="failed"
          label="Place search did not finish"
          detail={detail}
        />
      );
    }
    // Live progress belongs to the running call only, never to history.
    return (
      <ToolCallRow
        icon={Search}
        state="running"
        label="Searching for places…"
        detail={detail}
      >
        {progress.length > 0 && <SearchProgress progress={progress} />}
      </ToolCallRow>
    );
  }

  const outcome = readSearchResult(result);
  if (outcome.kind === "stopped") {
    return (
      <ToolCallRow
        icon={Search}
        state="stopped"
        label="Search stopped"
        detail={detail}
      />
    );
  }
  if (outcome.kind === "failed") {
    return (
      <ToolCallRow icon={Search} state="failed" label="Place search failed">
        <p className="text-xs leading-5 text-[var(--ck-text-secondary)]">
          {outcome.reason}
        </p>
      </ToolCallRow>
    );
  }
  return (
    <ToolCallRow
      icon={Search}
      state="done"
      label={
        outcome.count === null
          ? "Searched for places"
          : `Found ${outcome.count} place${outcome.count === 1 ? "" : "s"}`
      }
      detail={detail}
    >
      {outcome.note && (
        <p className="text-xs leading-5 text-[var(--ck-text-secondary)]">
          {outcome.note}
        </p>
      )}
    </ToolCallRow>
  );
}

/** The transcript row for one select_trip call. */
export function SelectTripRow({
  status,
  result,
  tripName,
}: {
  status: RenderStatus;
  result?: string;
  tripName?: string;
}) {
  const agentRunning = useAgentIsRunning("travel");

  if (status !== "complete" || result === undefined) {
    return agentRunning ? (
      <ToolCallRow
        icon={MapIcon}
        state="running"
        label={tripName ? "Opening" : "Opening a trip…"}
        detail={tripName ? `${tripName}…` : undefined}
      />
    ) : (
      <ToolCallRow
        icon={MapIcon}
        state="failed"
        label={
          tripName ? "Did not finish opening" : "Opening a trip did not finish"
        }
        detail={tripName}
      />
    );
  }

  const outcome = toolOutcome(result);
  if (outcome === "stopped") {
    return (
      <ToolCallRow
        icon={MapIcon}
        state="stopped"
        label={
          tripName ? "Stopped before opening" : "Stopped before opening a trip"
        }
        detail={tripName}
      />
    );
  }
  if (outcome === "failed") {
    return (
      <ToolCallRow
        icon={MapIcon}
        state="failed"
        label={tripName ? "Could not open" : "Could not open the trip"}
        detail={tripName ?? toolFailureReason(result)}
      />
    );
  }
  return (
    <ToolCallRow
      icon={MapIcon}
      state="done"
      label={tripName ? "Opened" : "Opened a trip"}
      detail={tripName}
    />
  );
}
