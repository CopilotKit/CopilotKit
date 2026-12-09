import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  buildGenerativeUIMarkdownGuidelines,
  generativeUIGuideFeatures,
} from "@copilotkit/shared";
import { createGenerativeUI } from "@copilotkit/shared/generative-ui";
import { createGenerativeUIDispatcher } from "../dispatcher";
import {
  buildGenerativeUIEnvelope,
  buildGenerativeUIManifest,
  envelopeOptionsFor,
} from "../manifest";
import { GenerativeUISurfaceManager } from "../surface-manager";

const Noop = () => null;
const ui = createGenerativeUI({
  id: "app",
  components: {
    Button: { component: Noop, props: z.object({ label: z.string() }) },
  },
});

function engine() {
  const manager = new GenerativeUISurfaceManager(ui);
  const dispatcher = createGenerativeUIDispatcher({
    getDeclared: () => ui.functions,
  });
  return { ui, manager, dispatcher };
}

/** The `instructions` of the inline catalog of the envelope. */
function instructionsOf(
  envelope: ReturnType<typeof buildGenerativeUIEnvelope>,
) {
  return envelope["1.0"].inlineCatalogs?.[0]?.instructions;
}

describe("the instructions of the envelope of a run", () => {
  it("sends the A2UI markdown guide on the markdown transport", () => {
    const runtime = engine();
    const manifest = buildGenerativeUIManifest(runtime, "t1");
    const guide = buildGenerativeUIMarkdownGuidelines(
      generativeUIGuideFeatures(manifest),
    );

    const envelope = buildGenerativeUIEnvelope(
      runtime,
      "t1",
      envelopeOptionsFor({ transport: "markdown" }),
    );

    expect(instructionsOf(envelope)).toBe(guide);
    expect(instructionsOf(envelope)).toContain("```a2ui");
  });

  it("sends no instructions on the tool transport", () => {
    const envelope = buildGenerativeUIEnvelope(
      engine(),
      "t1",
      envelopeOptionsFor({ transport: "tool" }),
    );

    expect(instructionsOf(envelope)).toBeUndefined();
  });

  it("keeps instructions that the caller gives", () => {
    const envelope = buildGenerativeUIEnvelope(engine(), "t1", {
      ...envelopeOptionsFor({ transport: "markdown" }),
      instructions: "custom guide",
    });

    expect(instructionsOf(envelope)).toBe("custom guide");
  });
});
