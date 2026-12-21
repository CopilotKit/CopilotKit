import {
  CopilotKitProvider,
  useAgent,
  useAgentContext,
  useCopilotKit,
} from "@copilotkit/react-core";
import { readActionMessage, stripA2uiFences } from "@copilotkit/a2ui";
import { A2uiSurfaces, useA2ui } from "@copilotkit/a2ui/react";
import { useState } from "react";
import type { FormEvent } from "react";
import { A2UI_BASIC_AGENT_ID } from "../lib/agent";
import "../styles/a2ui-client.css";

const STARTERS = [
  "Help me book a table for dinner",
  "Make a packing checklist for a weekend hike",
  "Plan a trip: pick dates, a budget and the kind of stay",
];

/**
 * Plain A2UI on both ends: the agent writes A2UI v1.0 with the basic catalog
 * in ```a2ui fences, and `@copilotkit/a2ui` renders it with plain DOM. Clicks
 * go back to the agent as A2UI action messages.
 */
export function A2uiClientPage() {
  return (
    <CopilotKitProvider runtimeUrl="/api/copilotkit" useSingleEndpoint={false}>
      <A2uiClient />
    </CopilotKitProvider>
  );
}

function A2uiClient() {
  const { agent } = useAgent({ agentId: A2UI_BASIC_AGENT_ID });
  const { copilotkit } = useCopilotKit();
  const [log, setLog] = useState<string[]>([]);
  const [draft, setDraft] = useState("");

  const send = (text: string) => {
    if (agent.isRunning) return;
    agent.addMessage({ id: crypto.randomUUID(), role: "user", content: text });
    void copilotkit.runAgent({ agent });
  };

  const a2ui = useA2ui({
    messages: agent.messages,
    onAction: (message) => {
      setLog((lines) => [...lines, `action ${message.action.name}`]);
      send(JSON.stringify(message));
    },
    onError: (error) =>
      setLog((lines) => [...lines, `error ${error.code}: ${error.message}`]),
  });
  useAgentContext({ description: "A2UI", value: a2ui.instructions });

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
      <A2uiSurfaces a2ui={a2ui} className="a2ui-client__surfaces" />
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
          {log.map((line, index) => (
            <li key={index}>
              <code>{line}</code>
            </li>
          ))}
        </ol>
      </section>
    </main>
  );
}
