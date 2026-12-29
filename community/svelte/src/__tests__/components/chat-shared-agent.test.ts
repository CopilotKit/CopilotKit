import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SharedAgentHarness from "./chat-shared-agent-harness.svelte";

type ProbeAgent = {
  threadId?: string;
  messages: unknown[];
  state: Record<string, unknown>;
  setMessagesCalls: unknown[][];
  detachCalls: number;
};

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify({ version: "test", agents: {} }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    ),
  );
});

afterEach(() => vi.unstubAllGlobals());

describe("CopilotChat shared agent", () => {
  it("runs on the shared agent, so a standalone createAgent sees the chat's conversation", async () => {
    let agent: ProbeAgent | undefined;
    const view = render(SharedAgentHarness, {
      onAgent: (a: unknown) => (agent = a as ProbeAgent),
    });

    // The chat renders the shared agent's messages (a per-thread clone would
    // start empty) and writes its thread onto that agent.
    await waitFor(() => expect(view.getByText("Seeded reply")).toBeTruthy());
    expect(agent?.threadId).toBe("thread-a");
    expect(view.getByTestId("probe-count").textContent).toBe("1");
  });

  it("clears the previous conversation when the chat switches threads", async () => {
    let agent: ProbeAgent | undefined;
    const view = render(SharedAgentHarness, {
      onAgent: (a: unknown) => (agent = a as ProbeAgent),
    });
    await waitFor(() => expect(view.getByText("Seeded reply")).toBeTruthy());
    expect(agent?.setMessagesCalls).toEqual([]);

    await fireEvent.click(view.getByTestId("switch-thread"));

    await waitFor(() => expect(agent?.threadId).toBe("thread-b"));
    expect(agent?.detachCalls).toBe(1);
    expect(agent?.setMessagesCalls).toEqual([[]]);
    expect(agent?.state).toEqual({});
  });
});
