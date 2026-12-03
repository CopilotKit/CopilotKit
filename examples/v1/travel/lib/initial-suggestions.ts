import type { StaticSuggestionsConfig } from "@copilotkit/react-core/v2";

/** Offers opening prompts without running the domain graph as a suggestion agent. */
export const initialSuggestions: StaticSuggestionsConfig = {
  consumerAgentId: "travel",
  available: "before-first-message",
  suggestions: [
    {
      title: "Plan a weekend in Lisbon",
      message: "Plan a weekend in Lisbon with good food and a sunset view.",
    },
    {
      title: "Add a museum to my Paris trip",
      message: "Add the Musée d'Orsay to my Paris trip.",
    },
    {
      title: "Delete my NYC trip",
      message: "Delete my business trip to NYC.",
    },
  ],
};
