import { describe, expect, it } from "vitest";
import {
  argumentOrder,
  functionArgumentOrder,
} from "../formats/openui-lang/args";
import { parseStatement } from "../formats/openui-lang/parse";
import type { OpenUILangValue } from "../formats/openui-lang/parse";
import type { GenerativeUIComponentManifest } from "../types";

const str = (value: string): OpenUILangValue => ({ kind: "string", value });
const num = (value: number): OpenUILangValue => ({ kind: "number", value });
const ref = (...path: string[]): OpenUILangValue => ({ kind: "ref", path });
const NULL: OpenUILangValue = { kind: "null", value: null };

/** The value of a line that must parse. */
function valueOf(line: string) {
  const result = parseStatement(line);
  if (!result.ok)
    throw new Error(`expected "${line}" to parse: ${result.reason}`);
  return result.statement?.value;
}

/** The reason of a line that must not parse. */
function reasonOf(line: string) {
  const result = parseStatement(line);
  if (result.ok) throw new Error(`expected "${line}" not to parse`);
  return result.reason;
}

describe("parseStatement: statements", () => {
  it("reads a component call with refs as the whole statement", () => {
    expect(parseStatement("root = Stack([title, tbl])")).toEqual({
      ok: true,
      statement: {
        name: "root",
        isVariable: false,
        value: {
          kind: "call",
          name: "Stack",
          args: [{ kind: "array", items: [ref("title"), ref("tbl")] }],
        },
      },
    });
  });

  it("reads string args in order", () => {
    expect(valueOf('title = TextContent("Employees", "large-heavy")')).toEqual({
      kind: "call",
      name: "TextContent",
      args: [str("Employees"), str("large-heavy")],
    });
  });

  it("reads named args after the positional args", () => {
    expect(
      valueOf('t = TextField("Name", $name, placeholder="Your name", rows=2)'),
    ).toEqual({
      kind: "call",
      name: "TextField",
      args: [str("Name"), { kind: "variable", name: "name" }],
      named: [
        ["placeholder", str("Your name")],
        ["rows", num(2)],
      ],
    });
  });

  it("reads a call with named args only, and named args in an action", () => {
    expect(valueOf("c = Card(gap = 12)")).toEqual({
      kind: "call",
      name: "Card",
      args: [],
      named: [["gap", num(12)]],
    });
    expect(valueOf('b = Button("Go", @addToCart(qty=2))')).toEqual({
      kind: "call",
      name: "Button",
      args: [
        str("Go"),
        {
          kind: "action",
          name: "addToCart",
          args: [],
          named: [["qty", num(2)]],
        },
      ],
    });
  });

  it("reads a name that is not followed by = as a ref", () => {
    expect(valueOf("c = Card(title)")).toEqual({
      kind: "call",
      name: "Card",
      args: [ref("title")],
    });
  });

  it("reads nested inline calls and actions", () => {
    expect(
      valueOf(
        'form = Form("f", Buttons([Button("Ok", @ToAssistant("ok"))]), [])',
      ),
    ).toEqual({
      kind: "call",
      name: "Form",
      args: [
        str("f"),
        {
          kind: "call",
          name: "Buttons",
          args: [
            {
              kind: "array",
              items: [
                {
                  kind: "call",
                  name: "Button",
                  args: [
                    str("Ok"),
                    { kind: "action", name: "ToAssistant", args: [str("ok")] },
                  ],
                },
              ],
            },
          ],
        },
        { kind: "array", items: [] },
      ],
    });
  });

  it("reads an action with a variable and a number", () => {
    expect(valueOf("b = Button(@Set($count, 1))")).toEqual({
      kind: "call",
      name: "Button",
      args: [
        {
          kind: "action",
          name: "Set",
          args: [{ kind: "variable", name: "count" }, num(1)],
        },
      ],
    });
  });

  it("reads a list of strings", () => {
    expect(valueOf('names = ["Ava", "Marcus"]')).toEqual({
      kind: "array",
      items: [str("Ava"), str("Marcus")],
    });
  });

  it("reads variable statements without the $", () => {
    expect(parseStatement("$count = 3")).toEqual({
      ok: true,
      statement: { name: "count", isVariable: true, value: num(3) },
    });
    expect(parseStatement("$on = false")).toEqual({
      ok: true,
      statement: {
        name: "on",
        isVariable: true,
        value: { kind: "boolean", value: false },
      },
    });
  });

  it("reads true and null literals", () => {
    expect(valueOf("a = true")).toEqual({ kind: "boolean", value: true });
    expect(valueOf("a = null")).toEqual(NULL);
  });

  it("reads objects with bare and quoted keys in order", () => {
    expect(valueOf(`o = {a: 1, "b c": "x", 'd': [true]}`)).toEqual({
      kind: "object",
      entries: [
        ["a", num(1)],
        ["b c", str("x")],
        ["d", { kind: "array", items: [{ kind: "boolean", value: true }] }],
      ],
    });
  });

  it("reads an empty object", () => {
    expect(valueOf("o = {}")).toEqual({ kind: "object", entries: [] });
  });

  it("reads member refs as a path", () => {
    expect(valueOf("t = Table(tickets.rows.title)")).toEqual({
      kind: "call",
      name: "Table",
      args: [ref("tickets", "rows", "title")],
    });
  });

  it("reads negative numbers, decimals and exponents", () => {
    expect(valueOf("n = [-3, 0.5, -12.25, 1e3, 0]")).toEqual({
      kind: "array",
      items: [num(-3), num(0.5), num(-12.25), num(1000), num(0)],
    });
  });

  it("reads JSON escapes in double-quoted strings", () => {
    expect(valueOf('s = "a \\"b\\" \\n\\t\\\\ \\u00e9"')).toEqual(
      str('a "b" \n\t\\ é'),
    );
  });

  it("reads single-quoted strings with escapes", () => {
    expect(valueOf("s = 'it\\'s \"ok\"'")).toEqual(str(`it's "ok"`));
  });

  it("reads null args", () => {
    expect(valueOf('c = Card(null, "x")')).toEqual({
      kind: "call",
      name: "Card",
      args: [NULL, str("x")],
    });
  });

  it("accepts trailing commas in calls, lists and objects", () => {
    expect(valueOf('c = Card("a", [1, 2,], {k: 1,},)')).toEqual({
      kind: "call",
      name: "Card",
      args: [
        str("a"),
        { kind: "array", items: [num(1), num(2)] },
        { kind: "object", entries: [["k", num(1)]] },
      ],
    });
  });

  it("reads a call with no args", () => {
    expect(valueOf("d = Divider()")).toEqual({
      kind: "call",
      name: "Divider",
      args: [],
    });
  });

  it("accepts extra whitespace between every token", () => {
    expect(
      parseStatement("   $x   =  Card (  a . b ,  [ 1 ] , { k : 'v' } )   "),
    ).toEqual({
      ok: true,
      statement: {
        name: "x",
        isVariable: true,
        value: {
          kind: "call",
          name: "Card",
          args: [
            ref("a", "b"),
            { kind: "array", items: [num(1)] },
            { kind: "object", entries: [["k", str("v")]] },
          ],
        },
      },
    });
  });

  it("skips empty, blank and comment lines", () => {
    expect(parseStatement("")).toEqual({ ok: true, statement: null });
    expect(parseStatement("   \t ")).toEqual({ ok: true, statement: null });
    expect(parseStatement("  // root = Card()")).toEqual({
      ok: true,
      statement: null,
    });
  });
});

describe("parseStatement: errors", () => {
  it("rejects a ternary and names it", () => {
    expect(reasonOf("x = a ? b : c")).toBe(
      'ternaries ("a ? b : c") are not supported (column 7); write the value itself',
    );
  });

  it("rejects + with the column", () => {
    expect(reasonOf('x = "a" + name')).toBe(
      '"+" is not supported (column 9); write the whole string or number as one literal',
    );
  });

  it("rejects other operators", () => {
    expect(reasonOf("x = a >= b")).toBe(
      'operator ">=" is not supported (column 7)',
    );
    expect(reasonOf("x = -a")).toBe('operator "-" is not supported (column 5)');
    expect(reasonOf("x = a == b")).toBe(
      'operator "==" is not supported (column 7)',
    );
  });

  it("rejects a positional arg after a named arg", () => {
    expect(reasonOf('t = Text(size="lg", "Hi")')).toBe(
      "the arg at column 21 has no name, but it comes after a named arg; put the named args last",
    );
  });

  it("rejects a named arg given two times", () => {
    expect(reasonOf("t = Text(a=1, a=2)")).toBe(
      'the arg "a" at column 15 is given two times',
    );
  });

  it("rejects a named arg with no value", () => {
    expect(reasonOf("t = Text(size=)")).toBe(
      'unexpected ")" at column 15; a value is expected here',
    );
  });

  it("rejects a line with no =", () => {
    expect(reasonOf('Text("hi")')).toBe(
      'a statement must look like "name = Expression"; "=" is missing',
    );
  });

  it("rejects an unterminated string", () => {
    expect(reasonOf('x = Text("hi)')).toBe(
      'the string at column 10 has no closing "',
    );
    expect(reasonOf("x = 'hi")).toBe("the string at column 5 has no closing '");
  });

  it("rejects a bad escape", () => {
    expect(reasonOf('x = "a\\qb"')).toBe(
      '"\\q" at column 7 is not a valid escape in a string',
    );
    expect(reasonOf('x = "\\u12"')).toContain(
      '"\\u" at column 6 needs four hex digits',
    );
  });

  it("rejects unclosed brackets with the column of the opener", () => {
    expect(reasonOf('x = Card("a"')).toBe(
      '"(" at column 9 is not closed with ")"',
    );
    expect(reasonOf("x = [1, 2,")).toBe(
      '"[" at column 5 is not closed with "]"',
    );
    expect(reasonOf("x = {a: 1")).toBe(
      '"{" at column 5 is not closed with "}"',
    );
  });

  it("rejects a closer with no opener", () => {
    expect(reasonOf("x = Card())")).toBe(
      '")" at column 11 has no matching "("',
    );
    expect(reasonOf("x = [1]]")).toBe('"]" at column 8 has no matching "["');
  });

  it("rejects a wrong closer inside a list", () => {
    expect(reasonOf("x = [1)")).toBe(
      'expected "," or "]" at column 7, found ")"',
    );
  });

  it("rejects trailing junk after the value", () => {
    expect(reasonOf("a = B() C")).toBe(
      'unexpected "C" at column 9; a statement holds one value',
    );
  });

  it("rejects a missing comma between args", () => {
    expect(reasonOf("a = B(1 2)")).toBe(
      'expected "," or ")" at column 9, found "2"',
    );
  });

  it("rejects a bad name on the left", () => {
    expect(reasonOf("1a = B()")).toBe(
      '"1a" is not a valid name; a name is letters, digits and "_", does not start with a digit, and may start with "$"',
    );
    expect(reasonOf("a.b = 1")).toContain('"a.b" is not a valid name');
    expect(reasonOf("= 1")).toBe('the name before "=" is missing');
  });

  it("rejects an empty right side", () => {
    expect(reasonOf("a =   ")).toBe('the value after "=" is missing');
  });

  it("rejects an object entry with no value", () => {
    expect(reasonOf("a = {k:")).toBe("the line ends where a value is expected");
  });

  it("rejects a bad number", () => {
    expect(reasonOf("a = 3px")).toBe('"3px" at column 5 is not a valid number');
  });

  it("rejects an object key with no colon, and a key that is not a name", () => {
    expect(reasonOf("a = {k 1}")).toBe(
      'the key "k" at column 6 must be followed by ":"',
    );
    expect(reasonOf("a = {1: 2}")).toBe(
      "an object key must be a name or a string at column 6",
    );
  });

  it("rejects an action with no name or no args", () => {
    expect(reasonOf("a = B(@)")).toBe(
      '"@" at column 7 must be followed by an action name, like @ToAssistant("hi")',
    );
    expect(reasonOf("a = B(@Run)")).toBe(
      'the action "@Run" at column 7 needs arguments in "(...)"',
    );
  });

  it("rejects a member path that does not end in a name", () => {
    expect(reasonOf("a = b.")).toBe(
      '"." at column 6 must be followed by a name',
    );
  });

  it("rejects a $ with no name", () => {
    expect(reasonOf("a = $")).toBe(
      '"$" at column 5 must be followed by a name',
    );
  });

  it("caps a long quote in the reason at 40 characters", () => {
    const longName = `${"9".repeat(60)}x`;
    expect(reasonOf(`${longName} = B()`)).toBe(
      `"${"9".repeat(40)}..." is not a valid name; a name is letters, digits and "_", does not start with a digit, and may start with "$"`,
    );
  });
});

function component(
  overrides: Partial<GenerativeUIComponentManifest>,
): GenerativeUIComponentManifest {
  return { props: { type: "object", properties: {} }, ...overrides };
}

describe("argumentOrder", () => {
  it("puts parameterOrder first, then props, slots and events, once each", () => {
    const entry = component({
      parameterOrder: ["children", "title"],
      props: {
        type: "object",
        properties: { title: {}, size: {}, tone: {} },
      },
      slots: { children: "multiple", footer: "single" },
      events: { onClick: { parameters: { type: "object" } } },
    });
    expect(argumentOrder(entry)).toEqual([
      "children",
      "title",
      "size",
      "tone",
      "footer",
      "onClick",
    ]);
  });

  it("uses props, then slots, then events with no parameterOrder", () => {
    const entry = component({
      props: { type: "object", properties: { b: {}, a: {} } },
      slots: { child: "single" },
      events: { onPress: { parameters: { type: "object" } } },
    });
    expect(argumentOrder(entry)).toEqual(["b", "a", "child", "onPress"]);
  });

  it("drops a parameterOrder name that is not a prop, a slot or an event", () => {
    const entry = component({
      parameterOrder: ["ghost", "label"],
      props: { type: "object", properties: { label: {} } },
    });
    expect(argumentOrder(entry)).toEqual(["label"]);
  });

  it("reads slots and events only from their maps", () => {
    const entry = component({
      props: { type: "object" },
      slots: { items: "multiple" },
      events: { onSelect: { parameters: { type: "object" } } },
    });
    expect(argumentOrder(entry)).toEqual(["items", "onSelect"]);
  });
});

describe("functionArgumentOrder", () => {
  it("lists the parameter properties in order", () => {
    expect(
      functionArgumentOrder({
        parameters: { type: "object", properties: { url: {}, target: {} } },
      }),
    ).toEqual(["url", "target"]);
  });

  it("is empty when the parameters have no properties", () => {
    expect(functionArgumentOrder({ parameters: { type: "object" } })).toEqual(
      [],
    );
  });
});
