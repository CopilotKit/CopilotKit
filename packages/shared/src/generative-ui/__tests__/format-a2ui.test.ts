import { describe, expect, it } from "vitest";
import {
  buildGenerativeUIMarkdownGuidelines,
  generativeUIGuideFeatures,
} from "../../a2ui-prompts";
import { A2UI_FORMAT_ID, a2ui } from "../formats/a2ui";
import { buildGenerativeUIPrompt } from "../prompt";
import type {
  GenerativeUIFormatOutput,
  GenerativeUIFormatTransport,
} from "../format";
import type { GenerativeUIManifest } from "../types";

const manifest: GenerativeUIManifest = {
  catalogId: "shop",
  components: {
    ProductCard: {
      description: "One product.",
      props: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      },
    },
  },
  functions: {},
  targets: [
    { id: "chat", kind: "chat" },
    { id: "sidebar", kind: "inline" },
  ],
  surfaces: {},
};

const createOp = {
  version: "1.0",
  createSurface: { surfaceId: "s1" },
};
const updateOp = {
  version: "1.0",
  updateComponents: {
    surfaceId: "s1",
    components: [{ id: "root", component: "ProductCard", name: "Mug" }],
  },
};

function translatorFor(transport: GenerativeUIFormatTransport) {
  return a2ui().createTranslator({ transport, manifest });
}

/** Pushes each delta and collects every output and the last target. */
function pushAll(transport: GenerativeUIFormatTransport, deltas: string[]) {
  const translator = translatorFor(transport);
  const outputs: GenerativeUIFormatOutput[] = [];
  let target: string | undefined;
  for (const delta of deltas) {
    const result = translator.push(delta);
    target = result.target ?? target;
    outputs.push(...result.outputs);
  }
  return { target, outputs, end: translator.end() };
}

describe("a2ui()", () => {
  it("describes the render_ui tool for the targets of the manifest", () => {
    const format = a2ui();
    expect(format.id).toBe(A2UI_FORMAT_ID);
    expect(format.fence).toBe("a2ui");
    expect(format.tool?.name).toBe("render_ui");
    expect(format.tool?.parameters(manifest)).toEqual({
      type: "object",
      properties: {
        target: {
          type: "string",
          enum: ["chat", "sidebar"],
          description:
            'Where the surface is shown: "chat" or a named inline target.',
        },
        operations: {
          type: "array",
          description: "A2UI v1.0 operations, applied in order.",
          items: { type: "object" },
        },
      },
      required: ["target", "operations"],
    });
  });

  it("gives the tool guide for the tool transport and the markdown guide for markdown", () => {
    const format = a2ui();
    const toolGuide = format.prompt(manifest, "tool");
    const markdownGuide = format.prompt(manifest, "markdown");
    expect(toolGuide).toBe(buildGenerativeUIPrompt(manifest));
    expect(markdownGuide).toBe(
      buildGenerativeUIMarkdownGuidelines(generativeUIGuideFeatures(manifest)),
    );
    expect(toolGuide).not.toBe(markdownGuide);
  });
});

describe("a2ui() tool translator", () => {
  it("gives the target and each operation once it is complete", () => {
    const args = JSON.stringify({
      target: "sidebar",
      operations: [createOp, updateOp],
    });
    const cut = args.indexOf('"updateComponents"');
    const translator = translatorFor("tool");

    const first = translator.push(args.slice(0, cut));
    expect(first).toEqual({
      target: "sidebar",
      outputs: [{ operation: createOp }],
    });
    const second = translator.push(args.slice(cut));
    expect(second.outputs).toEqual([{ operation: updateOp }]);
    expect(translator.end()).toEqual({ outputs: [], truncated: false });
  });

  it("rejects an element that is not valid JSON", () => {
    const { outputs } = pushAll("tool", [
      '{"target":"chat","operations":[{"version":}]}',
    ]);
    expect(outputs).toEqual([{ rejected: "operation is not valid JSON" }]);
  });

  it("reports truncated when the args end inside an operation", () => {
    const { outputs, end } = pushAll("tool", [
      '{"target":"chat","operations":[',
      '{"version":"1.0","createSurface":{"surfaceId":',
    ]);
    expect(outputs).toEqual([]);
    expect(end).toEqual({ outputs: [], truncated: true });
  });
});

describe("a2ui() markdown translator", () => {
  it("gives one operation for each line, also for a line split across pushes", () => {
    const createLine = JSON.stringify(createOp);
    const { outputs, end } = pushAll("markdown", [
      createLine.slice(0, 10),
      `${createLine.slice(10)}\n\n`,
      JSON.stringify(updateOp),
    ]);
    expect(outputs).toEqual([{ operation: createOp }]);
    // The last line has no newline, so end() reads it.
    expect(end).toEqual({
      outputs: [{ operation: updateOp }],
      truncated: false,
    });
  });

  it("rejects a broken line and a line that is not an object, and keeps going", () => {
    const { outputs, end } = pushAll("markdown", [
      '{"version":"1.0",\n',
      "[1, 2]\n",
      `${JSON.stringify(createOp)}\n`,
      '{"version":"1.0","deleteSurface":',
    ]);
    expect(outputs).toEqual([
      { rejected: "operation is not valid JSON" },
      { rejected: "operation must be a JSON object" },
      { operation: createOp },
    ]);
    expect(end).toEqual({
      outputs: [{ rejected: "operation is not valid JSON" }],
      truncated: false,
    });
  });
});
