import type { MemoryRealtimeStatus } from "@copilotkit/core";
import { nothing, render } from "lit";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import { describe, expect, it } from "vitest";
import { createLearningState } from "./state.js";
import { renderLearningView } from "./view.js";

const noop = () => undefined;

function renderIndicator(status: MemoryRealtimeStatus): HTMLElement {
  const host = document.createElement("div");
  render(
    renderLearningView(
      {
        state: { ...createLearningState(), memoriesRealtimeStatus: status },
        enabled: true,
        setupPrompt: nothing,
        colorScheme: "light",
        lockIcon: unsafeHTML(""),
        talkToEngineerUrl: "https://example.test/engineer",
        intelligenceSignupUrl: "https://example.test/signup",
        loadErrorAdvice: undefined,
      },
      {
        talkToEngineer: noop,
        signUpForIntelligence: noop,
        recallQueryChanged: noop,
        recallSubmitted: noop,
        recallCleared: noop,
      },
    ),
    host,
  );
  const indicator = host.querySelector<HTMLElement>(".cpk-learning-realtime");
  if (!indicator) throw new Error("Missing realtime indicator");
  return indicator;
}

describe("Learning realtime indicator", () => {
  // The user channel is live, but the project channel is reconnecting. That
  // is neither "live" nor "offline".
  it("shows a distinct 'degraded' state when only the project channel is down", () => {
    const indicator = renderIndicator("degraded");

    expect(indicator.textContent).toContain("degraded");
    expect(indicator.textContent).not.toContain("offline");
    expect(indicator.textContent).not.toContain("live");
    expect(indicator.getAttribute("data-realtime-status")).toBe("degraded");
    expect(indicator.getAttribute("title")).toContain("out of date");
  });

  it("keeps the other states unchanged", () => {
    expect(renderIndicator("connected").textContent).toContain("live");
    expect(renderIndicator("connecting").textContent).toContain("reconnecting");
    expect(renderIndicator("unavailable").textContent).toContain("offline");
    expect(renderIndicator("unavailable").hasAttribute("title")).toBe(false);
  });
});
