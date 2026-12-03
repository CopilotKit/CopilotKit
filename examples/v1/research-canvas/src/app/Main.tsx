import { initialSuggestions } from "@/lib/initial-suggestions";
import { ResearchCanvas } from "@/components/ResearchCanvas";
import { Progress } from "@/components/Progress";
import { DemoHeader } from "@/components/DemoHeader";
import { ModelSelector } from "@/components/ModelSelector";
import { useResearchToolRows } from "@/components/ToolRows";
import {
  MessageViewWithRunError,
  RunErrorProvider,
} from "@/components/RunError";
import { useModelSelectorContext } from "@/lib/model-selector-provider";
import type { AgentState } from "@/lib/types";
import {
  CopilotChat,
  useAgent,
  useConfigureSuggestions,
} from "@copilotkit/react-core/v2";
import { useEffect } from "react";

function normalizeAgentState(value: unknown, model: string): AgentState {
  const state =
    value !== null && typeof value === "object"
      ? (value as Partial<AgentState>)
      : {};

  return {
    model: state.model ?? model,
    research_question: state.research_question ?? "",
    resources: state.resources ?? [],
    report: state.report ?? "",
    logs: state.logs ?? [],
  };
}

export default function Main() {
  const { model, agent } = useModelSelectorContext();
  const { agent: researchAgent, isReady } = useAgent({
    agentId: agent,
  });
  const state = normalizeAgentState(researchAgent.state, model);

  useEffect(() => {
    if (!isReady) {
      return;
    }

    researchAgent.setState(normalizeAgentState(researchAgent.state, model));
  }, [isReady, model, researchAgent]);

  useEffect(() => {
    if (!isReady) {
      return;
    }

    const subscription = researchAgent.subscribe({
      onRunInitialized: ({ state: runState }) => ({
        state: {
          ...normalizeAgentState(runState, model),
          logs: [],
        },
      }),
    });

    return () => subscription.unsubscribe();
  }, [isReady, model, researchAgent]);

  useConfigureSuggestions({ ...initialSuggestions, consumerAgentId: agent });
  useResearchToolRows(agent);

  // From lg up, canvas and chat share one screen and each scrolls on its own.
  // Below lg the page scrolls instead: the chat comes first at most of the
  // screen height, and the canvas follows at its natural height, so the draft
  // is never trapped in a small inner scroll area.
  return (
    <div className="relative z-10 flex min-h-dvh flex-col gap-2 p-2 lg:h-dvh">
      <DemoHeader
        title="Research Canvas"
        description="Ask a question; the agent finds sources and drafts the report with you."
        sourceHref="https://github.com/CopilotKit/CopilotKit/tree/main/examples/v1/research-canvas"
      >
        <ModelSelector />
      </DemoHeader>

      <div className="flex flex-col gap-2 lg:min-h-0 lg:flex-1 lg:flex-row">
        <main className="ck-glass lg:min-h-0 lg:flex-1 lg:basis-auto lg:overflow-hidden">
          <ResearchCanvas />
        </main>
        <aside
          aria-label="Research assistant"
          className="ck-glass ck-chat-embedded flex h-[72dvh] min-h-[420px] flex-col overflow-hidden max-lg:order-first lg:h-auto lg:min-h-0 lg:w-[440px] lg:flex-none"
        >
          {researchAgent.isRunning && state.logs.length > 0 && (
            <div className="max-h-[40%] shrink-0 overflow-y-auto border-b-2 border-[var(--ck-border-default)] p-4">
              <Progress logs={state.logs} />
            </div>
          )}
          <RunErrorProvider agentId={agent}>
            <CopilotChat
              agentId={agent}
              className="min-h-0 flex-1"
              messageView={MessageViewWithRunError}
              labels={{
                welcomeMessageText: "What do you want to research?",
              }}
            />
          </RunErrorProvider>
        </aside>
      </div>
    </div>
  );
}
