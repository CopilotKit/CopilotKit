"use client";

// Shared by the CopilotKit /examples demos. Copy verbatim into the demo's
// components folder.

import {
  CopilotChatMessageView,
  CopilotKitCoreErrorCode,
  CopilotKitCoreRuntimeConnectionStatus,
  useAgent,
  useCopilotKit,
} from "@copilotkit/react-core/v2";
import { createContext, useContext, useEffect, useState } from "react";
import type { ComponentProps, ReactNode } from "react";

type RunErrorKind = "unreachable" | "rejected" | "busy" | "limited" | "other";

type RunError = {
  kind: RunErrorKind;
  /** The error text as the server or browser reported it. */
  detail: string;
  /** Set when the failure came from the page's first call to the runtime. */
  fromRuntimeInfo?: boolean;
};

/** What the person reads for each kind of failure, and what to do next. */
const COPY: Record<RunErrorKind, { title: string; hint: string }> = {
  unreachable: {
    title: "Couldn't reach the agent's server.",
    hint: "If you are running this demo yourself, check that the agent server is running and that the web app points at it.",
  },
  rejected: {
    title: "The model provider rejected the request.",
    hint: "The server's API key is missing or invalid. If you are running this demo yourself, set it in .env and restart the server.",
  },
  busy: {
    title: "The agent is still answering an earlier message.",
    hint: "Wait for it to finish, then send your message again.",
  },
  limited: {
    title: "The model provider is busy right now.",
    hint: "Wait a moment, then send your message again.",
  },
  other: {
    title: "The agent stopped with an error.",
    hint: "Send your message again to retry. If it keeps failing, check the server log.",
  },
};

function classify(code: CopilotKitCoreErrorCode, detail: string): RunError {
  if (code === CopilotKitCoreErrorCode.RUNTIME_INFO_FETCH_FAILED) {
    return { kind: "unreachable", detail, fromRuntimeInfo: true };
  }
  if (code === CopilotKitCoreErrorCode.AGENT_THREAD_LOCKED) {
    return { kind: "busy", detail };
  }
  if (/api[ _-]?key|\b401\b|unauthori[sz]ed|authentication/i.test(detail)) {
    return { kind: "rejected", detail };
  }
  if (/\b429\b|rate.?limit|quota/i.test(detail)) {
    return { kind: "limited", detail };
  }
  if (
    /fetch failed|failed to fetch|load failed|network ?error|econnrefused|enotfound|econnreset|socket hang up|terminated/i.test(
      detail,
    )
  ) {
    return { kind: "unreachable", detail };
  }
  return { kind: "other", detail };
}

/**
 * The failures that mean a run did not complete. Tool and transcription errors
 * have their own surfaces, and a person's Stop never reaches onError.
 */
function isRunFailure(code: CopilotKitCoreErrorCode) {
  return (
    code === CopilotKitCoreErrorCode.RUNTIME_INFO_FETCH_FAILED ||
    code === CopilotKitCoreErrorCode.AGENT_RUN_FAILED ||
    code === CopilotKitCoreErrorCode.AGENT_RUN_FAILED_EVENT ||
    code === CopilotKitCoreErrorCode.AGENT_RUN_ERROR_EVENT ||
    code === CopilotKitCoreErrorCode.AGENT_THREAD_LOCKED
  );
}

const RunErrorContext = createContext<RunError | null>(null);

/**
 * Remembers why the latest agent run failed so the chat can say so. Without
 * this a failed run (a missing model key, an agent server that is down) leaves
 * only the person's own message on screen.
 */
export function RunErrorProvider({
  agentId,
  children,
}: {
  agentId: string;
  children: ReactNode;
}) {
  const { copilotkit } = useCopilotKit();
  const { agent } = useAgent({ agentId });
  const [runError, setRunError] = useState<RunError | null>(null);

  // Listen on CopilotKit's own error channel rather than on one agent object:
  // it reports failures whichever agent object ran (while the runtime is
  // unreachable each caller of useAgent gets its own stand-in), and it already
  // drops the cancellation a person's Stop produces.
  useEffect(() => {
    const subscription = copilotkit.subscribe({
      onError: ({ code, error, context }) => {
        if (!isRunFailure(code)) return;
        if (context?.agentId && context.agentId !== agentId) return;
        // A connect replays stored history; an old run's failure is not news.
        if (context?.phase === "replay") return;
        // Keep the first report of a failure; later callbacks repeat it.
        setRunError((current) => current ?? classify(code, error.message));
      },
      onRuntimeConnectionStatusChanged: ({ status }) => {
        if (status !== CopilotKitCoreRuntimeConnectionStatus.Connected) return;
        setRunError((current) => (current?.fromRuntimeInfo ? null : current));
      },
    });
    return () => subscription.unsubscribe();
  }, [copilotkit, agentId]);

  // Each new attempt clears the last failure before its request goes out.
  useEffect(() => {
    const subscription = agent.subscribe({
      onRunInitialized: () => {
        setRunError(null);
      },
    });
    return () => subscription.unsubscribe();
  }, [agent]);

  return (
    <RunErrorContext.Provider value={runError}>
      {children}
    </RunErrorContext.Provider>
  );
}

/** The failed-run notice, drawn at the end of the transcript. */
function RunErrorNotice() {
  const runError = useContext(RunErrorContext);
  if (!runError) return null;
  const { title, hint } = COPY[runError.kind];
  // Server error text can be long (an HTML error page, a traceback).
  const detail =
    runError.detail.length > 300
      ? `${runError.detail.slice(0, 300)}…`
      : runError.detail;

  return (
    <div
      role="alert"
      className="mx-auto my-2 flex w-full max-w-3xl gap-2 rounded-[var(--ck-radius-card)] border border-red-200 bg-red-50 p-3 text-sm"
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        className="mt-0.5 size-4 shrink-0 text-red-700"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" />
        <path d="M12 9v4" />
        <path d="M12 17h.01" />
      </svg>
      <div className="min-w-0">
        <p className="font-medium text-red-800">{title}</p>
        <p className="mt-0.5 text-[var(--ck-text-secondary)]">{hint}</p>
        {detail ? (
          <details className="mt-1 text-[var(--ck-text-secondary)]">
            <summary className="cursor-pointer select-none">Details</summary>
            <p className="mt-1 break-words font-mono text-xs">{detail}</p>
          </details>
        ) : null}
      </div>
    </div>
  );
}

type MessageViewProps = ComponentProps<typeof CopilotChatMessageView>;

/**
 * Builds a `messageView` slot that draws the chat's message list followed by
 * the failed-run notice. `overrides` carries the demo's own message slots
 * (for example a custom `assistantMessage`). Call it once at module level, never
 * during render: a new component on every render would remount the list.
 */
export function messageViewWithRunError(overrides?: Partial<MessageViewProps>) {
  function MessageListWithRunError(props: MessageViewProps) {
    return (
      <>
        <CopilotChatMessageView {...props} {...overrides} />
        <RunErrorNotice />
      </>
    );
  }
  // The slot type includes the message view's static parts (Cursor and so on).
  return Object.assign(MessageListWithRunError, CopilotChatMessageView);
}

/** The message list plus the failed-run notice, with no other overrides. */
export const MessageViewWithRunError = messageViewWithRunError();
