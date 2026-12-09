import { useConfigureSuggestions } from "@copilotkit/react-core/v2";
import { fixtureSuggestions } from "@/lib/fixture-suggestions";

export function useFrontendToolsSuggestions() {
  useConfigureSuggestions({
    suggestions: fixtureSuggestions["frontend-tools"],
    available: "always",
  });
}
