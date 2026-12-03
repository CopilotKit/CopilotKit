import { describe, expect, it } from "vitest";
import { A2UI_CHILD_LIST_REF } from "../child-refs";
import { buildJsonRenderPrompt } from "../formats/json-render/prompt";
import type {
  GenerativeUIComponentManifest,
  GenerativeUIManifest,
} from "../types";

const card: GenerativeUIComponentManifest = {
  description: "A box around its children",
  props: {
    type: "object",
    properties: {
      title: { type: "string", description: "The heading" },
      children: { $ref: A2UI_CHILD_LIST_REF },
    },
  },
  slots: { children: "multiple" },
  events: {
    onClick: { description: "The user clicks the card", parameters: {} },
  },
};

const textField: GenerativeUIComponentManifest = {
  description: 'A text input. Bind value with { "@path": "/x" } to read it.',
  props: {
    type: "object",
    properties: {
      value: { type: "string" },
      checks: {
        type: "array",
        description:
          'For example {"@call":"required","args":{"value":{"@path":"/x"}}}',
      },
    },
    required: ["value"],
  },
};

function createManifest(
  overrides: Partial<GenerativeUIManifest> = {},
): GenerativeUIManifest {
  return {
    catalogId: "test-catalog",
    components: { Card: card, TextField: textField },
    functions: {
      addToCart: {
        description: "Adds the item to the cart",
        parameters: {
          type: "object",
          properties: { sku: { type: "string" } },
          required: ["sku"],
        },
      },
    },
    targets: [
      { id: "chat", kind: "chat" },
      {
        id: "sidebar",
        kind: "inline",
        description: "The panel on the right",
        components: ["Card"],
      },
    ],
    surfaces: {},
    ...overrides,
  };
}

describe("buildJsonRenderPrompt", () => {
  it.each(["tool", "markdown"] as const)(
    "lists every component and target for the %s transport",
    (transport) => {
      const guide = buildJsonRenderPrompt(createManifest(), transport);

      expect(guide).toContain("- Card: A box around its children");
      expect(guide).toContain("- TextField: A text input.");
      expect(guide).toContain('- "chat" (in the chat transcript)');
      expect(guide).toContain(
        '- "sidebar" (an area of the app; only Card): The panel on the right',
      );
    },
  );

  it("tells the tool transport to call render_ui with a patches array", () => {
    const guide = buildJsonRenderPrompt(createManifest(), "tool");

    expect(guide).toContain(
      'Call `render_ui` with:\n{"target":"<target id>","surfaceId":"<surface id>","patches":[<patch>, ...]}',
    );
    expect(guide).not.toContain("```json-render");
  });

  it("tells the markdown transport to write a json-render fence with one patch per line", () => {
    const guide = buildJsonRenderPrompt(createManifest(), "markdown");

    expect(guide).toContain("```json-render target=sidebar");
    expect(guide).toContain("write one patch per line (JSONL)");
    expect(guide).not.toContain("render_ui");
  });

  it("writes catalog bindings and calls as json-render expressions", () => {
    const guide = buildJsonRenderPrompt(createManifest(), "tool");

    expect(guide).toContain(
      'A text input. Bind value with { "$bindState": "/x" } to read it.',
    );
    expect(guide).toContain(
      'checks?: unknown[] - For example {"$computed":"required","args":{"value":{"$state":"/x"}}}',
    );
    expect(guide).not.toMatch(/A2UI|@path|@call/i);
  });

  it("puts children of a multiple slot in children, not in a prop", () => {
    const guide = buildJsonRenderPrompt(createManifest(), "tool");

    expect(guide).toContain(
      '- Card: A box around its children\n  title?: string - The heading\n  takes "children": element ids\n  on: onClick (The user clicks the card)',
    );
  });

  it("teaches a slot that is not children as a prop of element ids", () => {
    const frame: GenerativeUIComponentManifest = {
      props: { type: "object", properties: {} },
      slots: { header: "single", tabs: "multiple", panels: "multiple" },
    };
    const guide = buildJsonRenderPrompt(
      createManifest({ components: { Frame: frame } }),
      "tool",
    );

    expect(guide).toContain(
      "- Frame\n  header?: elementId - a prop with the id of one element\n  tabs?: elementId[] - a prop with a list of element ids\n  panels?: elementId[] - a prop with a list of element ids",
    );
    expect(guide).toContain('"props":{"header":"title-1"}');
  });

  it("teaches events by the names in the component list", () => {
    const guide = buildJsonRenderPrompt(createManifest(), "tool");

    expect(guide).toContain(
      '"<event>" is an event name from the "on:" line of the component',
    );
  });

  it("tells the model to set state for every path that a condition reads", () => {
    const guide = buildJsonRenderPrompt(createManifest(), "markdown");

    expect(guide).toContain(
      'Set a starting value in "state" for every path that a condition reads, also in "visible" and "$cond".',
    );
  });

  it("tells the tool transport to replace whole elements of an existing surface", () => {
    const guide = buildJsonRenderPrompt(createManifest(), "tool");

    expect(guide).toContain(
      "A path inside an element, such as /elements/<id>/props/title, works only for an element that you add in the same call.",
    );
    expect(guide).toContain(
      'When you replace the root element of an existing surface, send "/root" again in the same call.',
    );
  });

  it("teaches visible and watch", () => {
    const guide = buildJsonRenderPrompt(createManifest(), "tool");

    expect(guide).toContain('- "visible": a condition.');
    expect(guide).toContain('- "watch": {"/path":{"action":"<name>"');
  });

  it("leaves out the function rules when the manifest has no functions", () => {
    const guide = buildJsonRenderPrompt(
      createManifest({ functions: {} }),
      "tool",
    );

    expect(guide).not.toContain('{"$computed":"<function>"');
    expect(guide).not.toContain("### Functions");
    expect(guide).not.toContain("runs that function in the browser");
  });

  it("lists the functions and the function rules when the manifest has functions", () => {
    const guide = buildJsonRenderPrompt(createManifest(), "tool");

    expect(guide).toContain(
      "### Functions\n- addToCart({ sku: string }): Adds the item to the cart",
    );
    expect(guide).toContain('{"$computed":"<function>","args":{...}}');
    expect(guide).toContain("runs that function in the browser");
  });

  it("leaves out the on and repeat rules when no component has events or a multiple slot", () => {
    const guide = buildJsonRenderPrompt(
      createManifest({ components: { TextField: textField } }),
      "tool",
    );

    expect(guide).not.toContain('"on":');
    expect(guide).not.toContain('"repeat":');
  });

  it("lists the existing surfaces with their user values and rejections", () => {
    const guide = buildJsonRenderPrompt(
      createManifest({
        surfaces: {
          cart: {
            target: "sidebar",
            dataModel: { qty: 2 },
            rejected: ["operation 1: unknown component Foo"],
          },
          old: { target: "chat", status: "deleted" },
        },
      }),
      "tool",
    );

    expect(guide).toContain(
      '- "cart" (target "sidebar")\n  user values: {"qty":2}\n  rejected: operation 1: unknown component Foo',
    );
    expect(guide).toContain(
      '- "old" (target "chat", deleted: never use this id again)',
    );
  });
});
