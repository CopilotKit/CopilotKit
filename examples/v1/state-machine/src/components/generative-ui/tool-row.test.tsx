import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, test, vi } from "vitest";

const agent = vi.hoisted(() => ({ isRunning: true }));

vi.mock("@copilotkit/react-core/v2", () => ({
  UseAgentUpdate: { OnRunStatusChanged: "OnRunStatusChanged" },
  useAgent: () => ({ agent }),
}));

import { RestartIcon, ToolRow } from "./tool-row";

function render(status: string, result?: string) {
  return renderToStaticMarkup(
    <ToolRow
      status={status}
      result={result}
      running="Starting a new order…"
      done="Started a new order"
      icon={<RestartIcon />}
    />,
  );
}

describe("ToolRow", () => {
  beforeEach(() => {
    agent.isRunning = true;
  });

  test("spins while the agent streams the call", () => {
    const markup = render("inProgress");

    expect(markup).toContain("Starting a new order…");
    expect(markup).toContain("animate-spin");
  });

  test("keeps spinning while the handler runs between agent runs", () => {
    agent.isRunning = false;

    expect(render("executing")).toContain("animate-spin");
  });

  test("says the call did not finish once the agent stops with no result", () => {
    agent.isRunning = false;
    const markup = render("inProgress");

    expect(markup).toContain("Starting a new order did not finish");
    expect(markup).not.toContain("animate-spin");
    expect(markup).not.toContain("Started a new order");
    expect(markup).not.toContain('role="alert"');
  });

  test("reports success only when the handler returned a result", () => {
    const markup = render("complete", "Started a new order");

    expect(markup).toContain(">Started a new order<");
    expect(markup).toContain('data-tool-state="done"');
  });

  test("a stopped run reads as stopped, not as done", () => {
    agent.isRunning = false;
    const markup = render(
      "complete",
      JSON.stringify({ status: "stopped", message: "Run stopped by user" }),
    );

    expect(markup).toContain("Starting a new order stopped");
    expect(markup).not.toContain("Started a new order");
    expect(markup).not.toContain('role="alert"');
    expect(markup).not.toContain("status");
  });

  test("a run that died with the call open fails with its reason", () => {
    agent.isRunning = false;
    const markup = render(
      "complete",
      JSON.stringify({ status: "error", message: "The connection closed" }),
    );

    expect(markup).toContain('role="alert"');
    expect(markup).toContain(
      "Starting a new order failed: The connection closed",
    );
    expect(markup).not.toContain("Started a new order");
  });

  test("a handler that threw fails without the Error: prefix", () => {
    const markup = render("complete", "Error: No order to reset");

    expect(markup).toContain("Starting a new order failed: No order to reset");
    expect(markup).not.toContain("Error:");
  });
});
