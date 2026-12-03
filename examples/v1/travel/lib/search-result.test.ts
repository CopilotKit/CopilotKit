import { expect, test, vi } from "vitest";

// search-result only uses the pure helpers in tool-outcome; this keeps the
// React bindings it also exports from loading.
vi.mock("@copilotkit/react-core/v2", () => ({}));

import { readSearchResult } from "./search-result";

test("reads the reason from a failed place search", () => {
  expect(
    readSearchResult(
      "Place search failed: GOOGLE_MAPS_API_KEY is not set on the agent server. No places were found. Tell the user the place search failed and why, and do not call search_for_places again.",
    ),
  ).toEqual({
    kind: "failed",
    reason: "GOOGLE_MAPS_API_KEY is not set on the agent server",
  });
});

test("reads a failure that arrives JSON-encoded", () => {
  expect(
    readSearchResult(
      JSON.stringify(
        "Place search failed: the Places API answered 403 (PERMISSION_DENIED: Requests to this API are blocked). No places were found.",
      ),
    ),
  ).toEqual({
    kind: "failed",
    reason:
      "the Places API answered 403 (PERMISSION_DENIED: Requests to this API are blocked)",
  });
});

test("counts the places in a successful search", () => {
  expect(
    readSearchResult(
      'Added the following search results: [{"id":"a"},{"id":"b"}]',
    ),
  ).toEqual({ kind: "found", count: 2 });
});

test("keeps the places found when some queries failed, and says which", () => {
  expect(
    readSearchResult(
      [
        "Some searches failed: 'museums': the Places API could not be reached (ConnectError)",
        'Added the following search results: [{"id":"a"},{"id":"b"}]',
      ].join("\n"),
    ),
  ).toEqual({
    kind: "found",
    count: 2,
    note: "Some searches failed: 'museums': the Places API could not be reached (ConnectError).",
  });
});

test("leaves the instruction to the model out of the note", () => {
  expect(
    readSearchResult(
      [
        "Some searches failed: the Places API answered 403",
        "Do not call search_for_places again.",
        'Added the following search results: [{"id":"a"}]',
      ].join("\n"),
    ),
  ).toEqual({
    kind: "found",
    count: 1,
    note: "Some searches failed: the Places API answered 403.",
  });
});

test("reads a search the person stopped as stopped, not as a success", () => {
  expect(
    readSearchResult(
      JSON.stringify({ status: "stopped", message: "Run stopped by user" }),
    ),
  ).toEqual({ kind: "stopped" });
});

test("reads the error result CopilotKit writes when a run dies mid-search", () => {
  expect(
    readSearchResult(
      JSON.stringify({
        status: "error",
        reason: "missing_terminal_event",
        message: "terminated",
      }),
    ),
  ).toEqual({
    kind: "failed",
    reason: "The search did not finish (terminated).",
  });
});

test("reads a tool error", () => {
  expect(readSearchResult("Error: Places request timed out")).toEqual({
    kind: "failed",
    reason: "The search did not finish (Places request timed out).",
  });
});

test("treats an empty result as a failure", () => {
  expect(readSearchResult("")).toEqual({
    kind: "failed",
    reason: "The search returned no result.",
  });
});

test("falls back when the result is not a place list", () => {
  expect(readSearchResult("done")).toEqual({ kind: "found", count: null });
});
