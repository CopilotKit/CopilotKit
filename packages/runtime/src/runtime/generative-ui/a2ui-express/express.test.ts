import { createA2uiAdapter, toA2uiCatalog } from "@standard_ui/a2ui";
import { exportA2UICatalogFromManifest } from "@copilotkit/shared/generative-ui";
import { describe, expect, it } from "vitest";
import { expressAdapter } from "./index";
import { signatures } from "./catalog";

const catalog = exportA2UICatalogFromManifest({
  catalogId: "test",
  components: {
    Column: { props: {}, slots: { children: "multiple" } },
    Text: {
      description: "Show text",
      props: {
        properties: { text: { type: "string", description: "The title" } },
        required: ["text"],
      },
    },
    Button: {
      props: {
        properties: {
          disabled: { type: "boolean" },
          label: { type: "string" },
        },
        required: ["label"],
      },
      events: { onClick: { parameters: {} } },
      parameterOrder: ["label", "onClick", "disabled"],
    },
    Field: {
      props: {
        properties: { value: { type: "string" }, checks: { type: "array" } },
      },
    },
  },
  functions: {
    required: { parameters: { properties: { value: {} } } },
    regex: { parameters: { properties: { value: {}, pattern: {} } } },
    format: {
      description: "Format a value",
      parameters: {
        properties: { value: {}, precision: {} },
        required: ["value"],
        additionalProperties: true,
      },
    },
    save: { parameters: { properties: { name: {}, component: {} } } },
  },
});
const adapter = expressAdapter(
  catalog,
  createA2uiAdapter({ catalogs: [toA2uiCatalog(catalog)] }),
)["~standard-ui"];

function parse(text: string, size = 1) {
  const parser = adapter.parser!();
  for (let i = 0; i < text.length; i += size)
    parser.push(text.slice(i, i + size));
  return parser.end();
}

function output(result: ReturnType<typeof parse>) {
  if (!("value" in result)) throw new Error(JSON.stringify(result.issues));
  return result.value;
}

describe("A2UI Express", () => {
  it("teaches the same argument order it uses to compile the catalog", () => {
    const { components, functions } = signatures(catalog);
    expect(components.get("Column")?.refs).toEqual([
      { path: ["children"], kind: "multiple" },
    ]);
    expect(components.get("Button")?.names).toEqual([
      "label",
      "onClick",
      "disabled",
    ]);
    expect(components.get("Button")?.text).toBe(
      "Button(label, onClick?, disabled?)\n  onClick — Action",
    );
    expect(components.get("Text")?.text).toBe(
      "Text(text)\nShow text\n  text — The title",
    );
    expect(functions.get("format")?.text).toBe(
      "format(value, precision?)\nFormat a value",
    );
    expect(functions.get("format")?.extra).toBe(true);
    expect(functions.get("save")?.text).toBe("save(name?, component?)");
    expect(functions.get("save")?.extra).toBe(false);
    const guide = adapter.instructions!();
    expect(guide).toContain("Button(label, onClick?, disabled?)");
    expect(guide).toContain("Text(text)\nShow text\n  text — The title");
    expect(guide).toContain("format(value, precision?)\nFormat a value");
    expect(guide).toContain("children — ChildList");
    expect(guide).toContain('Event("submit"');
    expect(guide).toContain("_template($/items, item)");
    expect(guide).toContain("checks=[?required");
    expect(guide).not.toContain("undefined");
  });

  it("compiles nested components, forward references, functions and data without executing model code", async () => {
    const program = [
      'surface("shop") # one surface',
      '$/form/name = "Ada"',
      "$/form/n = -1.25e2",
      '$/a~1b/~0 = [true, false, null, 0, {key:"value"}]',
      "root = Column([",
      '  title, Button("Buy", Event("buy", {"product": $/form/name}, userMessage="Buy")),',
      '  Button("Disabled", _, true), Button(label="Save",onClick=save($/form/name)),',
      "])",
      'title = Text(format($/form/n, precision=2, currency="EUR"))',
    ].join("\n");
    const name = { "@path": "/form/name" };
    const result = parse(program);
    expect(result).toEqual({
      value: [
        {
          version: "1.0",
          createSurface: {
            surfaceId: "shop",
            catalogId: "test",
            dataModel: {
              form: { name: "Ada", n: -125 },
              "a/b": { "~": [true, false, null, 0, { key: "value" }] },
            },
            components: [
              {
                id: "root",
                component: "Column",
                children: [
                  "title",
                  "root_children_1",
                  "root_children_2",
                  "root_children_3",
                ],
              },
              {
                id: "root_children_1",
                component: "Button",
                label: "Buy",
                onClick: {
                  event: {
                    name: "buy",
                    context: { product: name },
                    userMessage: "Buy",
                  },
                },
              },
              {
                id: "root_children_2",
                component: "Button",
                label: "Disabled",
                disabled: true,
              },
              {
                id: "root_children_3",
                component: "Button",
                label: "Save",
                onClick: { functionCall: { "@call": "save", args: { name } } },
              },
              {
                id: "title",
                component: "Text",
                text: {
                  "@call": "format",
                  args: {
                    value: { "@path": "/form/n" },
                    precision: 2,
                    currency: "EUR",
                  },
                },
              },
            ],
          },
        },
      ],
    });
    expect(await adapter.validate(program)).toEqual(result);
    expect(adapter.toCore(output(result))).toMatchObject({
      value: {
        root: "root",
        components: {
          root_children_1: {
            handlers: {
              onClick: [
                {
                  do: "emit",
                  name: "buy",
                  params: { product: { $bind: "/form/name" } },
                },
              ],
            },
          },
        },
      },
    });
  });

  it("keeps concurrent calls independent and publishes immutable snapshots after complete statements", () => {
    const a = adapter.parser!();
    const b = adapter.parser!();
    expect(a.push('$/state/name = "Ada"\nroot = Col')).toEqual({
      partial: true,
    });
    expect(b.push('root = Text("Hi')).toEqual({ partial: true });
    const first = a.push("umn([heading])");
    expect(first).toEqual({
      partial: true,
      document: [
        {
          version: "1.0",
          createSurface: {
            catalogId: "test",
            surfaceId: "main",
            components: [
              { id: "root", component: "Column", children: ["heading"] },
            ],
            dataModel: { state: { name: "Ada" } },
          },
        },
      ],
    });
    expect(b.push('")')).toMatchObject({
      document: [{ createSurface: { components: [{ text: "Hi" }] } }],
    });
    expect(
      a.push(
        '\nheading = Text("a ) and # inside text")\n$/state/name = "Bea"\n',
      ),
    ).toMatchObject({
      document: [{ createSurface: { dataModel: { state: { name: "Bea" } } } }],
    });
    expect(first.document).toMatchObject([
      { createSurface: { dataModel: { state: { name: "Ada" } } } },
    ]);
    expect(output(a.end())).toMatchObject([
      {
        createSurface: {
          components: [
            { id: "root" },
            { id: "heading", text: "a ) and # inside text" },
          ],
        },
      },
    ]);
    expect(output(b.end())).toMatchObject([
      { createSurface: { components: [{ text: "Hi" }] } },
    ]);
  });

  it("handles raw strings, escapes, separators and triple quotes at arbitrary chunk boundaries", () => {
    const input =
      'root = Column([a,b,c,d]); a = Text("escaped\\n\\"")\r\nb = Text(r"raw\\n")\nc = Text("""\n"a")\n#hi""")\nd = Text(r"""a\\b\nc""")';
    const expected = [
      {
        createSurface: {
          components: [
            { id: "root" },
            { text: 'escaped\n"' },
            { text: "raw\\n" },
            { text: '\n"a")\n#hi' },
            { text: "a\\b\nc" },
          ],
        },
      },
    ];
    for (let size = 1; size <= input.length; size++)
      expect(output(parse(input, size))).toMatchObject(expected);
  });

  it("compiles template paths and checks with implicit values", () => {
    const result = parse(
      'root = Column(_template($/items, row))\nrow = Field($email, checks=[?required, ?regex(".*@", "Invalid")])',
    );
    const value = { "@path": "email" };
    expect(output(result)).toMatchObject([
      {
        createSurface: {
          components: [
            { id: "root", children: { path: "/items", componentId: "row" } },
            {
              id: "row",
              value,
              "@checks": [
                {
                  condition: { "@call": "required", args: { value } },
                  message: "Required check failed",
                },
                {
                  condition: {
                    "@call": "regex",
                    args: { value, pattern: ".*@" },
                  },
                  message: "Invalid",
                },
              ],
            },
          ],
        },
      },
    ]);
  });

  it("includes the last unterminated data assignment and supports an empty relative binding", () => {
    expect(output(parse("root=Text($)\n$/price = 12.50"))).toMatchObject([
      {
        createSurface: {
          components: [{ text: { "@path": "" } }],
          dataModel: { price: 12.5 },
        },
      },
    ]);
  });

  it.each([
    ["", "Expected a root component"],
    ["other=Text(1)", "Expected a root component"],
    ["root=Missing()", "Unknown component Missing"],
    ['root = Text("Hi")\nroot = Text("Bye")', "Duplicate component root"],
    ["root=Column([absent])", "Missing component absent"],
    ["root=Text(noSuchFunction())", "Unknown function noSuchFunction"],
    ["root=Field($x, [?bad])", "Unknown check bad"],
    ['root=Text("x",text="y")', "Invalid or duplicate argument text"],
    ["root=Text(1,2)", "Invalid or duplicate argument 2"],
    ["root=Text(bad=1)", "Invalid or duplicate argument bad"],
    ["root=Text(", "Incomplete Express statement"],
    ['root=Text("unclosed)', "Invalid Express token"],
    ["root=Text())", "Invalid Express nesting"],
    ["root=Column(_template(1,2))", "Expected _template"],
    ["root=Column(_template($/items,1))", "Expected _template"],
    ["root=Column(_template({},row))", "Expected _template"],
    ["root=Column(_template(1,row))", "Expected _template"],
    ["root=Text(1e999)", "Invalid number"],
    ['surface("s")\nsurface("t")', "Expected one surface"],
    ["surface(2)", "Expected surface id"],
    ["root Text(1)", "Expected ="],
    ["$/__proto__/bad = 1", "Invalid Express key __proto__"],
    ['$/x = {"constructor":false}', "Invalid Express key constructor"],
    ['prototype=Text("x")', "Invalid Express key prototype"],
    ["$/x = 1 unexpected", "Unexpected token unexpected"],
    ["1 = Text(2)", "Expected component id"],
    ["root=Text(,)", "Expected a value"],
    ["root=Text(" + "[".repeat(64), "Invalid Express nesting"],
  ])("rejects %s", (program, message) => {
    expect(parse(program).issues).toEqual([
      { code: "PARSE_ERROR", message: expect.stringContaining(message) },
    ]);
  });

  it("rejects non-text input and handles the nesting limit", async () => {
    expect(
      (await adapter.validate({ ui: 'root=Text("oops")' })).issues,
    ).toEqual([{ code: "PARSE_ERROR", message: "Expected a root component" }]);
    expect(
      parse('root=Text("ok")\n$/x=' + "[".repeat(64) + "]".repeat(64)).issues,
    ).toBeUndefined();
  });

  it("delegates cycle checks to A2UI and keeps the first error on a failed stream", () => {
    expect(parse("root=Column([root])").issues).toMatchObject([
      { code: "INTEGRITY_ERROR" },
    ]);
    const stream = adapter.parser!();
    stream.push("root=Unknown()");
    expect(stream.push('root=Text("ok")')).toEqual({ partial: true });
    expect(stream.end().issues).toEqual([
      { code: "PARSE_ERROR", message: "Unknown component Unknown" },
    ]);
  });
});
