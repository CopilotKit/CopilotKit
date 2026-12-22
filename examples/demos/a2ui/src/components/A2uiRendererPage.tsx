import {
  CopilotChat,
  CopilotKitProvider,
  useConfigureSuggestions,
} from "@copilotkit/react-core";
import { a2uiRenderer } from "@copilotkit/a2ui/dom";
import {
  DynamicStringSchemaV1,
  createCatalog,
} from "@copilotkit/a2ui/react-catalog";
import { z } from "zod";
import { A2UI_BASIC_AGENT_ID } from "../lib/agent";
import { deskTheme } from "../lib/generative-ui";
import "../styles/a2ui-renderer.css";

const STARTERS = [
  "Show the status of my three latest orders",
  "Make a checklist for moving house, with a status on each step",
];

/**
 * The basic catalog plus one React component. The agent sees `StatusBadge`
 * next to Text, Button, Row and the rest.
 */
const catalog = createCatalog(
  {
    StatusBadge: {
      description: "A short status label, colored by its tone.",
      props: z.object({
        label: DynamicStringSchemaV1,
        tone: z.enum(["ok", "warn", "danger"]).default("ok"),
      }),
    },
  },
  {
    StatusBadge: ({ props }) => (
      <span className="status-badge" data-tone={props.tone}>
        {props.label}
      </span>
    ),
  },
  { includeBasicCatalog: true },
);

const GENERATIVE_UI = {
  renderer: a2uiRenderer({ catalog }),
  theme: deskTheme,
};

/**
 * CopilotChat with `generativeUI.renderer`: the agent calls `render_ui` with
 * A2UI 1.0 operations, and `@copilotkit/a2ui` draws them, custom React
 * components included.
 */
export function A2uiRendererPage() {
  return (
    <CopilotKitProvider
      runtimeUrl="/api/copilotkit"
      useSingleEndpoint={false}
      generativeUI={GENERATIVE_UI}
    >
      <main className="a2ui-renderer">
        <header>
          <h1>A2UI renderer</h1>
          <p>
            <code>generativeUI.renderer</code> draws the chat&apos;s views with{" "}
            <code>@copilotkit/a2ui</code>: the basic catalog plus a React{" "}
            <code>StatusBadge</code>.
          </p>
        </header>
        <Chat />
      </main>
    </CopilotKitProvider>
  );
}

function Chat() {
  useConfigureSuggestions({
    available: "before-first-message",
    suggestions: STARTERS.map((message) => ({ title: message, message })),
  });
  return <CopilotChat agentId={A2UI_BASIC_AGENT_ID} className="chat" />;
}
