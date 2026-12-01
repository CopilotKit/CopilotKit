import React from "react";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import type { Message } from "@ag-ui/client";
import {
  MockReconnectableAgent,
  renderWithCopilotKit,
} from "../../../__tests__/utils/test-helpers";
import { CopilotChat } from "../CopilotChat";

const history = vi.hoisted(() => vi.fn());
vi.mock("@copilotkit/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@copilotkit/core")>()),
  getIntelligenceRunHistory: history,
}));

it("retains archived row order when the active agent edits a shared message", async () => {
  const agent = new MockReconnectableAgent();
  const current: Message = {
    id: "current",
    role: "user",
    content: "Current version",
  };

  let snapshot = {
    negotiated: true,
    hasOlder: true,
    loadingOlder: false,
    olderMessages: [] as Message[],
  };
  const listeners = new Set<() => void>();
  const loadOlder = vi.fn(async () => {
    snapshot = {
      ...snapshot,
      hasOlder: false,
      olderMessages: [
        { id: "earlier", role: "user", content: "An earlier turn" },
        { ...current, content: "Outdated version" },
        { id: "later", role: "assistant", content: "The next archived turn" },
      ],
    };
    listeners.forEach((notify) => notify());
  });
  history.mockReturnValue({
    getSnapshot: () => snapshot,
    subscribe: (notify: () => void) => {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    loadOlder,
  });
  renderWithCopilotKit({
    agent,
    children: <CopilotChat welcomeScreen={false} />,
  });
  await waitFor(() =>
    expect(
      screen
        .getByTestId("copilot-chat")
        .getAttribute("data-copilot-connecting"),
    ).toBe("false"),
  );
  await act(async () => {
    agent.setMessages([
      current,
      { id: "latest", role: "user", content: "The latest request" },
    ]);
  });
  await screen.findByText("Current version");
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: "Load earlier messages" }),
    );
  });
  const visible = screen.getByTestId("copilot-chat").textContent ?? "";
  const sequence = [
    "An earlier turn",
    "Current version",
    "The next archived turn",
    "The latest request",
  ];
  const positions = sequence.map((text) => visible.indexOf(text));
  expect(positions.every((position) => position >= 0)).toBe(true);
  expect(positions).toEqual([...positions].sort((a, b) => a - b));
  expect(screen.getAllByText("Current version")).toHaveLength(1);
  expect(screen.queryByText("Outdated version")).toBeNull();
  expect(
    screen.queryByRole("button", { name: "Load earlier messages" }),
  ).toBeNull();
  expect(agent.messages.map(({ id }) => id)).toEqual(["current", "latest"]);
});
