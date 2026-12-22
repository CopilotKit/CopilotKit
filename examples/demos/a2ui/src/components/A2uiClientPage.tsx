import {
  CopilotKitProvider,
  useAgent,
  useAgentContext,
  useCopilotKit,
} from "@copilotkit/react-core";
import {
  a2uiInstructions,
  readActionMessage,
  stripA2uiFences,
} from "@copilotkit/a2ui";
import { A2uiClient } from "@copilotkit/a2ui/react";
import { useState } from "react";
import type { FormEvent } from "react";
import { A2UI_BASIC_AGENT_ID } from "../lib/agent";
import "../styles/a2ui-client.css";

const STARTERS = [
  "Help me book a table for dinner",
  "Make a packing checklist for a weekend hike",
  "Plan a trip: pick dates, a budget and the kind of stay",
];

/** Teaches the agent to answer in A2UI with the basic catalog. */
const A2UI_CONTEXT = { description: "A2UI", value: a2uiInstructions() };

/**
 * Plain A2UI on both ends: the agent writes A2UI v1.0 with the basic catalog
 * in ```a2ui fences, and `@copilotkit/a2ui` renders it with plain DOM. Clicks
 * go back to the agent as A2UI action messages.
 */
export function A2uiClientPage() {
  return (
    <CopilotKitProvider runtimeUrl="/api/copilotkit" useSingleEndpoint={false}>
      <Conversation />
    </CopilotKitProvider>
  );
}

function Conversation() {
  const { agent } = useAgent({ agentId: A2UI_BASIC_AGENT_ID });
  const { copilotkit } = useCopilotKit();
  const [log, setLog] = useState<{ id: string; text: string }[]>([]);
  const addLog = (text: string) =>
    setLog((lines) => [...lines, { id: crypto.randomUUID(), text }]);
  const [draft, setDraft] = useState("");

  const send = (text: string) => {
    if (agent.isRunning) return;
    agent.addMessage({ id: crypto.randomUUID(), role: "user", content: text });
    void copilotkit.runAgent({ agent });
  };

  useAgentContext(A2UI_CONTEXT);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!draft.trim()) return;
    send(draft.trim());
    setDraft("");
  };

  return (
    <main className="a2ui-client">
      <header>
        <h1>A2UI client</h1>
        <p>
          The agent writes A2UI v1.0 with the basic catalog.{" "}
          <code>@copilotkit/a2ui</code> renders it with plain DOM, and each
          click goes back to the agent as an A2UI action.
        </p>
      </header>
      <section className="a2ui-client__transcript" aria-label="Conversation">
        {agent.messages.map((message) => {
          if (typeof message.content !== "string") return null;
          const action = readActionMessage(message.content);
          const text = action
            ? `[A2UI action: ${action.action.name}]`
            : stripA2uiFences(message.content);
          return text ? (
            <p key={message.id} data-role={message.role}>
              {text}
            </p>
          ) : null;
        })}
        {agent.isRunning ? <p>Agent is writing…</p> : null}
      </section>
      <A2uiClient
        className="a2ui-client__surfaces"
        messages={agent.messages}
        onAction={(message) => {
          addLog(`action ${message.action.name}`);
          send(JSON.stringify(message));
        }}
        onError={(error) => addLog(`error ${error.code}: ${error.message}`)}
      />
      {agent.messages.length === 0 ? (
        <div className="a2ui-client__starters">
          {STARTERS.map((starter) => (
            <button key={starter} type="button" onClick={() => send(starter)}>
              {starter}
            </button>
          ))}
        </div>
      ) : null}
      <form className="a2ui-client__composer" onSubmit={submit}>
        <input
          aria-label="Message"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="Ask for something with a UI"
        />
        <button type="submit" disabled={agent.isRunning}>
          Send
        </button>
      </form>
      <section className="a2ui-client__log" aria-label="Actions and errors">
        <h2>Actions and errors</h2>
        <ol>
          {log.map((line) => (
            <li key={line.id}>
              <code>{line.text}</code>
            </li>
          ))}
        </ol>
      </section>
    </main>
  );
}
