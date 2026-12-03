"use client";

import {
  CopilotSidebar,
  useAgentContext,
  useConfigureSuggestions,
} from "@copilotkit/react-core/v2";
import { Dashboard } from "../components/Dashboard";
import { DemoHeader } from "../components/DemoHeader";
import { CustomAssistantMessage } from "../components/AssistantMessage";
import { Suspense, useEffect, useState } from "react";
import { startCurrentTimeUpdates } from "../lib/current-time.mjs";
import {
  RunErrorProvider,
  messageViewWithRunError,
} from "../components/RunError";

// The dashboard's assistant bubbles, plus the failed-run notice.
const DashboardMessageView = messageViewWithRunError({
  assistantMessage: CustomAssistantMessage,
});

function CurrentTimeContext() {
  const [currentTime, setCurrentTime] = useState(() =>
    new Date().toLocaleTimeString(),
  );

  useEffect(
    () =>
      startCurrentTimeUpdates(() => {
        setCurrentTime(new Date().toLocaleTimeString());
      }),
    [],
  );

  useAgentContext({
    description: "Current time",
    value: currentTime,
  });

  return null;
}

function ChatSuggestions() {
  useConfigureSuggestions({
    available: "before-first-message",
    suggestions: [
      {
        title: "Which month had the highest revenue?",
        message: "Which month had the highest revenue?",
      },
      {
        title: "What's our best-selling product?",
        message: "What's our best-selling product?",
      },
      {
        title: "Which age group spends the most?",
        message: "Which age group spends the most?",
      },
    ],
  });

  return null;
}

/**
 * The width from which the dashboard still reads well beside the docked
 * sidebar (480px): about 780px are left, enough for the metric tiles and the
 * half-width charts. Narrower, the sidebar would squeeze the dashboard to a
 * strip, or cover the screen on a phone.
 */
const ROOM_FOR_SIDEBAR = "(min-width: 1280px)";

/**
 * The assistant, with its own open state so opening or closing it doesn't
 * re-render the dashboard.
 */
function DataAssistant() {
  // Closed on the server and the first render, then opened after mount where
  // there is room for it, so the markup matches and phones start on the data.
  const [chatOpen, setChatOpen] = useState(false);
  useEffect(() => {
    if (window.matchMedia(ROOM_FOR_SIDEBAR).matches) setChatOpen(true);
  }, []);

  return (
    <RunErrorProvider agentId="default">
      <CopilotSidebar
        open={chatOpen}
        onOpenChange={setChatOpen}
        messageView={DashboardMessageView}
        labels={{
          modalHeaderTitle: "Data Assistant",
          welcomeMessageText: "Ask me anything about this dashboard.",
          chatInputPlaceholder: "Ask about your data…",
        }}
      />
    </RunErrorProvider>
  );
}

function HomeContent() {
  return (
    <div className="relative z-10 flex min-h-screen flex-col gap-2 p-2">
      <CurrentTimeContext />
      <ChatSuggestions />
      <DemoHeader
        title="Chat with your data"
        description="Ask the assistant about revenue, products and customers."
        sourceHref="https://github.com/CopilotKit/CopilotKit/tree/main/examples/v1/chat-with-your-data"
      />
      <main className="w-full flex-grow">
        <Dashboard />
      </main>
      <DataAssistant />
    </div>
  );
}

export default function Home() {
  return (
    <Suspense
      fallback={
        <div
          className="relative z-10 flex min-h-screen items-center justify-center"
          role="status"
          aria-live="polite"
        >
          <div
            className="h-10 w-10 animate-spin rounded-full border-2 border-[var(--ck-grey-600)] border-t-[var(--ck-text-primary)]"
            aria-hidden="true"
          />
          <span className="sr-only">Loading dashboard...</span>
        </div>
      }
    >
      <HomeContent />
    </Suspense>
  );
}
