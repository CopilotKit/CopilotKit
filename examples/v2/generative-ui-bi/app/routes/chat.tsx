import {
  CopilotChat,
  CopilotKitProvider,
  useConfigureSuggestions,
} from "@copilotkit/react-core/v2";
import { biUI } from "@copilotkit/react-core/v2/generative-ui";
import type {
  GenerativeUIChatSurfaceProps,
  GenerativeUIConfig,
} from "@copilotkit/react-core/v2/generative-ui";
import { Header } from "#app/components/header.tsx";

// The agent draws its answers with the BI catalog: the standard components
// plus KpiCard, TrendChart, Ranking, Drivers, GoalProgress, Breakdown,
// DataTable, DataView, FilterBar and SourceNote.
const generativeUI: GenerativeUIConfig = { ui: biUI };

/** One question per kind of answer, so every BI component is one click away. */
export const SUGGESTIONS = [
  {
    title: "Bookings last quarter",
    message: "What were our bookings last quarter?",
  },
  {
    title: "Trend vs last year",
    message:
      "How have monthly bookings trended this year compared with last year?",
  },
  {
    title: "Top 5 products",
    message: "What are our top 5 products by bookings this year?",
  },
  {
    title: "Why did EMEA drop?",
    message: "Why did EMEA bookings drop in Q3 2026 compared with Q2?",
  },
  {
    title: "On track for Q4?",
    message: "Are we on track to hit our Q4 2026 bookings target?",
  },
  {
    title: "Marketing budget",
    message:
      "How is the 2026 marketing budget split across lines? Let me adjust it.",
  },
  {
    title: "Deals over $100k",
    message: "Show every deal over $100k that closed in Q3 2026.",
  },
  {
    title: "Region chart or table",
    message:
      "Show bookings by region for 2026 so I can switch between a chart and the exact numbers.",
  },
  {
    title: "Churn by segment, filterable",
    message: "Show monthly churn rate for 2026 and let me filter by segment.",
  },
];

/**
 * The chat card of a surface. Like the default card, plus the reasons when
 * the agent sent something the catalog refused, so whoever runs the demo can
 * see why a part is missing.
 */
function SurfaceCard({
  surfaceId,
  error,
  rejected,
  children,
}: GenerativeUIChatSurfaceProps) {
  return (
    <div
      data-generative-ui-chat-surface={surfaceId}
      className="my-2 w-full rounded-xl border border-gray-200 p-3"
    >
      {children}
      {error ? (
        <details role="alert" className="mt-2 text-xs text-red-600">
          <summary>Part of this UI couldn't be shown.</summary>
          <ul data-rejected="" className="mt-1 list-disc pl-5">
            {rejected.map((entry) => (
              <li key={`${entry.index}-${entry.reason}`}>
                Operation {entry.index}: {entry.reason}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

function Suggestions() {
  useConfigureSuggestions(
    { suggestions: SUGGESTIONS, available: "always" },
    [],
  );
  return null;
}

export default function ChatPage() {
  return (
    <CopilotKitProvider
      runtimeUrl="/api/copilotkit"
      enableInspector={false}
      generativeUI={generativeUI}
    >
      <div className="flex h-dvh flex-col">
        <Header />
        <main className="mx-auto flex min-h-0 w-full max-w-4xl flex-1 flex-col">
          <div className="bi-chat">
            <Suggestions />
            <CopilotChat generativeUISurface={SurfaceCard} />
          </div>
        </main>
      </div>
    </CopilotKitProvider>
  );
}
