import { describe, expect, it } from "vitest";
import { A2UI_CHILD_LIST_REF } from "../child-refs";
import { buildOpenUILangPrompt } from "../formats/openui-lang/prompt";
import type {
  GenerativeUIComponentManifest,
  GenerativeUIManifest,
} from "../types";

const card: GenerativeUIComponentManifest = {
  description: "A box around its children",
  parameterOrder: ["children", "title"],
  props: {
    type: "object",
    properties: {
      title: { type: "string" },
      children: { $ref: A2UI_CHILD_LIST_REF },
    },
    required: ["children"],
  },
  slots: { children: "multiple", header: "single" },
  events: { onClick: { description: "The user clicks", parameters: {} } },
};

const textField: GenerativeUIComponentManifest = {
  description:
    'A text input. Bind value with { "@path": "/email" } to read it.',
  props: {
    type: "object",
    properties: {
      label: { type: "string" },
      size: { enum: ["sm", "md"] },
      count: { type: "integer" },
    },
    required: ["label"],
  },
};

const badge: GenerativeUIComponentManifest = {
  props: { type: "object", properties: { tone: { enum: ["info", "warn"] } } },
};

function createManifest(
  overrides: Partial<GenerativeUIManifest> = {},
): GenerativeUIManifest {
  return {
    catalogId: "test-catalog",
    components: { Card: card, TextField: textField, Badge: badge },
    functions: {
      openUrl: {
        description: "Opens an http(s) URL in a new tab. Only from an event",
        parameters: { description: "{ url: string }", type: "object" },
      },
      addToCart: {
        description: "Adds the item to the cart",
        parameters: {
          type: "object",
          properties: { sku: { type: "string" }, qty: { type: "number" } },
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

/** The lines of the example program in a guide. None without an example. */
function exampleLines(guide: string) {
  const match = /\nExample:\n([\s\S]*?)\n\n/.exec(guide);
  return match ? match[1].split("\n") : [];
}

describe("buildOpenUILangPrompt", () => {
  it("writes one signature per component, in argument order", () => {
    const guide = buildOpenUILangPrompt(createManifest(), "tool");

    expect(guide).toContain(
      "- Card(children: Component[], title?: string, header?: Component, onClick?: Action) - A box around its children",
    );
    expect(guide).toContain(
      '- TextField(label: string, size?: "sm" | "md", count?: number) - A text input.',
    );
    expect(guide).toContain('- Badge(tone?: "info" | "warn")\n');
  });

  it("writes catalog bindings as state variables", () => {
    const guide = buildOpenUILangPrompt(createManifest(), "tool");

    expect(guide).toContain("Bind value with $email to read it.");
    expect(guide).not.toContain("@path");
  });

  it("builds the example from components of the manifest", () => {
    const guide = buildOpenUILangPrompt(createManifest(), "tool");

    expect(exampleLines(guide)).toEqual([
      'root = Card([textField, badge], "Title", onClick=@ToAssistant("onClick"))',
      'textField = TextField("Label")',
      "badge = Badge()",
    ]);
  });

  it("teaches named args to skip an optional arg, and never null", () => {
    const guide = buildOpenUILangPrompt(createManifest(), "tool");

    expect(guide).toContain(
      "To skip an optional arg, give the args after it by name: Name(a, b, key=value).",
    );
    expect(guide).toContain("Never write null to skip an arg.");
    for (const line of exampleLines(guide)) {
      expect(line).not.toContain("null");
    }
  });

  it("uses the first component as the root when no component takes children", () => {
    const guide = buildOpenUILangPrompt(
      createManifest({ components: { TextField: textField, Badge: badge } }),
      "tool",
    );

    expect(exampleLines(guide)).toEqual(['root = TextField("Label")']);
  });

  it("leaves out the example when the manifest has no components", () => {
    const guide = buildOpenUILangPrompt(
      createManifest({ components: {} }),
      "tool",
    );

    expect(guide).not.toContain("Example:");
    expect(guide).toContain(
      "### Components\nAn arg with ? is optional.\n- none",
    );
  });

  it("tells the tool transport to call render_ui with a program and to send only the changes", () => {
    const guide = buildOpenUILangPrompt(createManifest(), "tool");

    expect(guide).toContain(
      'Call `render_ui` with:\n{"target":"<target id>","surfaceId":"<surface id>","program":"<statements>"}',
    );
    expect(guide).toContain(
      "Send only the statements that change, with the same names.",
    );
    expect(guide).toContain("`root = null` deletes the surface.");
    expect(guide).not.toContain("```openui");
  });

  it("tells the markdown transport to write an openui fence that names its target", () => {
    const guide = buildOpenUILangPrompt(createManifest(), "markdown");

    expect(guide).toContain(
      "Write the UI in a ```openui code fence, between normal markdown prose.",
    );
    expect(guide).toContain(
      "put target=<id> after the language: ```openui target=sidebar",
    );
    expect(guide).toContain(
      "In the fence, write one statement per line and nothing else.",
    );
    expect(guide).not.toContain("render_ui");
  });

  it("lists the targets", () => {
    const guide = buildOpenUILangPrompt(createManifest(), "markdown");

    expect(guide).toContain(
      '### Targets\n- "chat" (in the chat transcript)\n- "sidebar" (an area of the app; only Card): The panel on the right',
    );
  });

  it("lists the existing surfaces with their user values and rejected statements", () => {
    const guide = buildOpenUILangPrompt(
      createManifest({
        surfaces: {
          form1: {
            target: "chat",
            dataModel: { email: "ada@example.com" },
            rejected: ['line 3: "Foo" is not a component'],
          },
        },
      }),
      "tool",
    );

    expect(guide).toContain(
      'Rejected statements were dropped: send them again, fixed.\n- "form1" (target "chat")\n  user values: {"email":"ada@example.com"}\n  rejected: line 3: "Foo" is not a component',
    );
  });

  it("lists the syntax that is not supported", () => {
    const guide = buildOpenUILangPrompt(createManifest(), "tool");

    expect(guide).toContain(
      "Not supported, never write them: Query, Mutation, @Run, @Filter, @Sort, @Count, @Sum, @Each and other built-in functions, a ? b : c, +, more than one action in one event.",
    );
  });

  it("lists the app functions as actions with positional args, without the built-ins", () => {
    const guide = buildOpenUILangPrompt(createManifest(), "tool");

    expect(guide).toContain(
      "### Functions\n- @addToCart(sku: string, qty?: number) - Adds the item to the cart\n\n",
    );
    expect(guide).toContain('- @OpenUrl("https://example.com"): opens the URL');
    expect(guide).not.toContain("@openUrl");
  });

  it("leaves out the functions when no app function can run from an event", () => {
    const guide = buildOpenUILangPrompt(
      createManifest({
        functions: {
          notify: {
            allowedCallers: "agentOnly",
            parameters: { type: "object", properties: {} },
          },
        },
      }),
      "tool",
    );

    expect(guide).not.toContain("### Functions");
    expect(guide).not.toContain("runs an app function");
    expect(guide).not.toContain("@notify");
  });
});
