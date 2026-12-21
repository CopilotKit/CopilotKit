import {
  CopilotKitProvider,
  useAgent,
  useAgentContext,
  useCopilotKit,
} from "@copilotkit/react-core";
import {
  BASIC_COMPONENTS,
  MessageProcessor,
  basicCatalog,
} from "@copilotkit/a2ui";
import type { A2uiErrorPayload, OutboundMessage } from "@copilotkit/a2ui";
import {
  basicDomCatalog,
  injectBasicCatalogStyles,
  renderSurface,
} from "@copilotkit/a2ui/dom";
import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { A2UI_BASIC_AGENT_ID } from "../lib/agent";
import { splitReply } from "../lib/a2ui-fences";
import type { SplitReply } from "../lib/a2ui-fences";
import "../styles/a2ui-client.css";

const STARTERS = [
  "Help me book a table for dinner",
  "Make a packing checklist for a weekend hike",
  "Plan a trip: pick dates, a budget and the kind of stay",
];

/** The basic catalog the agent may use, as the JSON Schema of each component. */
const CATALOG_CONTEXT = {
  description: "A2UI basic catalog v1.0 components (name: props JSON Schema)",
  value: Object.fromEntries(BASIC_COMPONENTS.map((c) => [c.name, c.schema])),
};

let logId = 0;

/** A message of the conversation: its prose, and the A2UI lines of a reply. */
interface Reply extends SplitReply {
  id: string;
  role: "assistant" | "user";
}

interface LogEntry {
  id: number;
  kind: "action" | "error";
  text: string;
}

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
  useAgentContext(CATALOG_CONTEXT);
  const { agent } = useAgent({ agentId: A2UI_BASIC_AGENT_ID });
  const { copilotkit } = useCopilotKit();
  const [processor, setProcessor] = useState<MessageProcessor>();
  const [log, setLog] = useState<LogEntry[]>([]);
  const [draft, setDraft] = useState("");
  const surfacesRef = useRef<HTMLDivElement>(null);
  const processed = useRef(new Set<string>());
  const send = useRef<(text: string) => void>(() => {});

  send.current = (text: string) => {
    if (agent.isRunning) return;
    agent.addMessage({ id: crypto.randomUUID(), role: "user", content: text });
    void copilotkit.runAgent({ agent });
  };

  // One processor per page. It renders each surface into its own element.
  useEffect(() => {
    const host = surfacesRef.current;
    if (!host) return;
    injectBasicCatalogStyles(document);
    const addLog = (kind: LogEntry["kind"], text: string) =>
      setLog((entries) => [...entries, { id: logId++, kind, text }]);
    const next = new MessageProcessor([basicCatalog], undefined, {
      outboundListener: (message: OutboundMessage) => {
        if ("action" in message) {
          addLog("action", JSON.stringify(message.action.context));
          send.current(JSON.stringify(message));
        }
      },
    });
    const rendered = new Map<string, { dispose(): void }>();
    const created = next.onSurfaceCreated((surface) => {
      const element = document.createElement("div");
      element.className = "a2ui-client__surface";
      host.append(element);
      rendered.set(
        surface.id,
        renderSurface(surface, element, { components: basicDomCatalog }),
      );
    });
    const deleted = next.onSurfaceDeleted((id) => {
      rendered.get(id)?.dispose();
      rendered.delete(id);
    });
    const errors = next.model.onError.subscribe((error: A2uiErrorPayload) =>
      addLog("error", `${error.code}: ${error.message}`),
    );
    processed.current = new Set();
    setProcessor(next);
    return () => {
      created.unsubscribe();
      deleted.unsubscribe();
      errors.unsubscribe();
      for (const surface of rendered.values()) surface.dispose();
      host.replaceChildren();
      next.dispose();
    };
  }, []);

  const replies = agent.messages.flatMap((message): Reply[] => {
    if (message.role === "assistant" && typeof message.content === "string") {
      return [
        {
          id: message.id,
          role: "assistant",
          ...splitReply(message.id, message.content),
        },
      ];
    }
    if (message.role === "user" && typeof message.content === "string") {
      return [
        {
          id: message.id,
          role: "user",
          prose: userText(message.content),
          lines: [],
        },
      ];
    }
    return [];
  });

  // Feed every complete A2UI line to the processor once, as it streams in.
  useEffect(() => {
    if (!processor) return;
    for (const reply of replies) {
      for (const line of reply.lines) {
        if (processed.current.has(line.key)) continue;
        processed.current.add(line.key);
        try {
          processor.processMessages(JSON.parse(line.json));
        } catch {
          setLog((entries) => [
            ...entries,
            {
              id: logId++,
              kind: "error",
              text: `Not JSON: ${line.json.slice(0, 80)}`,
            },
          ]);
        }
      }
    }
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (!text) return;
    setDraft("");
    send.current(text);
  };

  return (
    <main className="a2ui-client">
      <header className="a2ui-client__header">
        <h1>A2UI client</h1>
        <p>
          The agent writes A2UI v1.0 with the basic catalog.{" "}
          <code>@copilotkit/a2ui</code> renders it with plain DOM, and each
          click goes back to the agent as an A2UI action.
        </p>
      </header>
      <section className="a2ui-client__transcript" aria-label="Conversation">
        {replies.map((reply) =>
          reply.prose ? (
            <p
              key={reply.id}
              className={`a2ui-client__message a2ui-client__message--${reply.role}`}
            >
              {reply.prose}
            </p>
          ) : null,
        )}
        {agent.isRunning ? (
          <p className="a2ui-client__status">Agent is writing…</p>
        ) : null}
      </section>
      <div
        ref={surfacesRef}
        className="a2ui-client__surfaces"
        aria-label="Agent UI"
      />
      {replies.length === 0 ? (
        <div className="a2ui-client__starters">
          {STARTERS.map((starter) => (
            <button
              key={starter}
              type="button"
              onClick={() => send.current(starter)}
            >
              {starter}
            </button>
          ))}
        </div>
      ) : null}
      <form className="a2ui-client__composer" onSubmit={submit}>
        <label htmlFor="a2ui-client-input" className="a2ui-client__label">
          Message
        </label>
        <input
          id="a2ui-client-input"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="Ask for something with a UI"
        />
        <button type="submit" disabled={agent.isRunning}>
          Send
        </button>
      </form>
      <section className="a2ui-client__log" aria-label="Outbound A2UI">
        <h2>Sent to the agent and errors</h2>
        {log.length === 0 ? <p>Nothing yet.</p> : null}
        <ol>
          {log.map((entry) => (
            <li key={entry.id} data-kind={entry.kind}>
              <strong>{entry.kind}</strong> <code>{entry.text}</code>
            </li>
          ))}
        </ol>
      </section>
    </main>
  );
}

/** A user message that is an A2UI action shows as the action's name. */
function userText(content: string) {
  try {
    const parsed: unknown = JSON.parse(content);
    if (parsed && typeof parsed === "object" && "action" in parsed) {
      const action = (parsed as { action: { name?: unknown } }).action;
      return `[A2UI action: ${String(action.name)}]`;
    }
  } catch {
    // Plain text.
  }
  return content;
}
