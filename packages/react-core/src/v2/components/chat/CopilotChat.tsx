import { useAgent } from "../../hooks/use-agent";
import { useAttachments } from "../../hooks/use-attachments";
import { useSuggestions } from "../../hooks/use-suggestions";
import type { CopilotChatViewProps } from "./CopilotChatView";
import { CopilotChatView } from "./CopilotChatView";
import type { CopilotChatInputMode } from "./CopilotChatInput";
import type {
  CopilotChatLabels,
  CopilotChatTimestampFormatter,
} from "../../providers/CopilotChatConfigurationProvider";
import {
  CopilotChatConfigurationProvider,
  useCopilotChatConfiguration,
} from "../../providers/CopilotChatConfigurationProvider";
import {
  createAttachmentContent,
  DEFAULT_AGENT_ID,
  randomUUID,
  TranscriptionErrorCode,
} from "@copilotkit/shared";
import type { AttachmentsConfig, InputContent } from "@copilotkit/shared";
import type { Suggestion } from "@copilotkit/core";
import {
  messagesWithTimestamps,
  readMessageTimestamp,
  pruneRememberedMessageTimestamps,
  recordMessageTimestamps,
  rememberPendingMessageTimestamp,
  withMessageTimestamp,
} from "../../lib/message-timestamp";
import {
  CopilotKitCoreErrorCode,
  CopilotKitCoreRuntimeConnectionStatus,
  isRunCompletionAware,
  ɵcreateThreadStore,
  ɵisHttpAgent,
} from "@copilotkit/core";
import type { ɵThreadRuntimeContext, ɵThreadStore } from "@copilotkit/core";
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  useCopilotKit,
  useDefaultAgentId,
  useLicenseContext,
} from "../../context";
import { InlineFeatureWarning } from "../../components/license-warning-banner";
import type { AbstractAgent, UserMessage } from "@ag-ui/client";
import type { SlotValue } from "../../lib/slots";
import { renderSlot, useShallowStableRef } from "../../lib/slots";
import {
  transcribeAudio,
  TranscriptionError,
} from "../../lib/transcription-client";
import { LastUserMessageContext } from "./last-user-message-context";
import type { LastUserMessageState } from "./last-user-message-context";
import { useInspectorThreadOverride } from "../../providers/use-inspector-thread-override";
import { GenerativeUIChatSlotContext } from "../../generative-ui/chat";
import type { GenerativeUIChatSurfaceProps } from "../../generative-ui/chat";
import {
  CopilotKitInspectorContextProvider,
  useCopilotKitInspector,
} from "../CopilotKitInspectorContext";

export type CopilotChatProps = Omit<
  CopilotChatViewProps,
  | "messages"
  | "isRunning"
  | "queuedMessages"
  | "suggestions"
  | "suggestionLoadingIndexes"
  | "onSelectSuggestion"
  // Attachment state props — managed internally based on `attachments` config
  | "attachments"
  | "onRemoveAttachment"
  | "onAddFile"
  | "dragOver"
  | "onDragOver"
  | "onDragLeave"
  | "onDrop"
  // Redeclared below, deprecated: the chat sets it from its own state
  | "inputMode"
> & {
  /**
   * @deprecated Has no effect. `CopilotChat` sets the input mode from its own
   * transcription state. To set it yourself, render `CopilotChatView` and pass
   * `inputMode` there.
   */
  inputMode?: CopilotChatViewProps["inputMode"];
  agentId?: string;
  threadId?: string;
  labels?: Partial<CopilotChatLabels>;
  /**
   * Enable Inspector message shortcuts for this chat (enabled by default).
   * An explicit CopilotKit provider enableInspector value takes priority.
   * Shortcuts only appear in local development while Inspector is visible.
   */
  inspectorTools?: boolean;
  /** Accepts a className, partial props, or any component with CopilotChatView props — static namespace members are not required. */
  chatView?: SlotValue<React.ComponentType<CopilotChatViewProps>>;
  isModalDefaultOpen?: boolean;
  /** Enable multimodal file attachments (images, audio, video, documents). */
  attachments?: AttachmentsConfig;
  /**
   * Error handler scoped to this chat's agent. Fires in addition to the
   * provider-level onError (does not suppress it). Receives only errors
   * whose context.agentId matches this chat's agent.
   */
  onError?: (event: {
    error: Error;
    code: CopilotKitCoreErrorCode;
    context: Record<string, any>;
  }) => void | Promise<void>;
  /**
   * Throttle interval (in milliseconds) for re-renders triggered by message
   * change notifications. Overrides the provider-level `defaultThrottleMs`
   * for this chat instance. Forwarded to the internal `useAgent()` hook,
   * which resolves the effective throttle value.
   *
   * @default undefined — inherits from provider `defaultThrottleMs`;
   * if that is also unset, re-renders are unthrottled. Note: passing
   * `throttleMs={0}` explicitly disables throttling for this instance
   * even when the provider specifies a non-zero `defaultThrottleMs`.
   */
  throttleMs?: number;
  /**
   * Show each user and assistant message's time in the default layout.
   * Off by default. A message with no timestamp renders nothing.
   *
   * The chat records `metadata.timestamp` (Unix epoch milliseconds) when the
   * user sends a message and when an assistant text message starts, including
   * when this is off, so turning it on later can still show those times.
   * Restored messages keep a time only when their saved data already has one.
   *
   * @default false
   */
  showTimestamps?: boolean;
  /**
   * Formats the visible timestamp. The `<time dateTime>` value stays ISO-8601.
   * Defaults to the locale hour and minute.
   */
  formatTimestamp?: CopilotChatTimestampFormatter;
  /**
   * Experimental. Wrapper for generative UI surfaces rendered in this chat.
   * Receives `{ surfaceId, isStreaming, error, children }`.
   */
  generativeUISurface?: React.ComponentType<GenerativeUIChatSurfaceProps>;
};
/** The id of the last user message, for scroll pinning. */
function lastUserMessageIdOf(
  messages: ReadonlyArray<{ id: string; role: string }>,
): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") return messages[i].id;
  }
  return null;
}

/**
 * The in-flight run a new send must wait for, if the agent is running and
 * exposes its completion (see `waitForActiveRunToSettle`).
 */
function getActiveRunCompletion(
  agent: AbstractAgent,
): Promise<void> | undefined {
  if (!agent.isRunning) return undefined;
  // Widen to `unknown` before the guard: narrowing `AbstractAgent` directly
  // would intersect with its PRIVATE `activeRunCompletionPromise` declaration
  // and collapse the narrowed type to `never`.
  const maybeAware: unknown = agent;
  return isRunCompletionAware(maybeAware)
    ? maybeAware.activeRunCompletionPromise
    : undefined;
}
export function CopilotChat({
  agentId,
  threadId,
  labels,
  inspectorTools,
  chatView,
  isModalDefaultOpen,
  attachments: attachmentsConfig,
  onError,
  throttleMs,
  generativeUISurface,
  showTimestamps,
  formatTimestamp,
  ...props
}: CopilotChatProps) {
  // Check for existing configuration provider
  const existingConfig = useCopilotChatConfiguration();
  const inspector = useCopilotKitInspector();
  const inspectorContextValue = useMemo(
    () => ({
      ...inspector,
      isInspectorEnabled:
        inspector.isInspectorEnabled &&
        (inspector.providerEnableInspector ?? inspectorTools ?? true),
    }),
    [inspector, inspectorTools],
  );

  // Apply priority: props > existing config > defaults
  const providerAgentId = useDefaultAgentId();
  const resolvedAgentId =
    agentId ?? existingConfig?.agentId ?? providerAgentId ?? DEFAULT_AGENT_ID;
  const providedThreadId = threadId ?? existingConfig?.threadId;
  const baseThreadId = useMemo(
    () => providedThreadId ?? randomUUID(),
    [providedThreadId],
  );
  // "Explicit" means a caller actually picked this thread — via the
  // `threadId` prop on CopilotChat or a wrapping provider that marked its
  // threadId as caller-chosen. An auto-minted UUID leaking down through a
  // CopilotChatConfigurationProvider (e.g. from the v1 CopilotKit →
  // ThreadsProvider chain) does NOT count; treating it as explicit is
  // what made /connect fire against 404s and the welcome screen stay
  // hidden for fresh empty chats.
  const baseHasExplicitThreadId =
    !!threadId || !!existingConfig?.hasExplicitThreadId;
  const { inspectorThreadId, inspectorRequestId, failInspectorOverride } =
    useInspectorThreadOverride({
      agentId: resolvedAgentId,
      baseThreadId,
    });
  const resolvedThreadId = inspectorThreadId ?? baseThreadId;
  const hasExplicitThreadId =
    inspectorThreadId !== null || baseHasExplicitThreadId;

  const { agent, isReady } = useAgent({
    agentId: resolvedAgentId,
    throttleMs,
  });
  const { copilotkit } = useCopilotKit();
  const { suggestions: autoSuggestions } = useSuggestions({
    agentId: resolvedAgentId,
  });

  const { checkFeature } = useLicenseContext();
  const isChatLicensed = checkFeature("chat");

  useEffect(() => {
    if (!isChatLicensed) {
      console.warn(
        '[CopilotKit] Warning: "chat" feature is not licensed. Visit copilotkit.ai/pricing',
      );
    }
  }, [isChatLicensed]);

  // onError subscription — forward core errors scoped to this chat's agent
  const onErrorRef = useRef(onError);
  useEffect(() => {
    onErrorRef.current = onError;
  }, [onError]);

  useEffect(() => {
    if (!onErrorRef.current) return;

    const subscription = copilotkit.subscribe({
      onError: (event) => {
        // Only forward errors that match this chat's agent
        if (
          event.context?.agentId === resolvedAgentId ||
          !event.context?.agentId
        ) {
          onErrorRef.current?.({
            error: event.error,
            code: event.code,
            context: event.context,
          });
        }
      },
    });

    return () => {
      subscription.unsubscribe();
    };
  }, [copilotkit, resolvedAgentId]);

  // Transcription state
  const [transcribeMode, setTranscribeMode] =
    useState<CopilotChatInputMode>("input");
  const [inputValue, setInputValue] = useState("");
  // Messages accepted from the composer but not yet dispatched because the
  // send has to wait (behind an earlier submission, e.g. one paused on a
  // confirmation card, or on an in-flight run). Shown so the cleared
  // composer never looks like data loss; a send that dispatches at once is
  // never queued.
  const [queuedMessages, setQueuedMessages] = useState<UserMessage[]>([]);

  // The message to pin and a nonce that increments each time a new one
  // appears: a sent user message, or a queued one when it is accepted (it
  // renders below the run it waits on, which can leave it offscreen). The id
  // only changes with the nonce, so it always names the message whose arrival
  // bumped it. A queued message keeps its id when dispatched, so the send
  // pins it again; one dropped without being sent pins nothing.
  // Using useState ensures the context value propagates correctly on the
  // render that follows the state update (approach b from the design doc).
  const [lastUserMessageState, setLastUserMessageState] =
    useState<LastUserMessageState>(() => ({
      id: lastUserMessageIdOf(agent.messages),
      sendNonce: 0,
    }));
  const pinMessage = useCallback((id: string) => {
    setLastUserMessageState((pin) => ({ id, sendNonce: pin.sendNonce + 1 }));
  }, []);
  // The last user message in the list that a pin already accounts for: the
  // effect below pins a new last user message unless this already names it.
  // Seeded with the current value so restoring a thread with existing
  // messages does not count as a new send.
  const pinnedUserMessageIdRef = useRef(lastUserMessageState.id);
  // A send the chat makes is pinned here, not by the effect that watches the
  // messages, so pins keep the order of events: a message queued in the same
  // render batch as this send must not take the pin after it.
  const sendUserMessage = useCallback(
    (message: UserMessage) => {
      pinnedUserMessageIdRef.current = message.id;
      pinMessage(message.id);
      agent.addMessage(message);
    },
    [agent, pinMessage],
  );
  const [transcriptionError, setTranscriptionError] = useState<string | null>(
    null,
  );
  const [isTranscribing, setIsTranscribing] = useState(false);

  // Attachments
  const {
    attachments: selectedAttachments,
    enabled: attachmentsEnabled,
    dragOver,
    fileInputRef,
    containerRef: chatContainerRef,
    handleFileUpload,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    removeAttachment,
    consumeAttachments,
  } = useAttachments({ config: attachmentsConfig });

  // onSubmitInput awaits an in-flight run before sending the new message, so
  // it must re-check the "uploading" guard against FRESH state AFTER the await
  // — the closure-captured `selectedAttachments` is stale across the await
  // (an upload can start during the wait).
  const selectedAttachmentsRef = useRef(selectedAttachments);
  useEffect(() => {
    selectedAttachmentsRef.current = selectedAttachments;
  }, [selectedAttachments]);

  // Check if transcription is enabled
  const isTranscriptionEnabled = copilotkit.audioFileTranscriptionEnabled;

  // Check if browser supports MediaRecorder
  const isMediaRecorderSupported =
    typeof window !== "undefined" && typeof MediaRecorder !== "undefined";

  const {
    messageView: providedMessageView,
    suggestionView: providedSuggestionView,
    onStop: providedStopHandler,
    ...restProps
  } = props;

  // Tracks the last threadId for which connectAgent has completed (success or
  // failure). When the user supplies a threadId, we're in "resume existing
  // thread" mode — the welcome screen should be suppressed until the connect
  // resolves, otherwise switching threads flashes the welcome screen while the
  // new thread's messages are still en route.
  const [lastConnectedThreadId, setLastConnectedThreadId] = useState<
    string | null
  >(null);
  const isConnecting =
    hasExplicitThreadId && lastConnectedThreadId !== resolvedThreadId;
  const activeConnectCountRef = useRef(0);
  const pendingConnectionsRef = useRef(new Map<AbstractAgent, Promise<void>>());
  const failedConnectionsRef = useRef(new WeakSet<AbstractAgent>());
  const submissionQueueRef = useRef(Promise.resolve());
  // True while a submission on the current queue has not settled. A new send
  // waits behind it (say, one whose run is paused on a confirmation card,
  // where the agent itself is no longer running).
  const submissionQueueBusyRef = useRef(false);
  const trackConnection = useCallback(
    (connectingAgent: AbstractAgent, connect: () => Promise<void>) => {
      const selection = previousThreadRef.current;
      const connectingThreadId = connectingAgent.threadId;
      let failed = false;
      const subscription = copilotkit.subscribe({
        onError: (event) => {
          if (
            selection?.active &&
            previousThreadRef.current === selection &&
            event.context?.agentId === connectingAgent.agentId &&
            (!event.context.threadId ||
              event.context.threadId === connectingThreadId) &&
            (event.code === CopilotKitCoreErrorCode.AGENT_CONNECT_FAILED ||
              event.code === CopilotKitCoreErrorCode.AGENT_RUN_FAILED_EVENT)
          ) {
            failed = true;
          }
        },
      });
      const pending = connect()
        .catch((error) => {
          failed = true;
          console.error("CopilotChat: connection failed", error);
        })
        .finally(() => {
          subscription.unsubscribe();
          if (pendingConnectionsRef.current.get(connectingAgent) === pending) {
            pendingConnectionsRef.current.delete(connectingAgent);
            if (selection?.active && previousThreadRef.current === selection) {
              if (failed) failedConnectionsRef.current.add(connectingAgent);
              else failedConnectionsRef.current.delete(connectingAgent);
            }
          }
        });
      pendingConnectionsRef.current.set(connectingAgent, pending);
    },
    [copilotkit],
  );
  const pendingRunActivityReconnectRef = useRef(false);
  const runActivityReconnectGenerationRef = useRef(0);
  const activeLocalRunIdsRef = useRef<Set<string>>(new Set());
  // In-flight runs this client started on the agent by any path (the input,
  // `copilotkit.runAgent`, a frontend-tool follow-up). Kept apart from
  // `activeLocalRunIdsRef`, whose pinned ids span a whole follow-up chain.
  const observedLocalRunIdsRef = useRef<Set<string>>(new Set());
  const recentlyLocalRunIdsRef = useRef<
    Map<string, ReturnType<typeof setTimeout>>
  >(new Map());
  const activeWakeRunIdsRef = useRef<Set<string>>(new Set());
  const recentlyWakeRunIdsRef = useRef<
    Map<string, ReturnType<typeof setTimeout>>
  >(new Map());
  const pendingWakeRunIdRef = useRef<string | undefined>(undefined);
  const startRunActivityReconnectRef = useRef<
    ((generation: number) => void) | null
  >(null);
  const runtimeStatus =
    copilotkit.runtimeConnectionStatus ===
    CopilotKitCoreRuntimeConnectionStatus.Connected
      ? "Connected"
      : copilotkit.runtimeConnectionStatus;
  const hasNativeIntelligenceRunActivity =
    hasExplicitThreadId &&
    runtimeStatus === "Connected" &&
    !!copilotkit.intelligence?.wsUrl &&
    copilotkit.threadEndpoints?.realtimeMetadata === true;
  const [standaloneRunActivityStore] = useState<ɵThreadStore>(() =>
    ɵcreateThreadStore({
      fetch: copilotkit.ɵruntimeFetch,
    }),
  );

  // Tracks the threadId the connect effect last ran for, so it can tell a real
  // thread SWITCH from an incidental re-render (agent identity change, etc.).
  const previousThreadRef = useRef<{
    threadId: string;
    inspectorRequestId: string | null;
    agent: AbstractAgent;
    clearDiscardedBaseline?: () => void;
    active: boolean;
  } | null>(null);
  const detachPromisesRef = useRef(new WeakMap<AbstractAgent, Promise<void>>());
  // Agent clones can share cursors. Finish every old reset before connecting again.
  const pendingTeardownRef = useRef(Promise.resolve());

  // Latest explicitness, readable from an async connect that may resolve after
  // the user has already switched threads (see the stale-connect guard below).
  const hasExplicitThreadIdRef = useRef(hasExplicitThreadId);
  hasExplicitThreadIdRef.current = hasExplicitThreadId;

  const rememberRecentlyLocalRunId = useCallback((runId: string) => {
    const existingTimeout = recentlyLocalRunIdsRef.current.get(runId);
    if (existingTimeout) {
      clearTimeout(existingTimeout);
    }

    const timeout = setTimeout(() => {
      recentlyLocalRunIdsRef.current.delete(runId);
    }, 30_000);
    recentlyLocalRunIdsRef.current.set(runId, timeout);
  }, []);

  const rememberRecentlyWakeRunId = useCallback((runId: string) => {
    const existingTimeout = recentlyWakeRunIdsRef.current.get(runId);
    if (existingTimeout) {
      clearTimeout(existingTimeout);
    }

    const timeout = setTimeout(() => {
      recentlyWakeRunIdsRef.current.delete(runId);
    }, 30_000);
    recentlyWakeRunIdsRef.current.set(runId, timeout);
  }, []);

  const isLocalActiveRunActivity = useCallback(
    (notification: { agentId?: string; runId?: string; eventType: string }) => {
      if (notification.agentId && notification.agentId !== resolvedAgentId) {
        return false;
      }
      if (
        !notification.runId ||
        (!activeLocalRunIdsRef.current.has(notification.runId) &&
          !observedLocalRunIdsRef.current.has(notification.runId) &&
          !recentlyLocalRunIdsRef.current.has(notification.runId))
      ) {
        return false;
      }

      const eventType = notification.eventType.toUpperCase();
      return (
        eventType === "RUN_STARTED" ||
        eventType === "RUN_FINISHED" ||
        eventType === "RUN_ERROR"
      );
    },
    [resolvedAgentId],
  );

  useEffect(() => {
    const recentlyLocalRunIds = recentlyLocalRunIdsRef.current;
    const recentlyWakeRunIds = recentlyWakeRunIdsRef.current;
    return () => {
      recentlyLocalRunIds.forEach((timeout) => {
        clearTimeout(timeout);
      });
      recentlyLocalRunIds.clear();
      recentlyWakeRunIds.forEach((timeout) => {
        clearTimeout(timeout);
      });
      recentlyWakeRunIds.clear();
    };
  }, []);

  useEffect(() => {
    const previousThread = previousThreadRef.current;
    const threadChanged = previousThread?.threadId !== resolvedThreadId;
    const inspectorTransition =
      threadChanged &&
      previousThread !== null &&
      previousThread.inspectorRequestId !== inspectorRequestId &&
      (previousThread.inspectorRequestId !== null ||
        inspectorRequestId !== null);
    const selection: NonNullable<typeof previousThreadRef.current> = {
      threadId: resolvedThreadId,
      inspectorRequestId,
      agent,
      active: true,
    };
    previousThreadRef.current = selection;
    submissionQueueRef.current = Promise.resolve();
    submissionQueueBusyRef.current = false;
    // Submissions queued on the previous selection are never dispatched here
    // (enqueueSubmission checks the selection), so drop their placeholders too.
    setQueuedMessages((q) => (q.length > 0 ? [] : q));
    failedConnectionsRef.current.delete(agent);
    const discardedThreadId =
      previousThread?.agent === agent
        ? previousThread.threadId
        : agent.threadId;

    if (inspectorTransition) {
      if (typeof copilotkit.stopAgent === "function") {
        copilotkit.stopAgent({ agent });
      } else {
        agent.abortRun?.();
      }
    }

    // Non-explicit threads skip /connect, but the first runAgent still has to
    // ship the same SDK-generated threadId that the chat UI is rendering.
    agent.threadId = resolvedThreadId;

    // When the caller hasn't picked a specific thread, resolvedThreadId is a
    // UUID minted locally (either in this CopilotChat or in a wrapping
    // ThreadsProvider). The backend has never seen it, so /connect would
    // always 404 — skip the call. A real thread is only created once the
    // user runs the agent for the first time.
    if (!hasExplicitThreadId) {
      // Switching to a fresh, non-backend thread (e.g. startNewThread / the
      // drawer's "+ New"): there are no messages to /connect for, so drop any
      // messages carried over from the previously-viewed thread and fall back
      // to the welcome screen. Guard on an actual threadId change so re-renders
      // of the current thread (including its first run) never wipe an
      // in-progress conversation.
      let active = true;
      if (threadChanged && previousThread !== null) {
        let resetPending = true;
        const clearCursor = () => {
          if (
            "clearReplayCursor" in agent &&
            typeof agent.clearReplayCursor === "function"
          ) {
            agent.clearReplayCursor(discardedThreadId);
          }
          if (
            "clearReconnectCursor" in agent &&
            typeof agent.clearReconnectCursor === "function"
          ) {
            agent.clearReconnectCursor(discardedThreadId);
          }
        };
        const clearDiscardedBaseline = () => {
          if (
            !active ||
            !resetPending ||
            previousThreadRef.current !== selection
          )
            return;
          agent.setMessages([]);
          agent.setState({});
          agent.pendingInterrupts = [];
          clearCursor();
        };
        if (previousThread.agent === agent) {
          previousThread.clearDiscardedBaseline = clearDiscardedBaseline;
        }
        const detach =
          detachPromisesRef.current.get(agent) ?? agent.detachActiveRun();
        detachPromisesRef.current.set(agent, detach);
        const finishReset = () => {
          if (!resetPending) return;
          // The cursor belongs to the discarded view, even after a fast reopen.
          clearCursor();
          clearDiscardedBaseline();
          resetPending = false;
        };
        clearDiscardedBaseline();
        pendingTeardownRef.current = Promise.all([
          pendingTeardownRef.current,
          detach,
        ])
          .then(finishReset)
          .catch((error) => {
            console.error("CopilotChat: detachActiveRun failed", error);
          })
          .finally(() => {
            if (detachPromisesRef.current.get(agent) === detach) {
              detachPromisesRef.current.delete(agent);
            }
          });
      }
      return () => {
        active = false;
        selection.active = false;
      };
    }

    let detached = false;

    // Create a fresh AbortController so we can cancel the HTTP request on cleanup.
    // HttpAgent (parent of ProxiedCopilotRuntimeAgent) uses this.abortController.signal
    // in its fetch config. Unlike runAgent(), connectAgent() does NOT create a new
    // AbortController automatically, so we must set one before connecting.
    const connectAbortController = new AbortController();
    const connect = async (agentToConnect: AbstractAgent) => {
      activeConnectCountRef.current += 1;
      try {
        await pendingTeardownRef.current;
        if (detached) return;
        if (ɵisHttpAgent(agentToConnect)) {
          agentToConnect.abortController = connectAbortController;
        }
        const subscription = inspectorRequestId
          ? copilotkit.subscribe({
              onError: (event) => {
                if (detached) return;
                if (
                  event.code !==
                    CopilotKitCoreErrorCode.HEADER_RESOLUTION_FAILED &&
                  event.code !== CopilotKitCoreErrorCode.AGENT_CONNECT_FAILED
                ) {
                  return;
                }
                if (event.context?.agentId !== resolvedAgentId) return;
                if (event.context?.threadId !== resolvedThreadId) return;

                failInspectorOverride(inspectorRequestId);
              },
            })
          : undefined;

        try {
          await copilotkit.connectAgent({ agent: agentToConnect });
        } finally {
          subscription?.unsubscribe();
        }
      } catch (error) {
        // Ignore errors from aborted connections (e.g., React StrictMode cleanup)
        if (detached) return;
        if (inspectorRequestId) {
          failInspectorOverride(inspectorRequestId);
        }
        // Let trackConnection record unexpected failures as well as emitted
        // core errors before any queued submission can proceed.
        throw error;
      } finally {
        // Whether the connect succeeded or failed, we're no longer in the
        // transitional "connecting" state for this thread — unblock the
        // welcome-screen-suppression so the view can settle.
        //
        // Defer one animation frame so any trailing React commits from the
        // bootstrap replay (final assistant message content) paint before
        // isConnecting flips off. Without this, suggestions + copy button
        // can briefly appear against an incompletely-laid-out message tree
        // and visibly snap once the last text chunk lands.
        if (!detached) {
          const raf =
            typeof requestAnimationFrame === "function"
              ? requestAnimationFrame
              : (cb: () => void) => setTimeout(cb, 16);
          raf(() => {
            if (!detached) setLastConnectedThreadId(resolvedThreadId);
          });
        } else if (!hasExplicitThreadIdRef.current) {
          // This connect was superseded (the user switched away while it was
          // still loading). If the now-current thread is a fresh non-explicit
          // one (e.g. the drawer's "+ New"), any snapshot this connect managed
          // to apply is stale — clear it so the welcome screen shows instead of
          // the abandoned thread's messages. A switch to ANOTHER explicit thread
          // is left alone: that thread's own connect owns the message reset.
          selection.clearDiscardedBaseline?.();
        }
        activeConnectCountRef.current = Math.max(
          0,
          activeConnectCountRef.current - 1,
        );
        if (!detached && activeConnectCountRef.current === 0) {
          const startReconnect = startRunActivityReconnectRef.current;
          if (pendingRunActivityReconnectRef.current && startReconnect) {
            pendingRunActivityReconnectRef.current = false;
            startReconnect(runActivityReconnectGenerationRef.current);
          }
        }
      }
    };
    trackConnection(agent, () => connect(agent));
    return () => {
      selection.active = false;
      // Abort the HTTP request and detach the active run.
      // This is critical for React StrictMode which unmounts+remounts in dev,
      // preventing duplicate /connect requests from reaching the server.
      detached = true;
      connectAbortController.abort();
      // The .catch() is required to prevent a false-positive "Uncaught (in promise)
      // AbortError" in browser devtools. detachActiveRun() itself does not reject,
      // but without an attached handler V8 flags the promise chain as unhandled
      // when the abort signal propagates through connected promises internally.
      const detach = agent.detachActiveRun().catch(() => {});
      detachPromisesRef.current.set(agent, detach);
      pendingTeardownRef.current = Promise.all([
        pendingTeardownRef.current,
        detach,
      ]).then(() => {});
      void detach.then(() => {
        if (detachPromisesRef.current.get(agent) === detach) {
          detachPromisesRef.current.delete(agent);
        }
      });
    };
    // copilotkit is intentionally excluded — it is a stable ref that never changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    resolvedThreadId,
    agent,
    resolvedAgentId,
    hasExplicitThreadId,
    inspectorRequestId,
    failInspectorOverride,
  ]);

  useEffect(() => {
    if (!hasNativeIntelligenceRunActivity) return;

    const registeredThreadStore = copilotkit.getThreadStore(resolvedAgentId);
    const threadStore = registeredThreadStore ?? standaloneRunActivityStore;
    if (!threadStore?.subscribeToRunActivity) return;
    const ownsStandaloneStore = registeredThreadStore === undefined;
    if (ownsStandaloneStore) {
      threadStore.start();
      const context: ɵThreadRuntimeContext | null = copilotkit.runtimeUrl
        ? {
            runtimeUrl: copilotkit.runtimeUrl,
            wsUrl: copilotkit.intelligence?.wsUrl,
            agentId: resolvedAgentId,
          }
        : null;
      threadStore.setContext(context);
    }

    const generation = runActivityReconnectGenerationRef.current + 1;
    runActivityReconnectGenerationRef.current = generation;
    let detached = false;
    let wakeReconnectActive = false;
    let pendingAgentIdleDrain: ReturnType<typeof setTimeout> | null = null;
    const hasActiveAgentRun = () =>
      activeLocalRunIdsRef.current.size > 0 || agent.isRunning;
    const scheduleAgentIdleDrain = () => {
      if (pendingAgentIdleDrain !== null) return;
      pendingAgentIdleDrain = setTimeout(() => {
        pendingAgentIdleDrain = null;
        if (
          detached ||
          runActivityReconnectGenerationRef.current !== generation ||
          !pendingRunActivityReconnectRef.current
        ) {
          return;
        }
        if (hasActiveAgentRun()) {
          scheduleAgentIdleDrain();
          return;
        }
        startRunActivityReconnectRef.current?.(generation);
      }, 10);
    };

    const connect = async () => {
      activeConnectCountRef.current += 1;
      wakeReconnectActive = true;
      const wakeRunId = pendingWakeRunIdRef.current;
      pendingWakeRunIdRef.current = undefined;
      if (wakeRunId) {
        activeWakeRunIdsRef.current.add(wakeRunId);
      }
      let didConnect = false;
      try {
        await copilotkit.connectAgent({ agent });
        didConnect = true;
      } catch (error) {
        if (!detached) throw error;
      } finally {
        if (wakeRunId) {
          activeWakeRunIdsRef.current.delete(wakeRunId);
          if (didConnect) {
            rememberRecentlyWakeRunId(wakeRunId);
          }
        }
        activeConnectCountRef.current = Math.max(
          0,
          activeConnectCountRef.current - 1,
        );
        wakeReconnectActive = false;
        const canDrainPendingReconnect =
          !detached &&
          runActivityReconnectGenerationRef.current === generation &&
          activeConnectCountRef.current === 0;

        if (
          canDrainPendingReconnect &&
          pendingRunActivityReconnectRef.current
        ) {
          pendingRunActivityReconnectRef.current = false;
          trackConnection(agent, connect);
        }
      }
    };

    startRunActivityReconnectRef.current = (requestedGeneration) => {
      if (
        detached ||
        requestedGeneration !== generation ||
        runActivityReconnectGenerationRef.current !== generation
      ) {
        return;
      }
      if (hasActiveAgentRun()) {
        pendingRunActivityReconnectRef.current = true;
        scheduleAgentIdleDrain();
        return;
      }
      if (activeConnectCountRef.current > 0) {
        if (!wakeReconnectActive) {
          pendingRunActivityReconnectRef.current = true;
        }
        return;
      }
      pendingRunActivityReconnectRef.current = false;
      trackConnection(agent, connect);
    };

    const subscription = threadStore.subscribeToRunActivity((notification) => {
      if (notification.threadId !== resolvedThreadId) return;
      if (notification.agentId && notification.agentId !== resolvedAgentId) {
        return;
      }
      if (isLocalActiveRunActivity(notification)) return;
      if (
        notification.runId &&
        (activeWakeRunIdsRef.current.has(notification.runId) ||
          recentlyWakeRunIdsRef.current.has(notification.runId))
      ) {
        return;
      }
      pendingWakeRunIdRef.current = notification.runId;
      startRunActivityReconnectRef.current?.(generation);
    });

    const observedLocalRunIds = observedLocalRunIdsRef.current;
    const localRunSubscription = agent.subscribe({
      onRunInitialized: ({ input }) => {
        observedLocalRunIds.add(input.runId);
      },
      onRunFinalized: ({ input }) => {
        observedLocalRunIds.delete(input.runId);
        rememberRecentlyLocalRunId(input.runId);
      },
    });

    return () => {
      detached = true;
      pendingRunActivityReconnectRef.current = false;
      pendingWakeRunIdRef.current = undefined;
      if (pendingAgentIdleDrain !== null) {
        clearTimeout(pendingAgentIdleDrain);
        pendingAgentIdleDrain = null;
      }
      if (startRunActivityReconnectRef.current) {
        startRunActivityReconnectRef.current = null;
      }
      if (wakeReconnectActive) {
        agent.detachActiveRun().catch(() => {});
      }
      activeWakeRunIdsRef.current.clear();
      subscription.unsubscribe();
      localRunSubscription.unsubscribe();
      if (ownsStandaloneStore) {
        threadStore.setContext(null);
        threadStore.stop();
      }
    };
    // copilotkit is intentionally excluded — it is a stable ref that never changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    agent,
    resolvedAgentId,
    resolvedThreadId,
    hasExplicitThreadId,
    hasNativeIntelligenceRunActivity,
    copilotkit.runtimeConnectionStatus,
    copilotkit.runtimeUrl,
    copilotkit.ɵheadersGeneration,
    copilotkit.intelligence?.wsUrl,
    copilotkit.threadEndpoints?.realtimeMetadata,
    standaloneRunActivityStore,
    isLocalActiveRunActivity,
    rememberRecentlyLocalRunId,
    rememberRecentlyWakeRunId,
  ]);

  // Assistant text messages are created from TEXT_MESSAGE_START, which does
  // not copy the event time onto the message. Remember that time beside the
  // messages. Subscriber payloads can be frozen, so this does not write to them.
  const messageTimestampsRef = useRef(new Map<string, number>());
  // Text-start times that have not met a snapshot yet. Kept across a
  // same-thread agent replacement; cleared when the thread changes.
  const pendingMessageTimestampsRef = useRef(new Map<string, number>());
  const messageTimestampThreadRef = useRef<string | null>(null);
  const [messageTimestampRevision, setMessageTimestampRevision] = useState(0);
  useEffect(() => {
    let active = true;
    const pending = pendingMessageTimestampsRef.current;
    const remembered = messageTimestampsRef.current;
    // Ids this subscription has actually seen. A single list can omit
    // messages, so removal waits until an id is outside this set and pending.
    const seenIds = new Set<string>();
    const publish = () => {
      if (active) setMessageTimestampRevision((revision) => revision + 1);
    };
    // A new thread must not inherit the previous thread's times, even when a
    // message id happens to match. Replacing the agent on the same thread
    // keeps times for messages that agent still has.
    const previousThreadId = messageTimestampThreadRef.current;
    const threadChanged = previousThreadId !== resolvedThreadId;
    if (threadChanged) {
      messageTimestampThreadRef.current = resolvedThreadId;
      pending.clear();
      if (remembered.size > 0) {
        remembered.clear();
        publish();
      }
    }
    const rememberSeen = (
      nextMessages: Parameters<typeof recordMessageTimestamps>[0],
    ) => {
      for (const message of nextMessages) {
        if (message.id) seenIds.add(message.id);
      }
    };
    const note = (
      nextMessages: Parameters<typeof recordMessageTimestamps>[0],
    ) => {
      // Snapshots can omit a message and restore it later without a time.
      // Drop a remembered id only once this subscription has never seen it
      // and it is not waiting on a text-start replay.
      const recorded = recordMessageTimestamps(
        nextMessages,
        pending,
        remembered,
      );
      rememberSeen(nextMessages);
      const pruned = pruneRememberedMessageTimestamps(
        remembered,
        seenIds,
        pending,
      );
      if (recorded || pruned) publish();
    };
    if (previousThreadId === null) {
      note(agent.messages);
    } else if (!threadChanged) {
      // The replacement agent's first list can omit messages that a later
      // replay restores. Record times for whoever is here, including a
      // text-start that arrived before this effect was recreated, and do not
      // prune the rest against this incomplete list.
      rememberSeen(agent.messages);
      if (recordMessageTimestamps(agent.messages, pending, remembered)) {
        publish();
      }
    }
    // A thread switch waits for onMessagesChanged. The reused agent can still
    // hold the previous thread until that reset, and recording it here would
    // put those times back under ids the next thread may reuse.
    const subscription = agent.subscribe({
      onTextMessageStartEvent: ({ event }) => {
        const eventTimestamp = event.timestamp;
        const timestamp =
          typeof eventTimestamp === "number" && Number.isFinite(eventTimestamp)
            ? eventTimestamp
            : Date.now();
        rememberPendingMessageTimestamp(pending, event.messageId, timestamp);
      },
      onMessagesChanged: ({ messages: nextMessages }) => {
        note(nextMessages);
      },
    });
    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }, [agent, resolvedThreadId]);

  // Serializes consecutive sends: if a run is already in flight, let it finish
  // before dispatching the next message instead of pre-empting it.
  // `copilotkit.runAgent` would otherwise call `agent.detachActiveRun()` and
  // ABORT the in-flight run. That abort is harmful when the in-flight run is an
  // interrupt RESUME: the resume re-enters and completes the paused agent
  // graph, and aborting it mid-flight leaves the graph paused — so the new
  // message lands as another resume of the SAME paused graph (re-interrupting
  // with no fresh payload) instead of starting a clean new turn. This is the
  // consecutive-interrupt regression: pick turn-1's slot (kicks off the
  // resume), then immediately send turn-2's message — without waiting, turn-2
  // aborts the resume and the 2nd interrupt's card never mounts. Awaiting the
  // active run's completion serializes the two turns so the resume finishes
  // (graph completes) before the new message starts a fresh run.
  //
  // The completion promise lives only on `IntelligenceAgent` (via the
  // `RunCompletionAware` contract), not on the `AbstractAgent` type held here —
  // so it is reached through a type guard, not a cast. Agents that don't
  // implement the contract degrade safely (the await is skipped).
  const waitForActiveRunToSettle = useCallback(async () => {
    const selection = previousThreadRef.current;
    const isCurrentSelection = () =>
      selection?.active && previousThreadRef.current === selection;
    // Intelligence proxies hydrate through a delegate, whose completion promise
    // is not exposed on the proxy. Await the chat's connection before adding a
    // message; otherwise runAgent detaches replay at an older state snapshot.
    let connection = pendingConnectionsRef.current.get(agent);
    while (connection && isCurrentSelection()) {
      await connection;
      connection = pendingConnectionsRef.current.get(agent);
    }
    if (!isCurrentSelection()) return false;
    if (failedConnectionsRef.current.has(agent)) {
      setTranscriptionError(
        "Could not load saved conversation. Reopen the thread and try again.",
      );
      return "failed";
    }
    const activeRunCompletionPromise = getActiveRunCompletion(agent);
    if (activeRunCompletionPromise) {
      try {
        await activeRunCompletionPromise;
      } catch (error) {
        // The in-flight run rejected — proceed with the new send anyway,
        // but log so a chronically-failing in-flight run is observable.
        console.error(
          "CopilotChat: in-flight run rejected while queuing send",
          error,
        );
      }
    }
    return isCurrentSelection();
  }, [agent]);

  // Whether a send made now has to wait before it is dispatched: behind an
  // earlier submission, or on what `waitForActiveRunToSettle` awaits (this
  // agent's pending connection or its in-flight run).
  const submissionWillWait = useCallback(
    () =>
      submissionQueueBusyRef.current ||
      pendingConnectionsRef.current.has(agent) ||
      getActiveRunCompletion(agent) !== undefined,
    [agent],
  );

  const enqueueSubmission = useCallback((submit: () => Promise<void>) => {
    const selection = previousThreadRef.current;
    submissionQueueBusyRef.current = true;
    const pending: Promise<void> = submissionQueueRef.current
      .then(async () => {
        if (selection?.active && previousThreadRef.current === selection) {
          await submit();
        }
      })
      .catch((error) => {
        console.error("CopilotChat: queued submission failed", error);
      })
      .finally(() => {
        // Only the newest submission marks the queue idle; after a thread
        // switch the queue is a new one, which an old submission says
        // nothing about.
        if (submissionQueueRef.current === pending) {
          submissionQueueBusyRef.current = false;
        }
      });
    submissionQueueRef.current = pending;
    return pending;
  }, []);

  const onSubmitInput = useCallback(
    async (value: string) => {
      // Block if uploads in progress (fast fail against current state before
      // the value is committed — re-checked against live state after the
      // await below, since an upload can start during the wait).
      if (
        selectedAttachmentsRef.current.some((a) => a.status === "uploading")
      ) {
        console.error(
          "[CopilotKit] Cannot send while attachments are uploading (pre-await guard)",
        );
        setTranscriptionError("Cannot send while attachments are uploading.");
        return;
      }

      // Clear the input immediately so the composer reflects the accepted send
      // even though the actual dispatch may be deferred behind the in-flight
      // run. If the post-await guard later BLOCKS the send (e.g. an upload
      // starts during the await), the typed text is RESTORED to the composer
      // below so it is never silently lost.
      setInputValue("");

      const queuedId = randomUUID();
      const dropQueued = () =>
        setQueuedMessages((q) =>
          q.some((m) => m.id === queuedId)
            ? q.filter((m) => m.id !== queuedId)
            : q,
        );
      if (value.trim() && submissionWillWait()) {
        setQueuedMessages((q) => [
          ...q,
          { id: queuedId, role: "user", content: value },
        ]);
        // A user message already in the list arrived before this one, even
        // if it has not rendered yet: the effect below must not pin it after.
        pinnedUserMessageIdRef.current = lastUserMessageIdOf(agent.messages);
        pinMessage(queuedId);
      }

      await enqueueSubmission(async () => {
        // If a run is already in flight, let it finish before sending the new
        // message instead of pre-empting it (see waitForActiveRunToSettle).
        const ready = await waitForActiveRunToSettle();
        if (ready !== true) {
          dropQueued();
          if (ready === "failed") setInputValue(value);
          return;
        }

        // Re-check the uploading guard against LIVE attachment state: an upload
        // can start (or stay in flight) during the await above, so a snapshot
        // taken before the await could consume an attachment with an incomplete
        // source. On block, RESTORE the typed text to the composer (it was
        // optimistically cleared on accept) so the user's input is not silently
        // lost, and surface a user-visible banner — console.error alone is
        // invisible to the user.
        if (
          selectedAttachmentsRef.current.some((a) => a.status === "uploading")
        ) {
          console.error(
            "[CopilotKit] Cannot send while attachments are uploading (post-await re-check)",
          );
          setTranscriptionError("Cannot send while attachments are uploading.");
          dropQueued();
          setInputValue(value);
          return;
        }

        const readyAttachments = consumeAttachments();

        if (readyAttachments.length > 0) {
          const contentParts: InputContent[] = [];
          if (value.trim()) {
            contentParts.push({ type: "text", text: value });
          }
          for (const att of readyAttachments) {
            contentParts.push(createAttachmentContent(att));
          }
          sendUserMessage(
            withMessageTimestamp({
              id: queuedId,
              role: "user",
              content: contentParts,
            }),
          );
        } else {
          sendUserMessage(
            withMessageTimestamp({
              id: queuedId,
              role: "user",
              content: value,
            }),
          );
        }
        // Dropped in the same tick the agent gains the message, so the queued
        // copy and the sent message never render together.
        dropQueued();

        const localRunId = hasNativeIntelligenceRunActivity
          ? randomUUID()
          : undefined;
        if (localRunId) {
          activeLocalRunIdsRef.current.add(localRunId);
        }

        try {
          await copilotkit.runAgent({
            agent,
            ...(localRunId !== undefined ? { runId: localRunId } : {}),
          });
        } catch (error) {
          console.error("CopilotChat: runAgent failed", error);
        } finally {
          if (localRunId) {
            activeLocalRunIdsRef.current.delete(localRunId);
            rememberRecentlyLocalRunId(localRunId);
          }
          if (
            pendingRunActivityReconnectRef.current &&
            activeLocalRunIdsRef.current.size === 0 &&
            activeConnectCountRef.current === 0
          ) {
            const startReconnect = startRunActivityReconnectRef.current;
            if (startReconnect) {
              pendingRunActivityReconnectRef.current = false;
              startReconnect(runActivityReconnectGenerationRef.current);
            }
          }
        }
      }).finally(dropQueued);
    },
    // copilotkit is intentionally excluded — it is a stable ref that never changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      agent,
      consumeAttachments,
      waitForActiveRunToSettle,
      submissionWillWait,
      enqueueSubmission,
      hasNativeIntelligenceRunActivity,
      rememberRecentlyLocalRunId,
      pinMessage,
      sendUserMessage,
    ],
  );

  const handleSelectSuggestion = useCallback(
    async (suggestion: Suggestion) => {
      await enqueueSubmission(async () => {
        // Mirror onSubmitInput's send-serialization: if a run is in flight, wait
        // for it to settle before dispatching, so selecting a suggestion mid-run
        // does NOT pre-empt/abort the active run (the same #5195 fix the
        // typed-Enter path got — here for the suggestion path).
        if ((await waitForActiveRunToSettle()) !== true) return;

        sendUserMessage(
          withMessageTimestamp({
            id: randomUUID(),
            role: "user",
            content: suggestion.message,
          }),
        );

        const localRunId = hasNativeIntelligenceRunActivity
          ? randomUUID()
          : undefined;
        if (localRunId) {
          activeLocalRunIdsRef.current.add(localRunId);
        }

        try {
          await copilotkit.runAgent({
            agent,
            ...(localRunId !== undefined ? { runId: localRunId } : {}),
          });
        } catch (error) {
          console.error(
            "CopilotChat: runAgent failed after selecting suggestion",
            error,
          );
        } finally {
          if (localRunId) {
            activeLocalRunIdsRef.current.delete(localRunId);
            rememberRecentlyLocalRunId(localRunId);
          }
          if (
            pendingRunActivityReconnectRef.current &&
            activeLocalRunIdsRef.current.size === 0 &&
            activeConnectCountRef.current === 0
          ) {
            const startReconnect = startRunActivityReconnectRef.current;
            if (startReconnect) {
              pendingRunActivityReconnectRef.current = false;
              startReconnect(runActivityReconnectGenerationRef.current);
            }
          }
        }
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      agent,
      waitForActiveRunToSettle,
      enqueueSubmission,
      hasNativeIntelligenceRunActivity,
      rememberRecentlyLocalRunId,
      sendUserMessage,
    ],
  );

  const stopCurrentRun = useCallback(() => {
    try {
      copilotkit.stopAgent({ agent });
    } catch (error) {
      console.error("CopilotChat: stopAgent failed", error);
      try {
        agent.abortRun();
      } catch (abortError) {
        console.error("CopilotChat: abortRun fallback failed", abortError);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent]);

  // Transcription handlers
  const handleStartTranscribe = useCallback(() => {
    setTranscriptionError(null);
    setTranscribeMode("transcribe");
  }, []);

  const handleCancelTranscribe = useCallback(() => {
    setTranscriptionError(null);
    setTranscribeMode("input");
  }, []);

  const handleFinishTranscribe = useCallback(() => {
    setTranscribeMode("input");
  }, []);

  // Handle audio blob from CopilotChatInput and transcribe it
  const handleFinishTranscribeWithAudio = useCallback(
    async (audioBlob: Blob) => {
      setIsTranscribing(true);
      try {
        setTranscriptionError(null);

        // Send to transcription endpoint
        const result = await transcribeAudio(copilotkit, audioBlob);

        // Insert transcribed text into input
        setInputValue((prev) => {
          const trimmedPrev = prev.trim();
          if (trimmedPrev) {
            return `${trimmedPrev} ${result.text}`;
          }
          return result.text;
        });
      } catch (error) {
        console.error("CopilotChat: Transcription failed", error);

        // Show contextual error message based on error type
        if (error instanceof TranscriptionError) {
          const { code, retryable, message } = error.info;
          switch (code) {
            case TranscriptionErrorCode.RATE_LIMITED:
              setTranscriptionError("Too many requests. Please wait a moment.");
              break;
            case TranscriptionErrorCode.AUTH_FAILED:
              setTranscriptionError(
                "Authentication error. Please check your configuration.",
              );
              break;
            case TranscriptionErrorCode.AUDIO_TOO_LONG:
              setTranscriptionError(
                "Recording is too long. Please try a shorter recording.",
              );
              break;
            case TranscriptionErrorCode.AUDIO_TOO_SHORT:
              setTranscriptionError(
                "Recording is too short. Please try again.",
              );
              break;
            case TranscriptionErrorCode.INVALID_AUDIO_FORMAT:
              setTranscriptionError("Audio format not supported.");
              break;
            case TranscriptionErrorCode.SERVICE_NOT_CONFIGURED:
              setTranscriptionError("Transcription service is not available.");
              break;
            case TranscriptionErrorCode.NETWORK_ERROR:
              setTranscriptionError(
                "Network error. Please check your connection.",
              );
              break;
            default:
              // For retryable errors, show more helpful message
              setTranscriptionError(
                retryable ? "Transcription failed. Please try again." : message,
              );
          }
        } else {
          // Fallback for unexpected errors
          setTranscriptionError("Transcription failed. Please try again.");
        }
      } finally {
        setIsTranscribing(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // Clear transcription error after a delay
  useEffect(() => {
    if (transcriptionError) {
      const timer = setTimeout(() => {
        setTranscriptionError(null);
      }, 5000);
      return () => clearTimeout(timer);
    }
  }, [transcriptionError]);

  // Stabilize slot object references so inline props (new object reference on
  // every parent render) don't defeat MemoizedSlotWrapper's shallow equality
  // check and cause unnecessary re-renders of the message list on each keystroke.
  const stableMessageView = useShallowStableRef(
    typeof providedMessageView === "string"
      ? { className: providedMessageView }
      : providedMessageView,
  );
  const stableSuggestionView = useShallowStableRef(providedSuggestionView);

  // Stabilize the `onAddFile` handler. Without useCallback, a new arrow
  // function is created inline on every render, causing CopilotChatView to
  // re-render on every keystroke even when nothing else changed.
  const handleAddFile = useCallback(() => {
    // Delay to let Radix dropdown menu close before triggering file input
    setTimeout(() => {
      fileInputRef.current?.click();
    }, 100);
  }, []);

  // Use shallow spread instead of ts-deepmerge. ts-deepmerge deep-clones plain
  // objects even from a single source, which would defeat the reference
  // stability we just established for stableMessageView and other slot values.
  const mergedProps: Partial<CopilotChatViewProps> = {
    isRunning: agent.isRunning,
    // HIDE suggestion pills until the runtime is ready, mirroring the
    // `onSubmitMessage` gate below. Static `available:"always"` pills render
    // during the provisional window (before `/info` swaps the real agent in),
    // so a click before `isReady` would commit `suggestion.message` to the
    // doomed provisional agent and run against it — the same empty-assistant
    // loss the typed-message gate prevents. Withholding `onSelectSuggestion`
    // alone leaves the pill VISUALLY ENABLED but inert (a click silently drops
    // the user's intent), so instead we do not surface the pills at all until
    // the real agent is bound: passing an empty list keeps `hasSuggestions`
    // false in the view (the same mechanism that hides pills while connecting /
    // running). Once `isReady` flips true the real suggestions appear and the
    // handler goes live. The `onSelectSuggestion` gate is retained as
    // defense-in-depth for any custom chatView slot that renders its own pills.
    suggestions: isReady ? autoSuggestions : [],
    onSelectSuggestion: isReady ? handleSelectSuggestion : undefined,
    suggestionView: stableSuggestionView,
    ...restProps,
  };
  if (stableMessageView !== undefined)
    mergedProps.messageView = stableMessageView;

  const hasMessages = agent.messages.length > 0;
  const shouldAllowStop = agent.isRunning && hasMessages;
  const effectiveStopHandler = shouldAllowStop
    ? (providedStopHandler ?? stopCurrentRun)
    : providedStopHandler;

  // Determine if transcription feature should be available
  const showTranscription = isTranscriptionEnabled && isMediaRecorderSupported;

  // Determine mode: transcribing takes priority, then transcribe mode, then default to input
  const effectiveMode: CopilotChatInputMode = isTranscribing
    ? "processing"
    : transcribeMode;

  // Memoize messages array — only create a new reference when content changes.
  // We build a lightweight fingerprint instead of JSON.stringify to avoid
  // serializing large base64 attachment data on every render. The key captures:
  //   - message id, role, content length (text streaming)
  //   - content part count (multimodal additions)
  //   - tool call ids + argument lengths (tool call streaming)
  //   - object content for activity messages (ACTIVITY_SNAPSHOT replace keeps
  //     the same message id; a length-based key is always 0 for objects and
  //     freezes generative-UI / progress renderers on the first frame)
  // Multimodal attachments stay on the array branch (part count only), so this
  // does not reintroduce base64 serialization for user uploads.
  const messagesMemoKey = agent.messages
    .map((m) => {
      const contentKey =
        typeof m.content === "string"
          ? m.content.length
          : Array.isArray(m.content)
            ? m.content.length
            : m.content && typeof m.content === "object"
              ? JSON.stringify(m.content)
              : 0;
      const toolCallsKey =
        "toolCalls" in m && Array.isArray(m.toolCalls)
          ? m.toolCalls
              .map(
                (tc: any) => `${tc.id}:${tc.function?.arguments?.length ?? 0}`,
              )
              .join(";")
          : "";
      // Include the timestamp so a time recorded after the message appears
      // refreshes the list without serializing the message body.
      const timestampKey = readMessageTimestamp(m) ?? "";
      return `${m.id}:${m.role}:${contentKey}:${toolCallsKey}:${timestampKey}`;
    })
    .join(",");
  const timestampsEnabled =
    showTimestamps ?? existingConfig?.showTimestamps ?? false;
  const messages = useMemo(() => {
    const source = agent.messages;
    if (!timestampsEnabled) return [...source];
    // Copies only the messages whose time lives in the side map. Agent
    // messages stay untouched, including frozen subscriber payloads.
    return messagesWithTimestamps(source, messageTimestampsRef.current);
    // messageTimestampRevision republishes remembered times that are not on
    // the agent messages themselves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messagesMemoKey, timestampsEnabled, messageTimestampRevision]);

  // A user message that arrives without passing through onSubmitInput (a
  // thread switch, a programmatic send) is pinned when it appears.
  const lastUserMessageId = useMemo(
    () => lastUserMessageIdOf(messages),
    [messages],
  );
  useEffect(() => {
    // The history changed again since this render (a view replaced it in a
    // layout effect, say), and a pin made since may already account for the
    // newer one: the render that shows it decides.
    if (lastUserMessageId !== lastUserMessageIdOf(agent.messages)) return;
    if (
      lastUserMessageId &&
      lastUserMessageId !== pinnedUserMessageIdRef.current
    ) {
      pinMessage(lastUserMessageId);
      pinnedUserMessageIdRef.current = lastUserMessageId;
    }
  }, [agent, lastUserMessageId, pinMessage]);

  const finalProps: CopilotChatViewProps = {
    ...mergedProps,
    messages,
    queuedMessages,
    // Input behavior props
    // Gate submission on runtime readiness. While `isReady` is false the
    // `agent` returned by useAgent is a provisional stand-in that `/info` will
    // swap out; a message committed to it (and the composer cleared) is lost
    // on that swap, surfacing as an empty assistant response. Withholding
    // `onSubmitMessage` disables the send control (canSend keys off it) and
    // makes Enter a no-op that preserves the composer text until the real
    // agent is bound.
    onSubmitMessage: isReady ? onSubmitInput : undefined,
    onStop: effectiveStopHandler,
    inputMode: effectiveMode,
    inputValue,
    onInputChange: setInputValue,
    // Only provide transcription handlers if feature is available
    onStartTranscribe: showTranscription ? handleStartTranscribe : undefined,
    onCancelTranscribe: showTranscription ? handleCancelTranscribe : undefined,
    onFinishTranscribe: showTranscription ? handleFinishTranscribe : undefined,
    onFinishTranscribeWithAudio: showTranscription
      ? handleFinishTranscribeWithAudio
      : undefined,
    // Attachment props
    attachments: selectedAttachments,
    onRemoveAttachment: removeAttachment,
    onAddFile: attachmentsEnabled ? handleAddFile : undefined,
    dragOver,
    onDragOver: handleDragOver,
    onDragLeave: handleDragLeave,
    onDrop: handleDrop,
    isConnecting,
    hasExplicitThreadId,
  };

  // Always create a provider with merged values
  // This ensures priority: props > existing config > defaults
  const RenderedChatView = renderSlot(chatView, CopilotChatView, finalProps);

  return (
    <CopilotChatConfigurationProvider
      agentId={resolvedAgentId}
      threadId={resolvedThreadId}
      hasExplicitThreadId={hasExplicitThreadId}
      labels={labels}
      isModalDefaultOpen={isModalDefaultOpen}
      showTimestamps={showTimestamps}
      formatTimestamp={formatTimestamp}
    >
      <div ref={chatContainerRef} style={{ display: "contents" }}>
        {attachmentsEnabled && (
          <input
            type="file"
            multiple
            ref={fileInputRef}
            onChange={handleFileUpload}
            accept={attachmentsConfig?.accept ?? "*/*"}
            style={{ display: "none" }}
          />
        )}
        {!isChatLicensed && <InlineFeatureWarning featureName="Chat" />}
        {transcriptionError && (
          <div
            style={{
              position: "absolute",
              bottom: "100px",
              left: "50%",
              transform: "translateX(-50%)",
              backgroundColor: "#ef4444",
              color: "white",
              padding: "8px 16px",
              borderRadius: "8px",
              fontSize: "14px",
              zIndex: 50,
            }}
          >
            {transcriptionError}
          </div>
        )}
        <LastUserMessageContext.Provider value={lastUserMessageState}>
          <CopilotKitInspectorContextProvider value={inspectorContextValue}>
            <GenerativeUIChatSlotContext.Provider value={generativeUISurface}>
              {RenderedChatView}
            </GenerativeUIChatSlotContext.Provider>
          </CopilotKitInspectorContextProvider>
        </LastUserMessageContext.Provider>
      </div>
    </CopilotChatConfigurationProvider>
  );
}

// eslint-disable-next-line @typescript-eslint/no-namespace
export namespace CopilotChat {
  export const View = CopilotChatView;
}
