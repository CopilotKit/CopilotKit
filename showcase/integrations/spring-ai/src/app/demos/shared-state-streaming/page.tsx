"use client";

import React, { useEffect } from "react";
import {
  CopilotKit,
  useAgent,
  UseAgentUpdate,
} from "@copilotkit/react-core/v2";

import { DemoLayout } from "./demo-layout";
import { useSharedStateStreamingSuggestions } from "./suggestions";

interface StreamingAgentState {
  document?: string;
  // In-progress draft streamed by the Spring backend while write_document
  // runs. Not committed: the final snapshot replaces it with `document`.
  documentDraft?: string;
}

export default function SharedStateStreamingDemo() {
  return (
    <CopilotKit runtimeUrl="/api/copilotkit" agent="shared-state-streaming">
      <DemoContent />
    </CopilotKit>
  );
}

function DemoContent() {
  // @region[frontend-use-coagent-state]
  // Subscribe to BOTH state changes and run-status changes. The former
  // drives the per-token document rerender; the latter toggles the
  // "LIVE" badge when the agent starts / stops.
  const { agent } = useAgent({
    agentId: "shared-state-streaming",
    updates: [UseAgentUpdate.OnStateChanged, UseAgentUpdate.OnRunStatusChanged],
  });
  // @endregion[frontend-use-coagent-state]

  useSharedStateStreamingSuggestions();

  const agentState = agent.state as StreamingAgentState | undefined;
  const isRunning = agent.isRunning;
  const draft = agentState?.documentDraft;
  // Show the draft only while the run is live; otherwise show the committed
  // document. A draft left behind by a lost connection is never displayed.
  const document =
    (isRunning && draft !== undefined ? draft : agentState?.document) ?? "";

  // When no run is active, drop a leftover draft (for example after the
  // connection dropped before the final snapshot), so the next turn does not
  // send it back as state.
  useEffect(() => {
    if (!isRunning && agentState && agentState.documentDraft !== undefined) {
      const { documentDraft: _dropped, ...committed } = agentState;
      agent.setState(committed);
    }
  }, [agent, agentState, isRunning]);

  return <DemoLayout document={document} isStreaming={isRunning} />;
}
