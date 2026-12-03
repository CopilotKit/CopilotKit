"use client";

import React from "react";
import {
  toolFailureReason,
  toolOutcome,
  useAgentIsRunning,
} from "../tool-outcome";
import { SearchResultsView } from "./SearchResultsView";

type SearchResultsProps = {
  /** Undefined while the model is still streaming the arguments. */
  query: string | undefined;
  /** The tool's result; undefined until the server sends one. */
  result: string | undefined;
};

/**
 * The `searchInternet` row as the chat draws it. It reads how the call ended
 * from the result rather than the render status, because a stopped or broken
 * run also closes the call with a result. A call with no result spins only
 * while the agent runs: if the browser's stream breaks, no result ever comes.
 */
export function SearchResults({ query, result }: SearchResultsProps) {
  const agentRunning = useAgentIsRunning();
  return (
    <SearchResultsView
      query={query}
      outcome={toolOutcome(result)}
      reason={toolFailureReason(result)}
      result={result}
      agentRunning={agentRunning}
    />
  );
}
