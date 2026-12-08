import { describe, expect, it } from "vitest";
import { OPENUI_LANG_FORMAT_ID, openuiLang } from "../formats/openui-lang";
import type {
  GenerativeUIFormatContext,
  GenerativeUIFormatOutput,
} from "../format";
import type { GenerativeUIManifest } from "../types";
import { validateOperation } from "../validate-operation";

function createManifest(overrides: Partial<GenerativeUIManifest> = {}) {
  const manifest: GenerativeUIManifest = {
    catalogId: "shop",
    components: {
      Card: {
        parameterOrder: ["title", "children"],
        props: { type: "object", properties: { title: { type: "string" } } },
        slots: { children: "multiple" },
      },
      Text: {
        props: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
        },
      },
      Button: {
        parameterOrder: ["label", "press"],
        props: { type: "object", properties: { label: { type: "string" } } },
        events: { press: { parameters: { type: "object" } } },
      },
    },
    functions: {},
    targets: [
      { id: "chat", kind: "chat" },
      { id: "sidebar", kind: "inline" },
    ],
    surfaces: {},
    ...overrides,
  };
  return manifest;
}

/**
 * A program with an empty line, a string with `\"` and `\\` escapes in
 * OpenUI Lang, and a "Q" that the args text sends as a `Q` escape.
 */
const program = [
  'root = Card("Hi", [note, buy])',
  "",
  'note = Text("Say \\"yes\\" to Quiet \\\\ now")',
  '$name = "Ada"',
  'buy = Button("Buy", @ToAssistant("buy"))',
  "",
].join("\n");

/** The outputs of the program above, for a new surface "s1". */
const programOutputs = [
  {
    operation: {
      version: "1.0",
      createSurface: { surfaceId: "s1", catalogId: "shop" },
    },
  },
  {
    operation: {
      version: "1.0",
      updateComponents: {
        surfaceId: "s1",
        components: [
          {
            id: "root",
            component: "Card",
            title: "Hi",
            children: ["note", "buy"],
          },
        ],
      },
    },
  },
  {
    operation: {
      version: "1.0",
      updateComponents: {
        surfaceId: "s1",
        components: [
          { id: "note", component: "Text", text: 'Say "yes" to Quiet \\ now' },
        ],
      },
    },
  },
  {
    operation: {
      version: "1.0",
      updateDataModel: { surfaceId: "s1", path: "/name", value: "Ada" },
    },
  },
  {
    operation: {
      version: "1.0",
      updateComponents: {
        surfaceId: "s1",
        components: [
          {
            id: "buy",
            component: "Button",
            label: "Buy",
            press: {
              event: { name: "ToAssistant", context: { message: "buy" } },
            },
          },
        ],
      },
    },
  },
];

const noSurfaceIdReason =
  'statement not applied: the render_ui args have no "surfaceId"';

/** The `render_ui` args text, with each "Q" sent as the escape `Q`. */
function argsText(args: Record<string, string>) {
  return JSON.stringify(args).replaceAll("Q", "\\u0051");
}

/** Cuts `text` into parts of `size` characters. */
function chunks(text: string, size: number) {
  const parts: string[] = [];
  for (let i = 0; i < text.length; i += size) {
    parts.push(text.slice(i, i + size));
  }
  return parts;
}

/** Pushes each delta into a new translator, then ends it. */
function translate(
  context: Omit<GenerativeUIFormatContext, "manifest">,
  deltas: string[],
  manifest = createManifest(),
) {
  const translator = openuiLang().createTranslator({ ...context, manifest });
  const outputs: GenerativeUIFormatOutput[] = [];
  let target: string | undefined;
  for (const delta of deltas) {
    const result = translator.push(delta);
    target = result.target ?? target;
    outputs.push(...result.outputs);
  }
  return { target, outputs, end: translator.end() };
}

/**
 * Validates each output in order, the way the engine does: a surface that
 * an earlier operation created is known to the next ones.
 */
function validateAll(outputs: GenerativeUIFormatOutput[]) {
  const manifest = createManifest();
  const knownSurfaces = new Set<string>();
  return outputs.map((output) => {
    if ("rejected" in output) return { ok: false, reason: output.rejected };
    const { operation } = output;
    const result = validateOperation(operation, {
      manifest,
      knownSurfaces,
      functions: manifest.functions,
    });
    if (result.ok && "createSurface" in operation) {
      knownSurfaces.add(operation.createSurface.surfaceId);
    }
    return result;
  });
}

describe("openuiLang()", () => {
  it("describes the render_ui tool with target, surfaceId and program", () => {
    const format = openuiLang();
    expect(format.id).toBe(OPENUI_LANG_FORMAT_ID);
    expect(OPENUI_LANG_FORMAT_ID).toBe("openui-lang");
    expect(format.fence).toBe("openui");
    expect(format.tool?.name).toBe("render_ui");
    expect(format.tool?.description).toContain("OpenUI Lang program");
    const parameters = format.tool?.parameters(createManifest());
    expect(parameters?.required).toEqual(["target", "surfaceId", "program"]);
    expect(parameters?.properties).toMatchObject({
      target: { type: "string", enum: ["chat", "sidebar"] },
      surfaceId: { type: "string" },
      program: { type: "string" },
    });
  });

  it("gives the guide of the asked transport", () => {
    const format = openuiLang();
    const toolGuide = format.prompt(createManifest(), "tool");
    const markdownGuide = format.prompt(createManifest(), "markdown");
    expect(toolGuide).toContain("render_ui");
    expect(toolGuide).not.toContain("```openui");
    expect(markdownGuide).toContain("```openui");
    expect(markdownGuide).not.toContain("render_ui");
  });

  describe("tool transport", () => {
    const surfaceIdFirst = argsText({
      target: "chat",
      surfaceId: "s1",
      program,
    });
    const surfaceIdLast = argsText({
      target: "chat",
      program,
      surfaceId: "s1",
    });

    it.each([
      ["surfaceId first, in one push", surfaceIdFirst, surfaceIdFirst.length],
      ["surfaceId first, one char per push", surfaceIdFirst, 1],
      ["surfaceId first, 3 chars per push", surfaceIdFirst, 3],
      ["surfaceId last, one char per push", surfaceIdLast, 1],
      ["surfaceId last, 7 chars per push", surfaceIdLast, 7],
    ])(
      "applies each statement one time (%s), with escapes cut at any point",
      (_, text, size) => {
        const { target, outputs, end } = translate(
          { transport: "tool" },
          chunks(text, size),
        );
        expect(target).toBe("chat");
        expect(outputs).toEqual(programOutputs);
        expect(validateAll(outputs).every((result) => result.ok)).toBe(true);
        expect(end).toEqual({ outputs: [], truncated: false });
      },
    );

    it("applies each complete line while the program still streams", () => {
      const cut = surfaceIdFirst.indexOf("$name");
      const translator = openuiLang().createTranslator({
        transport: "tool",
        manifest: createManifest(),
      });
      expect(translator.push(surfaceIdFirst.slice(0, cut)).outputs).toEqual(
        programOutputs.slice(0, 3),
      );
      expect(translator.push(surfaceIdFirst.slice(cut)).outputs).toEqual(
        programOutputs.slice(3),
      );
    });

    it("holds the lines until surfaceId arrives", () => {
      const cut = surfaceIdLast.indexOf('"surfaceId"');
      const translator = openuiLang().createTranslator({
        transport: "tool",
        manifest: createManifest(),
      });
      expect(translator.push(surfaceIdLast.slice(0, cut)).outputs).toEqual([]);
      expect(translator.push(surfaceIdLast.slice(cut)).outputs).toEqual(
        programOutputs,
      );
    });

    it("rejects the held lines at the end when surfaceId never arrives", () => {
      const text = argsText({ target: "chat", program });
      const { outputs, end } = translate({ transport: "tool" }, [text]);
      expect(outputs).toEqual([]);
      expect(end).toEqual({
        outputs: [
          { rejected: noSurfaceIdReason },
          { rejected: noSurfaceIdReason },
          { rejected: noSurfaceIdReason },
          { rejected: noSurfaceIdReason },
        ],
        truncated: false,
      });
    });

    it("applies a last line that has no newline at the end", () => {
      const text = argsText({
        target: "chat",
        surfaceId: "s1",
        program: 'root = Card("Hi", [note, buy])\n$name = "Ada"',
      });
      const { outputs, end } = translate({ transport: "tool" }, [text]);
      expect(outputs).toEqual(programOutputs.slice(0, 2));
      expect(end).toEqual({
        outputs: [programOutputs[3]],
        truncated: false,
      });
    });

    it("does not apply an unfinished last line and reports the args as truncated", () => {
      const text = argsText({
        target: "chat",
        surfaceId: "s1",
        program: 'root = Card("Hi", [note, buy])\n$name = "Ada Lovelace"',
      });
      const cut = text.indexOf(" Lovelace");
      const { outputs, end } = translate({ transport: "tool" }, [
        text.slice(0, cut),
      ]);
      expect(outputs).toEqual(programOutputs.slice(0, 2));
      expect(end).toEqual({ outputs: [], truncated: true });
    });

    it("does not report truncated args when the args have no program", () => {
      const text = argsText({ target: "chat", surfaceId: "s1" });
      const { outputs, end } = translate({ transport: "tool" }, [text]);
      expect(outputs).toEqual([]);
      expect(end).toEqual({ outputs: [], truncated: false });
    });

    it("sends no createSurface for a surface that exists", () => {
      const manifest = createManifest({
        surfaces: { s1: { target: "chat" } },
      });
      const { outputs } = translate(
        { transport: "tool" },
        [surfaceIdFirst],
        manifest,
      );
      expect(outputs).toEqual(programOutputs.slice(1));
    });

    it("sends createSurface again for a surface whose createSurface failed", () => {
      const manifest = createManifest({
        surfaces: { s1: { target: "chat", status: "failed" } },
      });
      const { outputs } = translate(
        { transport: "tool" },
        [surfaceIdFirst],
        manifest,
      );
      expect(outputs).toEqual(programOutputs);
    });
  });

  describe("markdown transport", () => {
    it("turns a streamed fence body into valid operations", () => {
      const { outputs, end } = translate(
        { transport: "markdown", fallbackSurfaceId: "s1" },
        chunks(program, 5),
      );
      expect(outputs).toEqual(programOutputs);
      expect(validateAll(outputs).every((result) => result.ok)).toBe(true);
      expect(end).toEqual({ outputs: [], truncated: false });
    });

    it("applies a last line that has no newline at the end", () => {
      const { outputs, end } = translate(
        { transport: "markdown", fallbackSurfaceId: "s1" },
        ['root = Card("Hi", [note, buy])\n$name = "Ada"'],
      );
      expect(outputs).toEqual(programOutputs.slice(0, 2));
      expect(end).toEqual({ outputs: [programOutputs[3]], truncated: false });
    });

    it("rejects every statement when the fence has no surface id", () => {
      const { outputs, end } = translate({ transport: "markdown" }, [program]);
      const rejected =
        "statement not applied: the openui fence has no surface id";
      expect(outputs).toEqual([
        { rejected },
        { rejected },
        { rejected },
        { rejected },
      ]);
      expect(end.outputs).toEqual([]);
    });
  });
});
