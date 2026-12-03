import React from "react";
import { AlertCircle, CircleSlash, Loader, Search } from "lucide-react";
import { z } from "zod";
import { SEARCH_NO_RETRY } from "../../lib/search-tool";
import type { ToolOutcome } from "../tool-outcome";

const searchResponseSchema = z.object({
  answer: z.string().optional(),
  results: z
    .array(
      z.object({
        title: z.string(),
        url: z.string(),
        content: z.string(),
      }),
    )
    .default([]),
});

export type SearchResultsViewProps = {
  /** Undefined until the model has streamed the query argument. */
  query: string | undefined;
  /** How the call ended, read from its result by `toolOutcome`. */
  outcome: ToolOutcome;
  /** Why a failed call failed, from `toolFailureReason`. */
  reason: string | undefined;
  /** The tool's result, which holds the answer and sources once it is done. */
  result: string | undefined;
  /** Whether the agent is still running. A call with no result only spins while it is. */
  agentRunning: boolean;
};

function parseSearchResponse(result: string | undefined) {
  if (!result) {
    return null;
  }

  try {
    const parsed = searchResponseSchema.safeParse(JSON.parse(result));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function isSafeSearchResultUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** Drop the sentence the server adds for the model; the person only needs the cause. */
function reasonForPerson(reason: string | undefined) {
  return reason?.replace(SEARCH_NO_RETRY, "").trim() || undefined;
}

/**
 * One row for the `searchInternet` tool: what is being searched while it runs,
 * then the answer and sources, or why the search did not complete.
 */
export function SearchResultsView({
  query,
  outcome,
  reason,
  result,
  agentRunning,
}: SearchResultsViewProps) {
  const quoted = query ? ` for “${query}”` : "";
  const neutralIcon = (
    <CircleSlash aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
  );

  let label: string;
  let icon: React.ReactNode;
  let failure: string | undefined;
  switch (outcome) {
    case "pending":
      if (agentRunning) {
        label = query
          ? `Searching the web for “${query}”…`
          : "Searching the web…";
        icon = (
          <Loader
            aria-hidden="true"
            className="h-3.5 w-3.5 shrink-0 animate-spin"
          />
        );
      } else {
        // The run ended (or the browser lost its stream) before a result came.
        label = `Web search did not finish${quoted}`;
        icon = neutralIcon;
      }
      break;
    case "stopped":
      label = `Web search stopped${quoted}`;
      icon = neutralIcon;
      break;
    case "failed":
      label = `Web search failed${quoted}`;
      icon = (
        <AlertCircle
          aria-hidden="true"
          className="h-3.5 w-3.5 shrink-0 text-red-700"
        />
      );
      failure = reasonForPerson(reason);
      break;
    case "done":
      label = `Searched the web${quoted}`;
      icon = <Search aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />;
      break;
  }

  const searchResponse =
    outcome === "done" ? parseSearchResponse(result) : null;

  return (
    <div className="my-1 text-sm">
      <p className="flex min-w-0 items-center gap-2 text-[var(--ck-text-secondary)]">
        {icon}
        <span className="truncate">{label}</span>
      </p>

      {failure && (
        <p role="alert" className="mt-1 pl-5.5 text-red-700">
          {failure}
        </p>
      )}

      {outcome === "done" && (
        <div className="mt-2 space-y-2 pl-5.5">
          {searchResponse?.answer && (
            <p className="text-[var(--ck-text-primary)]">
              {searchResponse.answer}
            </p>
          )}

          {searchResponse && searchResponse.results.length > 0 && (
            <ul className="space-y-2">
              {searchResponse.results.map((searchResult) => (
                <li className="space-y-0.5" key={searchResult.url}>
                  {isSafeSearchResultUrl(searchResult.url) ? (
                    <a
                      className="font-medium text-[var(--ck-text-primary)] underline decoration-[var(--ck-grey-600)] hover:decoration-current"
                      href={searchResult.url}
                      rel="noreferrer"
                      target="_blank"
                    >
                      {searchResult.title}
                    </a>
                  ) : (
                    <p className="font-medium">{searchResult.title}</p>
                  )}
                  <p className="line-clamp-2 text-xs text-[var(--ck-text-secondary)]">
                    {searchResult.content}
                  </p>
                </li>
              ))}
            </ul>
          )}

          {searchResponse &&
            !searchResponse.answer &&
            searchResponse.results.length === 0 && (
              <p className="text-[var(--ck-text-secondary)]">
                No results found.
              </p>
            )}

          {!searchResponse && result && (
            <p className="whitespace-pre-wrap text-[var(--ck-text-primary)]">
              {result}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
