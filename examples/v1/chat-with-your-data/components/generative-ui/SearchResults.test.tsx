import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import { SEARCH_NO_RETRY } from "../../lib/search-tool";
import { SearchResultsView } from "./SearchResultsView";
import type { SearchResultsViewProps } from "./SearchResultsView";

// The row is tested through its view: the connected `SearchResults` reads the
// outcome with the shared tool-outcome helpers, which load the CopilotKit
// runtime and its stylesheets, and node:test cannot import those.
function render(props: Partial<SearchResultsViewProps>) {
  return renderToStaticMarkup(
    <SearchResultsView
      query="CopilotKit v2 migration"
      outcome="pending"
      reason={undefined}
      result={undefined}
      agentRunning
      {...props}
    />,
  );
}

test("renders a running search while the agent runs", () => {
  const markup = render({});

  assert.match(markup, /Searching the web for “CopilotKit v2 migration”…/);
  assert.match(markup, /animate-spin/);
  assert.doesNotMatch(markup, /Searched the web/);
  assert.doesNotMatch(markup, /Web search failed/);
});

test("says it is searching, with no query, until the query streams in", () => {
  const markup = render({ query: undefined });

  assert.match(markup, />Searching the web…</);
  assert.doesNotMatch(markup, /No query provided/);
  assert.doesNotMatch(markup, /“/);
});

test("a call with no result stops spinning once the agent stops", () => {
  const markup = render({ agentRunning: false });

  assert.match(
    markup,
    /Web search did not finish for “CopilotKit v2 migration”/,
  );
  assert.doesNotMatch(markup, /animate-spin/);
  assert.doesNotMatch(markup, /Searched the web/);
  assert.doesNotMatch(markup, /role="alert"/);
});

test("a stopped search says so, neutrally, with no raw result", () => {
  const result = JSON.stringify({
    status: "stopped",
    message: "The run was stopped",
  });
  const markup = render({
    outcome: "stopped",
    reason: "The run was stopped",
    result,
    agentRunning: false,
  });

  assert.match(markup, /Web search stopped for “CopilotKit v2 migration”/);
  assert.doesNotMatch(markup, /Searched the web/);
  assert.doesNotMatch(markup, /role="alert"/);
  assert.doesNotMatch(markup, /status/);
});

test("renders completed search result data", () => {
  const markup = render({
    outcome: "done",
    agentRunning: false,
    result: JSON.stringify({
      answer: "Use the CopilotKit v2 migration guide.",
      results: [
        {
          title: "Migrate to CopilotKit v2",
          url: "https://docs.copilotkit.ai/migrate/v2",
          content: "Update hooks and runtime imports.",
        },
      ],
    }),
  });

  assert.match(markup, /Use the CopilotKit v2 migration guide\./);
  assert.match(markup, /Migrate to CopilotKit v2/);
  assert.match(markup, /Update hooks and runtime imports\./);
  assert.match(markup, /Searched the web for “CopilotKit v2 migration”/);
  assert.doesNotMatch(markup, /Web search failed/);
});

test("says when a finished search found nothing", () => {
  const markup = render({
    outcome: "done",
    result: JSON.stringify({ results: [] }),
  });

  assert.match(markup, /Searched the web for “CopilotKit v2 migration”/);
  assert.match(markup, /No results found\./);
});

test("links absolute HTTP and HTTPS search results", () => {
  const markup = render({
    outcome: "done",
    result: JSON.stringify({
      results: [
        {
          title: "HTTP result",
          url: "http://example.com/http-result",
          content: "An HTTP search result.",
        },
        {
          title: "HTTPS result",
          url: "https://example.com/https-result",
          content: "An HTTPS search result.",
        },
      ],
    }),
  });

  assert.match(markup, /href="http:\/\/example\.com\/http-result"/);
  assert.match(markup, /href="https:\/\/example\.com\/https-result"/);
});

test("does not link unsafe or invalid search-result URLs", () => {
  const markup = render({
    outcome: "done",
    result: JSON.stringify({
      results: [
        {
          title: "Unsafe result",
          url: "javascript:alert('unsafe')",
          content: "A result with an unsafe scheme.",
        },
        {
          title: "Invalid result",
          url: "not a URL",
          content: "A result with an invalid URL.",
        },
      ],
    }),
  });

  assert.match(markup, /Unsafe result/);
  assert.match(markup, /Invalid result/);
  assert.doesNotMatch(markup, /href=/);
});

test("renders a failed tool result as an error with its reason", () => {
  const markup = render({
    outcome: "failed",
    reason: "Tavily request failed",
    result: "Error: Tavily request failed",
    agentRunning: false,
  });

  assert.match(markup, /Web search failed for “CopilotKit v2 migration”/);
  assert.match(markup, /role="alert"[^>]*>Tavily request failed</);
  assert.doesNotMatch(markup, /Searched the web/);
});

test("leaves out the sentence the server adds for the model", () => {
  const reason = `Web search isn't set up on this server: TAVILY_API_KEY is missing. ${SEARCH_NO_RETRY}`;
  const markup = render({
    outcome: "failed",
    reason,
    result: `Error: ${reason}`,
  });

  assert.match(markup, /TAVILY_API_KEY is missing\.</);
  assert.doesNotMatch(markup, /Do not call searchInternet/);
});

test("a run that died with the call open fails without showing raw JSON", () => {
  const markup = render({
    outcome: "failed",
    reason: undefined,
    result: JSON.stringify({ status: "error" }),
    agentRunning: false,
  });

  assert.match(markup, /Web search failed for “CopilotKit v2 migration”/);
  assert.doesNotMatch(markup, /status/);
});

test("renders a plain-text result when the response is not JSON", () => {
  const markup = render({
    outcome: "done",
    result: "Use the CopilotKit v2 migration guide.",
  });

  assert.match(markup, /Use the CopilotKit v2 migration guide\./);
});
