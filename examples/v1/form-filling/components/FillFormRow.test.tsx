import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { FORM_FILLED, FORM_NOT_FILLED } from "@/lib/incident-report-tool";
import { FillFormRow } from "./FillFormRow";

const agent = vi.hoisted(() => ({ isRunning: true }));

vi.mock("@copilotkit/react-core/v2", () => ({
  UseAgentUpdate: { OnRunStatusChanged: "OnRunStatusChanged" },
  useAgent: () => ({ agent }),
}));

const args = { incidentType: "phishing", date: "2020-01-01" };

function render(status: string, result?: string) {
  return renderToStaticMarkup(
    <FillFormRow args={args} status={status} result={result} />,
  );
}

describe("FillFormRow", () => {
  beforeEach(() => {
    agent.isRunning = true;
  });

  test("spins while the arguments stream in", () => {
    const markup = render("inProgress");

    expect(markup).toContain("Filling in the incident report…");
    expect(markup).toContain("animate-spin");
    expect(markup).toContain("Phishing attack, 2020-01-01");
  });

  test("keeps spinning while its handler runs between agent runs", () => {
    agent.isRunning = false;

    expect(render("executing")).toContain("Filling in the incident report…");
  });

  test("says it did not finish when the agent stops with no result", () => {
    agent.isRunning = false;
    const markup = render("inProgress");

    expect(markup).toContain("Filling in the report did not finish");
    expect(markup).not.toContain("animate-spin");
    expect(markup).not.toContain('role="alert"');
  });

  test("reports a filled form", () => {
    const markup = render("complete", FORM_FILLED);

    expect(markup).toContain("Filled in the incident report");
    expect(markup).toContain("Phishing attack, 2020-01-01");
    expect(markup).not.toContain('role="alert"');
  });

  test("a person's Stop reads as stopped, neutrally, with no raw JSON", () => {
    agent.isRunning = false;
    const markup = render(
      "complete",
      JSON.stringify({ status: "stopped", message: "Run stopped by user" }),
    );

    expect(markup).toContain("Stopped filling in the report");
    expect(markup).not.toContain('role="alert"');
    expect(markup).not.toContain("status");
    expect(markup).not.toContain("Couldn&#x27;t fill in the report");
  });

  test("a run that died with the call open fails with its reason", () => {
    agent.isRunning = false;
    const markup = render(
      "complete",
      JSON.stringify({ status: "error", message: "The connection closed" }),
    );

    expect(markup).toContain('role="alert"');
    expect(markup).toContain("Couldn&#x27;t fill in the report");
    expect(markup).toContain("The connection closed");
    expect(markup).not.toContain("status");
  });

  test("a handler that threw fails with the error text, not the prefix", () => {
    const markup = render(
      "complete",
      "Error: Validated incident date could not be parsed",
    );

    expect(markup).toContain('role="alert"');
    expect(markup).toContain("· Validated incident date could not be parsed");
    expect(markup).not.toContain("Error:");
  });

  test("rejected arguments fail with the validation issues", () => {
    const markup = render(
      "complete",
      `${FORM_NOT_FILLED}fullName: Name must be at least 2 characters`,
    );

    expect(markup).toContain('role="alert"');
    expect(markup).toContain("· fullName: Name must be at least 2 characters");
    expect(markup).not.toContain(FORM_NOT_FILLED);
  });
});
