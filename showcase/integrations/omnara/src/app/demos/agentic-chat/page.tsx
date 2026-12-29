"use client";

import React from "react";
import {
  CopilotChat,
  useConfigureSuggestions,
} from "@copilotkit/react-core/v2";
import { DemoSessionProvider } from "@/lib/demo-session-provider";
import { useFixturePreview } from "@/lib/fixture-preview";
import { fixtureSuggestions } from "@/lib/fixture-suggestions";
import { useAgenticChatSuggestions } from "./suggestions";

export default function AgenticChatDemo() {
  return (
    // @region[provider-setup]
    <DemoSessionProvider agent="agentic_chat">
      <ChatSuggestions />
      <Chat />
    </DemoSessionProvider>
    // @endregion[provider-setup]
  );
}

// @region[chat-component]
function Chat() {
  // @region[render-chat]
  return (
    <div className="h-full px-6">
      <CopilotChat agentId="agentic_chat" />
    </div>
  );
  // @endregion[render-chat]
}
// @endregion[chat-component]

function ChatSuggestions() {
  return useFixturePreview() ? <FixtureSuggestions /> : <DefaultSuggestions />;
}

function FixtureSuggestions() {
  useConfigureSuggestions({
    suggestions: fixtureSuggestions["agentic-chat"],
    available: "always",
  });
  return null;
}

function DefaultSuggestions() {
  useAgenticChatSuggestions();
  return null;
}
