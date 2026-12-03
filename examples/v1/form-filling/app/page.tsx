"use client";

import { useEffect, useState } from "react";
import {
  CopilotPopup,
  useAgentContext,
  useConfigureSuggestions,
} from "@copilotkit/react-core/v2";
import type { StaticSuggestionsConfig } from "@copilotkit/react-core/v2";
import { DemoHeader } from "@/components/DemoHeader";
import { IncidentReportForm } from "@/components/IncidentReportForm";
import {
  MessageViewWithRunError,
  RunErrorProvider,
} from "@/components/RunError";
import { retrieveUserInfo } from "@/lib/user-info";

/** Opening prompts, phrased the way a person would describe an incident. */
const openingSuggestions = {
  available: "before-first-message",
  suggestions: [
    {
      title: "I got a phishing email this morning",
      message: "I need to report a phishing email I got this morning.",
    },
    {
      title: "Someone signed in to my account",
      message:
        "Someone signed in to my work account from another country yesterday.",
    },
  ],
} satisfies StaticSuggestionsConfig;

/**
 * The width from which the page keeps the form clear of the open popup
 * (Tailwind's xl, matching `xl:pr-[436px]` below). Narrower, the popup would
 * cover the fields being filled, or the whole screen on a phone.
 */
const ROOM_FOR_CHAT = "(min-width: 1280px)";

export default function Home() {
  // Closed on the server and the first render, then opened after mount where
  // there is room for it, so the markup matches and phones start on the form.
  const [chatOpen, setChatOpen] = useState(false);
  useEffect(() => {
    if (window.matchMedia(ROOM_FOR_CHAT).matches) setChatOpen(true);
  }, []);

  useAgentContext({
    description: "The current user information",
    value: retrieveUserInfo(),
  });

  useConfigureSuggestions(openingSuggestions);

  return (
    <div className="relative z-10 flex min-h-dvh flex-col gap-2 p-2">
      <DemoHeader
        title="Form Filling Copilot"
        description="Describe an incident in the chat and the copilot fills in the report."
        sourceHref="https://github.com/CopilotKit/CopilotKit/tree/main/examples/v1/form-filling"
      />

      {/* While the popup is open on wide screens, keep the form clear of it. */}
      <main
        className={`flex flex-1 justify-center px-0 py-2 transition-[padding] duration-200 sm:py-6 ${
          chatOpen ? "xl:pr-[436px]" : ""
        }`}
      >
        <IncidentReportForm />
      </main>

      <RunErrorProvider agentId="default">
        <CopilotPopup
          open={chatOpen}
          onOpenChange={setChatOpen}
          messageView={MessageViewWithRunError}
          labels={{
            modalHeaderTitle: "Incident Report Assistant",
            welcomeMessageText:
              "Tell me what happened and I'll fill in the report for you.",
          }}
        />
      </RunErrorProvider>
    </div>
  );
}
