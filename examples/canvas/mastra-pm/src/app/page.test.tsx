import type { ReactNode } from "react";
import { act, render, within } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import type { z } from "zod";
import CopilotKitPage from "./page";

const sdk = vi.hoisted(() => ({
  agent: {
    state: {} as Record<string, unknown>,
    isRunning: false,
    setState: vi.fn(),
    subscribe: vi.fn(),
  },
  tools: new Map<
    string,
    {
      name: string;
      handler?: (args: { themeColor: string }) => Promise<unknown>;
      parameters?: z.ZodTypeAny;
      render?: (props: {
        status: string;
        args: Record<string, unknown>;
        result?: string;
      }) => ReactNode;
    }
  >(),
}));
vi.mock("@copilotkit/react-core/v2", () => ({
  UseAgentUpdate: { OnRunStatusChanged: "OnRunStatusChanged" },
  useAgent: () => ({ agent: sdk.agent }),
  useFrontendTool: (tool: { name: string }) => sdk.tools.set(tool.name, tool),
  // The page also offers starter prompts, docks the chat on wide screens and
  // shows failed runs in the transcript; none of that is under test here.
  useConfigureSuggestions: () => {},
  useCopilotChatConfiguration: () => null,
  CopilotChatMessageView: () => null,
  useCopilotKit: () => ({
    copilotkit: { subscribe: () => ({ unsubscribe: () => {} }) },
  }),
  ToolCallStatus: {
    InProgress: "inProgress",
    Executing: "executing",
    Complete: "complete",
  },
  CopilotChatConfigurationProvider: ({ children }: { children: ReactNode }) =>
    children,
  CopilotSidebar: () => <aside>Project assistant</aside>,
}));
/** Mount one isolated board with the supplied streamed agent state. */
function setup(state: Record<string, unknown> = {}) {
  sdk.agent = {
    state,
    isRunning: false,
    setState: vi.fn(),
    subscribe: vi.fn(() => ({ unsubscribe: () => {} })),
  };
  sdk.tools = new Map();
  const view = render(<CopilotKitPage />);
  return { ...view, agent: sdk.agent, tools: sdk.tools };
}

test("a partial streamed board renders valid tasks and safely skips malformed records", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const view = setup({
    projectName: "Release board",
    users: "malformed streamed users",
    tasks: [
      {
        id: 2,
        name: "Ship the release",
        description: "Check the build",
        status: "todo",
        assignedTo: 1,
      },
      { id: 3, name: "Partial task" },
    ],
  });
  try {
    expect(within(view.container).getByText("Release board")).toBeTruthy();
    expect(within(view.container).getByText("Ship the release")).toBeTruthy();
    expect(within(view.container).queryByText("Partial task")).toBeNull();
    expect(within(view.container).getByText("Team Members")).toBeTruthy();
    expect(view.agent.setState).not.toHaveBeenCalled();

    // Nothing is dropped silently: each problem is named once, however often
    // the board re-renders.
    view.rerender(<CopilotKitPage />);
    const warnings = warn.mock.calls.map(([message]) => String(message));
    expect(warnings).toContainEqual(
      expect.stringContaining('Left task id 3 "Partial task" off the board'),
    );
    expect(warnings).toContainEqual(
      expect.stringContaining("no valid projectDescription, users"),
    );
    expect(
      warnings.filter((message) => message.includes("Partial task")),
    ).toHaveLength(1);
  } finally {
    view.unmount();
    warn.mockRestore();
  }
});

test("an empty agent is seeded once with the initial project board", () => {
  const view = setup();
  try {
    expect(view.agent.setState).toHaveBeenCalledOnce();
    expect(view.agent.setState).toHaveBeenCalledWith(
      expect.objectContaining({
        projectName: "My Project",
        tasks: expect.arrayContaining([
          expect.objectContaining({ name: "Build the product" }),
        ]),
      }),
    );
    view.rerender(<CopilotKitPage />);
    expect(view.agent.setState).toHaveBeenCalledOnce();
  } finally {
    view.unmount();
  }
});

test("hydrated empty arrays stay empty without reseeding the board", () => {
  const view = setup({
    projectName: "Saved board",
    projectDescription: "Saved description",
    users: [],
    tasks: [],
  });
  try {
    expect(within(view.container).getByText("Saved board")).toBeTruthy();
    expect(within(view.container).queryByText("Build the product")).toBeNull();
    expect(view.agent.setState).not.toHaveBeenCalled();
  } finally {
    view.unmount();
  }
});

/** The three board columns, by their accessible names. */
function boardColumns(container: HTMLElement) {
  return ["To Do", "In Progress", "Done"].map(
    (label) =>
      container.querySelector<HTMLElement>(`section[aria-label="${label}"]`)!,
  );
}

test("the theme tool tints the board and rejects invalid colors", async () => {
  const view = setup();
  try {
    // Neutral until the agent picks a colour.
    for (const column of boardColumns(view.container)) {
      expect(column.style.backgroundImage).toBe("");
      expect(column.style.boxShadow).toBe("");
    }

    const tool = view.tools.get("setThemeColor");
    await act(async () => {
      await tool?.handler?.({ themeColor: "#008000" });
    });

    // Every column carries the colour: a wash over the glass and a bar along
    // its top edge. Cards stay white, so their text keeps its contrast.
    for (const column of boardColumns(view.container)) {
      expect(column.style.backgroundImage).toContain("rgba(0, 128, 0, 0.18)");
      expect(column.style.boxShadow).toContain("rgb(0, 128, 0)");
      const card = column.querySelector("article");
      if (card) expect(card.getAttribute("style")).toBeNull();
    }
    const tile = within(view.container).getByText("MP");
    expect(tile.style.backgroundColor).toBe("rgb(0, 128, 0)");

    expect(
      tool?.parameters?.safeParse({ themeColor: "not-a-color" }).success,
    ).toBe(false);
  } finally {
    view.unmount();
  }
});

describe("the theme tool's transcript row", () => {
  function renderRow(
    props: { status: string; result?: string },
    agentRunning: boolean,
  ) {
    const view = setup();
    sdk.agent.isRunning = agentRunning;
    const tool = view.tools.get("setThemeColor");
    const row = render(
      <>{tool?.render?.({ args: { themeColor: "#008000" }, ...props })}</>,
    );
    view.unmount();
    return row;
  }

  test("spins while the agent streams the call", () => {
    const row = renderRow({ status: "inProgress" }, true);
    expect(row.getByText("Changing the theme…")).toBeTruthy();
    expect(
      row.container.querySelector('[data-tool-state="running"]'),
    ).not.toBeNull();
    row.unmount();
  });

  test("keeps spinning while its handler runs between agent runs", () => {
    const row = renderRow({ status: "executing" }, false);
    expect(row.getByText("Changing the theme…")).toBeTruthy();
    row.unmount();
  });

  test("says the change did not finish when the agent stops with no result", () => {
    const row = renderRow({ status: "inProgress" }, false);
    expect(row.getByText("Theme change did not finish")).toBeTruthy();
    expect(row.queryByRole("alert")).toBeNull();
    row.unmount();
  });

  test("claims the change only once the handler returned", () => {
    const row = renderRow(
      { status: "complete", result: "Changed the theme to #008000" },
      false,
    );
    expect(row.getByText("Changed the theme to")).toBeTruthy();
    expect(row.getByText("#008000")).toBeTruthy();
    row.unmount();
  });

  test("a stopped call reads as stopped, neutrally, with no raw JSON", () => {
    const row = renderRow(
      {
        status: "complete",
        result: JSON.stringify({ status: "stopped", message: "Stopped" }),
      },
      false,
    );
    expect(row.getByText("Theme change stopped")).toBeTruthy();
    expect(row.queryByText(/Changed the theme/)).toBeNull();
    expect(row.queryByRole("alert")).toBeNull();
    expect(row.container.textContent).not.toContain("status");
    row.unmount();
  });

  test("a failed call says why, without the Error: prefix", () => {
    const row = renderRow(
      { status: "complete", result: "Error: themeColor: Invalid" },
      false,
    );
    const alert = row.getByRole("alert");
    expect(alert.textContent).toContain("Couldn't change the theme");
    expect(alert.textContent).toContain("themeColor: Invalid");
    expect(alert.textContent).not.toContain("Error:");
    row.unmount();
  });
});

test("later streamed tasks update their board column without changing saved state", () => {
  const view = setup({ projectName: "Release board", users: [], tasks: [] });
  try {
    view.agent.state = {
      projectName: "Release board",
      users: [],
      tasks: [
        {
          id: 2,
          name: "Verified release",
          description: "All checks passed",
          status: "done",
          assignedTo: 1,
        },
      ],
    };
    view.rerender(<CopilotKitPage />);

    const task = within(view.container).getByText("Verified release");
    const doneColumn = within(view.container).getByText("Done").parentElement
      ?.parentElement;
    expect(doneColumn?.contains(task)).toBe(true);
    expect(view.agent.setState).not.toHaveBeenCalled();
  } finally {
    view.unmount();
  }
});

describe("while the agent runs", () => {
  const before = {
    projectName: "Release board",
    projectDescription: "Saved description",
    users: [
      {
        id: 1,
        name: "Ada Lovelace",
        role: "Engineer",
        email: "ada@example.com",
        summary: "Writes the release notes.",
        image: "https://example.com/ada.png",
      },
    ],
    tasks: [
      {
        id: 1,
        name: "Write the notes",
        description: "",
        status: "todo",
        assignedTo: 1,
      },
      {
        id: 2,
        name: "Ship the release",
        description: "",
        status: "in-progress",
        assignedTo: 1,
      },
    ],
  };

  test("the board keeps its last settled state, then takes the final one", () => {
    const view = setup(before);
    try {
      // Mid-stream, the working-memory arguments are cut off: one task so far,
      // and a photo URL that stops partway.
      view.agent.isRunning = true;
      view.agent.state = {
        projectName: "Release board",
        users: [{ ...before.users[0], image: "https://ex" }],
        tasks: [before.tasks[0]],
      };
      view.rerender(<CopilotKitPage />);

      expect(within(view.container).getByText("Ship the release")).toBeTruthy();
      expect(
        within(view.container).getByText("Saved description"),
      ).toBeTruthy();
      const images = [...view.container.querySelectorAll("img")].map((img) =>
        img.getAttribute("src"),
      );
      expect(images).not.toContain("https://ex");
      expect(images).toContain("https://example.com/ada.png");

      // The run ends with the agent's final state, which the board now shows.
      view.agent.isRunning = false;
      view.agent.state = {
        ...before,
        tasks: [{ ...before.tasks[1], status: "done" }],
      };
      view.rerender(<CopilotKitPage />);

      expect(within(view.container).queryByText("Write the notes")).toBeNull();
      const [, inProgress, done] = boardColumns(view.container);
      expect(within(done).getByText("Ship the release")).toBeTruthy();
      expect(within(inProgress).queryByText("Ship the release")).toBeNull();
    } finally {
      view.unmount();
    }
  });
});

test("the board's columns follow its own width, so the docked chat can stack them", () => {
  const view = setup();
  try {
    const grid = boardColumns(view.container)[0].parentElement!;
    expect(grid.className).toContain("@min-[40rem]:grid-cols-3");
    expect(grid.parentElement?.className).toContain("@container");
  } finally {
    view.unmount();
  }
});
