import { toolFailureReason, toolOutcome } from "@/components/tool-outcome";

/** These must match the prefixes in agent/src/search.py. */
export const SEARCH_FAILED_PREFIX = "Place search failed";
export const SOME_SEARCHES_FAILED_PREFIX = "Some searches failed";
export const SEARCH_RESULTS_PREFIX = "Added the following search results: ";

export type SearchOutcome =
  | { kind: "failed"; reason: string }
  | { kind: "stopped" }
  /** `note` names the queries that failed while others found places. */
  | { kind: "found"; count: number | null; note?: string };

/** Reads the search_for_places tool result the agent sends back. */
export function readSearchResult(result: string): SearchOutcome {
  let text = result;
  try {
    const parsed: unknown = JSON.parse(result);
    if (typeof parsed === "string") text = parsed;
  } catch {
    // Plain text, not JSON.
  }

  // When a run is stopped or dies with the search still open, CopilotKit
  // closes the call with a {"status": "stopped" | "error"} result instead of
  // the agent's answer.
  const outcome = toolOutcome(text);
  if (outcome === "stopped") return { kind: "stopped" };
  if (outcome === "failed") {
    const detail = toolFailureReason(text);
    return {
      kind: "failed",
      reason: `The search did not finish${detail ? ` (${detail})` : ""}.`,
    };
  }
  if (!text.trim()) {
    return { kind: "failed", reason: "The search returned no result." };
  }

  const resultsAt = text.indexOf(SEARCH_RESULTS_PREFIX);
  if (resultsAt === -1) {
    const failureAt = text.indexOf(SEARCH_FAILED_PREFIX);
    if (failureAt !== -1) {
      const reason = text
        .slice(failureAt + SEARCH_FAILED_PREFIX.length)
        .replace(/^:\s*/, "")
        .split(". No places were found")[0]
        .trim();
      return { kind: "failed", reason: reason || "the search did not run" };
    }
    return { kind: "found", count: null };
  }

  const count = countPlaces(
    text.slice(resultsAt + SEARCH_RESULTS_PREFIX.length),
  );
  // The agent puts failed queries on the first line, ahead of the place list.
  const firstLine = text.split("\n", 1)[0];
  return firstLine.startsWith(SOME_SEARCHES_FAILED_PREFIX)
    ? { kind: "found", count, note: `${firstLine}.` }
    : { kind: "found", count };
}

function countPlaces(list: string): number | null {
  try {
    const places: unknown = JSON.parse(list);
    return Array.isArray(places) ? places.length : null;
  } catch {
    return null;
  }
}
