import React from "react";
import { useAgentRunHistory } from "@copilotkit/react-core/v2/headless";
import type { Message } from "@ag-ui/client";

export function SavedThread({
  threadId,
  renderMessage,
}: {
  threadId: string;
  renderMessage: (message: Message) => React.ReactNode;
}) {
  const {
    messages,
    negotiated,
    hasOlder,
    loadingOlder,
    olderError,
    loadOlder,
    connectionError,
  } = useAgentRunHistory({ threadId });
  return (
    <section aria-label="Saved conversation">
      {connectionError && <p role="alert">{connectionError.message}</p>}
      {hasOlder ? (
        <button type="button" onClick={loadOlder} aria-disabled={loadingOlder}>
          {loadingOlder
            ? "Loading earlier messages"
            : olderError
              ? "Retry earlier messages"
              : "Load earlier messages"}
        </button>
      ) : negotiated ? (
        <p>Start of conversation</p>
      ) : null}
      {olderError && <p role="alert">{olderError.message}</p>}
      <ol>
        {messages.map((message) => (
          <li key={message.id}>{renderMessage(message)}</li>
        ))}
      </ol>
    </section>
  );
}
