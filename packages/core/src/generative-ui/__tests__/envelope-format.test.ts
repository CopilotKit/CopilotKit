import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  buildGenerativeUIMarkdownGuidelines,
  GENERATIVE_UI_MARKDOWN_GUIDELINES_DESCRIPTION,
  generativeUIGuideFeatures,
} from "@copilotkit/shared";
import {
  a2ui,
  createGenerativeUI,
  jsonRender,
} from "@copilotkit/shared/generative-ui";
import { createGenerativeUIDispatcher } from "../dispatcher";
import {
  buildGenerativeUIEnvelope,
  buildGenerativeUIManifest,
  envelopeOptionsFor,
  markdownGuideDescriptionOf,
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

describe("the envelope of a run and the format", () => {
  it("sends the guide of the markdown format as the instructions", () => {
    const runtime = engine();
    const format = jsonRender();
    const options = envelopeOptionsFor({
      transport: "markdown",
      sendContext: false,
      format,
    });

    const envelope = buildGenerativeUIEnvelope(runtime, "t1", options);

    const manifest = buildGenerativeUIManifest(runtime, "t1");
    expect(instructionsOf(envelope)).toBe(format.prompt(manifest, "markdown"));
    expect(instructionsOf(envelope)).not.toContain("```a2ui");
  });

  it("sends the A2UI markdown guide for a2ui() and for no format", () => {
    const runtime = engine();
    const manifest = buildGenerativeUIManifest(runtime, "t1");
    const guide = buildGenerativeUIMarkdownGuidelines(
      generativeUIGuideFeatures(manifest),
    );

    const withA2UI = buildGenerativeUIEnvelope(
      runtime,
      "t1",
      envelopeOptionsFor({ transport: "markdown", format: a2ui() }),
    );
    const withNone = buildGenerativeUIEnvelope(
      runtime,
      "t1",
      envelopeOptionsFor({ transport: "markdown" }),
    );

    expect(instructionsOf(withA2UI)).toBe(guide);
    expect(instructionsOf(withNone)).toBe(guide);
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
      ...envelopeOptionsFor({ transport: "markdown", format: jsonRender() }),
      instructions: "custom guide",
    });

    expect(instructionsOf(envelope)).toBe("custom guide");
  });
});

describe("the description of the markdown guide", () => {
  it("names the fence of the format", () => {
    const description = markdownGuideDescriptionOf(jsonRender());

    expect(description).toContain("```json-render");
    expect(description).not.toContain("a2ui");
  });

  it("keeps the A2UI description for a2ui() and for no format", () => {
    expect(markdownGuideDescriptionOf(a2ui())).toBe(
      GENERATIVE_UI_MARKDOWN_GUIDELINES_DESCRIPTION,
    );
    expect(markdownGuideDescriptionOf(undefined)).toBe(
      GENERATIVE_UI_MARKDOWN_GUIDELINES_DESCRIPTION,
    );
  });
});
