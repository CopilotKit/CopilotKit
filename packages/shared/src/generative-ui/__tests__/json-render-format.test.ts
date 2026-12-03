import { describe, expect, it } from "vitest";
import { JSON_RENDER_FORMAT_ID, jsonRender } from "../formats/json-render";
import type {
  GenerativeUIFormatContext,
  GenerativeUIFormatOutput,
} from "../format";
import type { A2UIOperation, GenerativeUIManifest } from "../types";
import { validateOperation } from "../validate-operation";

const manifest: GenerativeUIManifest = {
  catalogId: "shop",
  components: {
    Card: {
      props: {
        type: "object",
        properties: { title: { type: "string" } },
      },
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
      props: { type: "object", properties: { label: { type: "string" } } },
      events: { onClick: { parameters: { type: "object" } } },
    },
  },
  functions: {},
  targets: [
    { id: "chat", kind: "chat" },
    { id: "sidebar", kind: "inline" },
  ],
  surfaces: {},
};

/** A full spec: state, root, a card with a text and a button. */
const patches = [
  { op: "add", path: "/state", value: { plan: "pro", name: "Ada" } },
  { op: "add", path: "/root", value: "main" },
  {
    op: "add",
    path: "/elements/main",
    value: {
      type: "Card",
      props: { title: { $template: "Hi ${/name}" } },
      children: ["note", "buy"],
    },
  },
  {
    op: "add",
    path: "/elements/note",
    value: {
      type: "Text",
      props: { text: { $state: "/name" } },
      visible: { $state: "/plan", eq: "pro" },
    },
  },
  {
    op: "add",
    path: "/elements/buy",
    value: {
      type: "Button",
      props: { label: "Buy" },
      on: { onClick: { action: "buy", params: { name: { $state: "/name" } } } },
    },
  },
];

/** What the spec above becomes, one line for each operation. */
const specOperations = [
  "createSurface s1",
  "updateDataModel s1 /",
  "updateComponents s1 root",
  "updateComponents s1 note",
  "updateComponents s1 buy",
];

const fenceBody = `${patches.map((patch) => JSON.stringify(patch)).join("\n")}\n`;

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
) {
  const translator = jsonRender().createTranslator({ ...context, manifest });
  const outputs: GenerativeUIFormatOutput[] = [];
  let target: string | undefined;
  for (const delta of deltas) {
    const result = translator.push(delta);
    target = result.target ?? target;
    outputs.push(...result.outputs);
  }
  return { target, outputs, end: translator.end() };
}

/** One line for an operation: its kind, its surface, and what it changes. */
function describeOperation(operation: A2UIOperation) {
  if ("createSurface" in operation) {
    return `createSurface ${operation.createSurface.surfaceId}`;
  }
  if ("updateDataModel" in operation) {
    const { surfaceId, path } = operation.updateDataModel;
    return `updateDataModel ${surfaceId} ${path}`;
  }
  if ("updateComponents" in operation) {
    const { surfaceId, components } = operation.updateComponents;
    return `updateComponents ${surfaceId} ${components.map((c) => c.id).join(",")}`;
  }
  return Object.keys(operation).join(",");
}

function operationsOf(outputs: GenerativeUIFormatOutput[]) {
  return outputs.flatMap((output) =>
    "operation" in output ? [output.operation] : [],
  );
}

/**
 * Validates each output in order, the way the engine does: a surface that
 * an earlier operation created is known to the next ones.
 */
function validateAll(outputs: GenerativeUIFormatOutput[]) {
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

describe("jsonRender()", () => {
  it("describes the render_ui tool with target, surfaceId and patches", () => {
    const format = jsonRender();
    expect(format.id).toBe(JSON_RENDER_FORMAT_ID);
    expect(format.fence).toBe("json-render");
    expect(format.tool?.name).toBe("render_ui");
    const parameters = format.tool?.parameters(manifest);
    expect(parameters?.required).toEqual(["target", "surfaceId", "patches"]);
    expect(parameters?.properties).toMatchObject({
      target: { type: "string", enum: ["chat", "sidebar"] },
      surfaceId: { type: "string" },
      patches: { type: "array", items: { type: "object" } },
    });
    expect(format.tool?.description).not.toMatch(/A2UI/);
  });

  describe("tool transport", () => {
    it.each([
      ["before", { target: "chat", surfaceId: "s1", patches }],
      ["after", { target: "chat", patches, surfaceId: "s1" }],
    ])(
      "turns streamed args with surfaceId %s the patches into valid operations",
      (_, args) => {
        const { target, outputs, end } = translate(
          { transport: "tool" },
          chunks(JSON.stringify(args), 7),
        );
        expect(target).toBe("chat");
        expect(operationsOf(outputs).map(describeOperation)).toEqual(
          specOperations,
        );
        expect(validateAll(outputs).every((result) => result.ok)).toBe(true);
        expect(end).toEqual({ outputs: [], truncated: false });
      },
    );

    it("holds patches until surfaceId arrives", () => {
      const text = JSON.stringify({ target: "chat", patches, surfaceId: "s1" });
      const cut = text.indexOf('"surfaceId"');
      const translator = jsonRender().createTranslator({
        transport: "tool",
        manifest,
      });
      expect(translator.push(text.slice(0, cut)).outputs).toEqual([]);
      const rest = translator.push(text.slice(cut)).outputs;
      expect(operationsOf(rest).map(describeOperation)).toEqual(specOperations);
    });

    it("rejects the held patches at the end when surfaceId never arrives", () => {
      const text = JSON.stringify({
        target: "chat",
        patches: patches.slice(0, 2),
      });
      const { outputs, end } = translate({ transport: "tool" }, [text]);
      expect(outputs).toEqual([]);
      expect(end.outputs).toEqual([
        {
          rejected: 'patch not applied: the render_ui args have no "surfaceId"',
        },
        {
          rejected: 'patch not applied: the render_ui args have no "surfaceId"',
        },
      ]);
    });

    it("does not apply an unfinished last patch and reports the args as truncated", () => {
      const text = JSON.stringify({ target: "chat", surfaceId: "s1", patches });
      const cut = text.indexOf('"Button"');
      const { outputs, end } = translate({ transport: "tool" }, [
        text.slice(0, cut),
      ]);
      expect(operationsOf(outputs).map(describeOperation)).toEqual(
        specOperations.slice(0, -1),
      );
      expect(end).toEqual({ outputs: [], truncated: true });
    });
  });

  describe("markdown transport", () => {
    it("turns a streamed fence body into valid operations", () => {
      const { outputs, end } = translate(
        { transport: "markdown", fallbackSurfaceId: "s1" },
        chunks(fenceBody, 5),
      );
      expect(operationsOf(outputs).map(describeOperation)).toEqual(
        specOperations,
      );
      expect(validateAll(outputs).every((result) => result.ok)).toBe(true);
      expect(end).toEqual({ outputs: [], truncated: false });
    });

    it("does not apply an unfinished last line, and rejects it at the end", () => {
      const cut = fenceBody.indexOf('"Button"');
      const { outputs, end } = translate(
        { transport: "markdown", fallbackSurfaceId: "s1" },
        chunks(fenceBody.slice(0, cut), 5),
      );
      expect(operationsOf(outputs).map(describeOperation)).toEqual(
        specOperations.slice(0, -1),
      );
      expect(end).toEqual({
        outputs: [{ rejected: "patch is not valid JSON" }],
        truncated: false,
      });
    });

    it("rejects every patch when the fence has no surface id", () => {
      const { outputs, end } = translate({ transport: "markdown" }, [
        fenceBody,
      ]);
      const rejected =
        "patch not applied: the json-render fence has no surface id";
      expect(outputs).toEqual(patches.map(() => ({ rejected })));
      expect(end.outputs).toEqual([]);
    });
  });

  it("gives an unknown element type to the validator, which rejects it", () => {
    const body = [
      { op: "add", path: "/root", value: "main" },
      { op: "add", path: "/elements/main", value: { type: "Mystery" } },
    ]
      .map((patch) => JSON.stringify(patch))
      .join("\n");
    const { outputs, end } = translate(
      { transport: "markdown", fallbackSurfaceId: "s1" },
      [body],
    );
    expect(validateAll([...outputs, ...end.outputs])).toEqual([
      { ok: true },
      {
        ok: false,
        reason: 'component "root": unknown component "Mystery"',
      },
    ]);
  });
});
