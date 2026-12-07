import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import {
  getIntelligenceRunHistory,
  mergeIntelligenceRunHistoryMessages,
} from "@copilotkit/core";
import type { Message } from "@ag-ui/client";
import { useCopilotKit } from "../context";
import { useAgent } from "./use-agent";

const emptyMessages: readonly Message[] = [];
const noSubscription = () => () => {};
const noSnapshot = () => null;

/** Open one saved thread for a custom view. The returned agent can start and resume runs. */
export function useAgentRunHistory({
  threadId,
  agentId = "default",
}: {
  threadId: string;
  agentId?: string;
}) {
  const { copilotkit } = useCopilotKit();
  const instance = useId();
  const localId = `history-${instance}-${threadId}`;
  const { agent, isReady } = useAgent({
    agentId: localId,
    runtimeAgentId: agentId,
    threadId,
  });
  const ready = isReady && agent.agentId === localId;
  const history = ready ? getIntelligenceRunHistory(agent) : undefined;
  const snapshot = useSyncExternalStore(
    history?.subscribe ?? noSubscription,
    history?.getSnapshot ?? noSnapshot,
    noSnapshot,
  );
  const [failure, setFailure] = useState<{
    agent: typeof agent;
    error: Error;
  } | null>(null);

  useEffect(() => {
    if (!ready) return;
    let active = true;
    // Wait one microtask so StrictMode can discard its rehearsal mount.
    Promise.resolve()
      .then(async () => {
        if (active)
          await copilotkit.connectAgent({
            agent,
            intelligenceRunHistory: "paged",
          });
      })
      .catch((cause: unknown) => {
        if (active)
          setFailure({
            agent,
            error: cause instanceof Error ? cause : new Error(String(cause)),
          });
      });
    return () => {
      active = false;
      // A view disconnects from a running agent without stopping the server run.
      agent.detachActiveRun().catch(() => {});
    };
  }, [agent, copilotkit, ready]);

  const earlier = snapshot?.olderMessages ?? emptyMessages;
  const current = ready ? agent.messages : emptyMessages;
  const messages = useMemo(
    () => mergeIntelligenceRunHistoryMessages(earlier, current),
    [earlier, current],
  );
  const loadOlder = useCallback(async () => {
    // The controller publishes a retryable failure in olderError.
    await history?.loadOlder().catch(() => {});
  }, [history]);
  return {
    agent,
    isReady: ready,
    messages,
    loadOlder,
    negotiated: snapshot?.negotiated ?? false,
    hasOlder: snapshot?.hasOlder ?? false,
    loadingOlder: snapshot?.loadingOlder ?? false,
    olderError: snapshot?.olderError ?? null,
    connectionError: failure?.agent === agent ? failure.error : null,
  };
}
