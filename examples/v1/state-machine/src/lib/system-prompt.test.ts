import { describe, expect, test } from "vitest";

import { START_NEW_ORDER } from "./stages/handoffs";
import { stageInstructions, systemPrompt } from "./system-prompt";

describe("stageInstructions", () => {
  test("ends the build-car instruction after its final complete sentence", () => {
    expect(stageInstructions.buildCar).toMatch(/just show them\.$/);
  });

  test("tells the agent to answer financing questions before choosing a tool", () => {
    expect(stageInstructions.sellFinancing).toContain(
      "Answer the user's questions and then call",
    );
  });

  test("keeps the agent from starting over while it confirms an order", () => {
    expect(stageInstructions.confirmOrder).toContain(
      `Do not call '${START_NEW_ORDER}' until the user has confirmed or cancelled this order`,
    );
  });

  test("uses a complete fallback instruction", () => {
    expect(systemPrompt).toContain("let them know that they cannot do that");
  });
});
