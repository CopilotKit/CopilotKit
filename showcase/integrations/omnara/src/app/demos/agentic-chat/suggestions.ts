"use client";

import { useConfigureSuggestions } from "@copilotkit/react-core/v2";
import { useFixturePreview } from "@/lib/fixture-preview";
import { fixtureSuggestions } from "@/lib/fixture-suggestions";

// @region[configure-suggestions]
export function useAgenticChatSuggestions() {
  const fixturePreview = useFixturePreview();
  useConfigureSuggestions({
    suggestions: fixturePreview
      ? fixtureSuggestions["agentic-chat"]
      : [
          {
            title: "Write a sonnet",
            message: "Write a short sonnet about AI.",
          },
          {
            title: "Tell me a joke",
            message: "Tell me a one-line joke.",
          },
          {
            title: "Is 17 prime?",
            message: "Walk me through whether 17 is prime.",
          },
        ],
    available: "always",
  });
}
// @endregion[configure-suggestions]
