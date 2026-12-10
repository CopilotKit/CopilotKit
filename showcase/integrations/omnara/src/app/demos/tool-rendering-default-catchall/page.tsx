"use client";

// Tool Rendering — DEFAULT CATCH-ALL variant (simplest).
//
// This cell is the simplest point in the three-way progression. The
// backend exposes a handful of mock tools (get_weather, search_flights,
// get_stock_price, roll_dice) and the frontend ONLY opts into
// CopilotKit's built-in default tool-call card — no per-tool renderers,
// no custom wildcard UI.
//
// `useDefaultRenderTool()` (called with no config) registers the built-
// in `DefaultToolCallRenderer` under the `*` wildcard. That renderer
// shows the tool name, a live status pill (Running → Done), and a
// collapsible "Arguments / Result" section that fills in as the call
// progresses. Without this hook the runtime has NO `*` renderer, so
// `useRenderToolCall` falls through to `null` and tool calls are
// invisible — the user only sees the assistant's final text summary.

import React from "react";
import {
  CopilotChat,
  useConfigureSuggestions,
  useDefaultRenderTool,
} from "@copilotkit/react-core/v2";
import { DemoSessionProvider } from "@/lib/demo-session-provider";
import { useFixturePreview } from "@/lib/fixture-preview";
import { fixtureSuggestions } from "@/lib/fixture-suggestions";
import { useSuggestions } from "./suggestions";

export default function ToolRenderingDefaultCatchallDemo() {
  return (
    <DemoSessionProvider agent="tool-rendering-default-catchall">
      <div className="flex justify-center items-center h-full w-full">
        <div className="h-full w-full max-w-4xl px-6">
          <ChatSuggestions />
          <Chat />
        </div>
      </div>
    </DemoSessionProvider>
  );
}

function Chat() {
  // @region[default-catchall-zero-config]
  // Opt in to CopilotKit's built-in default tool-call card. Called with
  // no config so the package-provided `DefaultToolCallRenderer` is used
  // as the wildcard renderer — this is the "out-of-the-box" UI the cell
  // is meant to showcase.
  useDefaultRenderTool();
  // @endregion[default-catchall-zero-config]

  return (
    <CopilotChat
      agentId="tool-rendering-default-catchall"
      className="h-full rounded-2xl"
    />
  );
}

function ChatSuggestions() {
  return useFixturePreview() ? <FixtureSuggestions /> : <DefaultSuggestions />;
}

function FixtureSuggestions() {
  useConfigureSuggestions({
    suggestions: fixtureSuggestions["tool-rendering-default-catchall"],
    available: "always",
  });
  return null;
}

function DefaultSuggestions() {
  useSuggestions();
  return null;
}
