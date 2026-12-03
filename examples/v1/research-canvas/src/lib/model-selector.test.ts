import { expect, test } from "vitest";
import { enabledModels, normalizeModel } from "./model-selector";

const all = ["openai", "anthropic", "google_genai"] as const;

test.each(all)("keeps the enabled %s model", (model) => {
  expect(normalizeModel(model, all)).toBe(model);
});

test.each([null, "", "crewai", "unknown"])(
  "falls back to the first enabled model for %s",
  (model) => {
    expect(normalizeModel(model, all)).toBe("openai");
  },
);

test("a model that is not enabled falls back to an enabled one", () => {
  expect(normalizeModel("anthropic", ["openai"])).toBe("openai");
  expect(normalizeModel("openai", ["google_genai"])).toBe("google_genai");
});

test.each([
  [undefined, ["openai"]],
  ["", ["openai"]],
  ["crewai", ["openai"]],
  ["openai, anthropic", ["openai", "anthropic"]],
  ["google_genai,openai,google_genai", ["google_genai", "openai"]],
])("NEXT_PUBLIC_RESEARCH_MODELS=%j enables %j", (setting, expected) => {
  expect(enabledModels(setting)).toEqual(expected);
});
