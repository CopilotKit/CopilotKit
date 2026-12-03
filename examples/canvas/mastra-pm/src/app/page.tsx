"use client";

import {
  useAgent,
  useConfigureSuggestions,
  useCopilotChatConfiguration,
  useFrontendTool,
  CopilotSidebar,
  CopilotChatConfigurationProvider,
} from "@copilotkit/react-core/v2";
import { useEffect, useState } from "react";
import { z } from "zod";
import { createInitialState, isEmptyState, readAgentState } from "@/lib/state";
import { DemoHeader } from "./components/DemoHeader";
import { ProjectContainer } from "./components/ProjectContainer";
import {
  MessageViewWithRunError,
  RunErrorProvider,
} from "./components/RunError";
import { PaletteIcon, ToolCallRow } from "./components/ToolCallRow";
import type { ToolCallRowState } from "./components/ToolCallRow";
import {
  toolFailureReason,
  toolOutcome,
  useAgentIsRunning,
} from "./components/tool-outcome";

const THEME_LABELS: Record<ToolCallRowState, string> = {
  running: "Changing the theme…",
  unfinished: "Theme change did not finish",
  stopped: "Theme change stopped",
  failed: "Couldn't change the theme",
  done: "Changed the theme to",
};

/**
 * The setThemeColor row. It reads how the call ended from the result, since a
 * stopped or broken run also closes the call, and spins only while the
 * handler or the agent runs: if the browser's stream breaks, no result comes.
 */
function ThemeChangeRow({
  status,
  color,
  result,
}: {
  status: string;
  color: string | undefined;
  result: string | undefined;
}) {
  const agentRunning = useAgentIsRunning("default");
  const outcome = toolOutcome(result);
  const state: ToolCallRowState =
    outcome === "pending"
      ? status === "executing" || agentRunning
        ? "running"
        : "unfinished"
      : outcome;

  const swatch = color ? (
    <>
      <span
        aria-hidden="true"
        className="size-3 shrink-0 rounded-full border border-[var(--ck-border-container)]"
        style={{ backgroundColor: color }}
      />
      <span className="font-mono text-xs">{color}</span>
    </>
  ) : undefined;
  const detail =
    state === "failed"
      ? toolFailureReason(result)
      : state === "stopped"
        ? undefined
        : swatch;

  return (
    <ToolCallRow
      icon={<PaletteIcon />}
      state={state}
      label={THEME_LABELS[state]}
      detail={detail}
    />
  );
}

/**
 * The width from which the board keeps three columns beside the open chat:
 * 1024px less the sidebar's 340px leaves about 670px, above the 40rem at which
 * KanbanBoard stacks its columns.
 */
const ROOM_FOR_CHAT = "(min-width: 1024px)";

/** Share one agent and conversation between the project board and chat. */
export default function CopilotKitPage() {
  return (
    <RunErrorProvider agentId="default">
      <CopilotChatConfigurationProvider
        agentId="default"
        isModalDefaultOpen={false}
      >
        <ProjectManager />
      </CopilotChatConfigurationProvider>
    </RunErrorProvider>
  );
}

/** Render the board from validated agent state and register its browser tools. */
function ProjectManager() {
  // Null until the agent picks a colour; the board stays neutral until then.
  const [themeColor, setThemeColor] = useState<string | null>(null);
  const { agent } = useAgent();
  const setModalOpen = useCopilotChatConfiguration()?.setModalOpen;

  // While a run streams, agent.state is rebuilt from the partial arguments of
  // the agent's working-memory update, so tasks drop out and avatar URLs are
  // cut short until the arguments finish. Keep showing the state from before
  // the run, and take the agent's state again once the run ends.
  const [settledState, setSettledState] = useState<unknown>(agent.state);
  if (!agent.isRunning && settledState !== agent.state) {
    setSettledState(agent.state);
  }
  const state = readAgentState(settledState);

  useEffect(() => {
    if (isEmptyState(agent.state)) agent.setState(createInitialState());
  }, [agent]);

  // Dock the chat beside the board where the board keeps its three columns
  // next to it; narrower, it would cover or squeeze the board, so it waits
  // behind its button there.
  useEffect(() => {
    if (setModalOpen && window.matchMedia(ROOM_FOR_CHAT).matches) {
      setModalOpen(true);
    }
  }, [setModalOpen]);

  useConfigureSuggestions({
    consumerAgentId: "default",
    available: "before-first-message",
    suggestions: [
      {
        title: "Add a task to fix the login bug",
        message:
          "Add a task to fix the login bug and assign it to the first team member.",
      },
      {
        title: "Plan a mobile app launch",
        message: "Plan the launch of our mobile app and split it into tasks.",
      },
      {
        title: "Make the board green",
        message: "Change the board's theme color to green.",
      },
    ],
  });

  useFrontendTool({
    name: "setThemeColor",
    agentId: "default",
    description: "Change the project board's theme color.",
    parameters: z.object({
      themeColor: z
        .string()
        .regex(/^#[0-9a-fA-F]{6}$/)
        .describe("A six-digit CSS hex color, such as #008000"),
    }),
    handler: async ({ themeColor: nextColor }) => {
      setThemeColor(nextColor);
      return `Changed the theme to ${nextColor}`;
    },
    render: ({ status, args, result }) => (
      <ThemeChangeRow status={status} color={args.themeColor} result={result} />
    ),
  });

  // The colour tints the board's columns and the project tile (see
  // columnTint). The v2 chat reads no theme variable, so it stays neutral.
  return (
    <main className="relative z-10 flex min-h-dvh flex-col gap-2 p-2 md:h-dvh">
      <DemoHeader
        title="Project Manager"
        description="Ask for work to be planned. The agent adds, assigns and moves tasks on the board."
        sourceHref="https://github.com/CopilotKit/CopilotKit/tree/main/examples/canvas/mastra-pm"
      />
      <ProjectContainer state={state} themeColor={themeColor} />
      <CopilotSidebar
        defaultOpen={false}
        width="clamp(340px, 30vw, 440px)"
        messageView={MessageViewWithRunError}
        labels={{
          modalHeaderTitle: "Project Assistant",
          welcomeMessageText:
            "What are we working on? I can plan work, add tasks, assign people and move tasks along the board.",
          chatInputPlaceholder: "Plan or move a task…",
        }}
      />
    </main>
  );
}
