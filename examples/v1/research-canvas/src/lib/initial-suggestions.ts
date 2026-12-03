import type { StaticSuggestionsConfig } from "@copilotkit/react-core/v2";

/** Offers an opening prompt without running the domain graph as a suggestion agent. */
export const initialSuggestions: StaticSuggestionsConfig = {
  consumerAgentId: "research_agent",
  available: "before-first-message",
  suggestions: [
    {
      title: "How long do penguins live?",
      message: "How long do penguins live?",
    },
    {
      title: "What causes the northern lights?",
      message: "What causes the northern lights?",
    },
  ],
};
