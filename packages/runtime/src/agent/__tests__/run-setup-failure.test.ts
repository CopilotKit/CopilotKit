import { expect, it, vi } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import { BuiltInAgent } from "../index";
import { pairToolCalls } from "../converters/pair-tool-calls";
import { collectEvents, createDefaultInput } from "./agent-test-helpers";

vi.mock("../converters/pair-tool-calls", () => ({ pairToolCalls: vi.fn() }));

it.each([
  ["the model cannot be resolved", "nowhere/none", "Unknown provider"],
  ["the history cannot be paired", new MockLanguageModelV3(), "too deep"],
])("can run again after %s", async (_name, model, message) => {
  vi.mocked(pairToolCalls).mockImplementation(() => {
    throw new RangeError("too deep");
  });
  const agent = new BuiltInAgent({ model });
  const run = () => collectEvents(agent.run(createDefaultInput()));

  await expect(run()).rejects.toThrow(message);
  await expect(run()).rejects.toThrow(message);
});
