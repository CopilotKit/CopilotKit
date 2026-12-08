import { describe, expect, it } from "vitest";
import { createOpenUILangSurfaceTranslator } from "../formats/openui-lang/translate";
import type { GenerativeUIFormatOutput } from "../format";
import type { A2UIComponentNode, GenerativeUIManifest } from "../types";
import { validateOperation } from "../validate-operation";

const manifest: GenerativeUIManifest = {
  catalogId: "shop",
  components: {
    Card: {
      parameterOrder: ["title", "children"],
      props: {
        type: "object",
        properties: { subtitle: { type: "string" }, title: { type: "string" } },
      },
      slots: { children: "multiple", footer: "single" },
    },
    Text: {
      props: { type: "object", properties: { text: { type: "string" } } },
    },
    Button: {
      parameterOrder: ["label", "press"],
      props: { type: "object", properties: { label: { type: "string" } } },
      events: { press: { parameters: { type: "object" } } },
    },
    TextField: {
      props: {
        type: "object",
        properties: { label: { type: "string" }, value: { type: "string" } },
      },
    },
    Table: {
      props: { type: "object", properties: { rows: { type: "array" } } },
    },
    Divider: { props: { type: "object", properties: {} } },
  },
  functions: {
    addToCart: {
      parameters: {
        type: "object",
        properties: { id: { type: "string" }, qty: { type: "number" } },
      },
    },
  },
  targets: [],
  surfaces: {},
};

function createTranslator(exists: boolean) {
  return createOpenUILangSurfaceTranslator({
    surfaceId: "s1",
    manifest,
    exists,
  });
}

function applyLines(
  translator: ReturnType<typeof createTranslator>,
  lines: string[],
) {
  const outputs: GenerativeUIFormatOutput[] = [];
  for (const line of lines) outputs.push(...translator.apply(line));
  return outputs;
}

/** The outputs of `lines` on a surface that exists. */
function applyExisting(...lines: string[]) {
  return applyLines(createTranslator(true), lines);
}

const createSurface = {
  operation: {
    version: "1.0",
    createSurface: { surfaceId: "s1", catalogId: "shop" },
  },
};

function updateComponents(...components: A2UIComponentNode[]) {
  return {
    operation: {
      version: "1.0",
      updateComponents: { surfaceId: "s1", components },
    },
  };
}

function updateDataModel(path: string, value: unknown) {
  return {
    operation: {
      version: "1.0",
      updateDataModel: { surfaceId: "s1", path, value },
    },
  };
}

/** The `press` binding of a Button whose event arg is `action`. */
function pressOf(action: string, ...setup: string[]) {
  const outputs = applyExisting(...setup, `b = Button("Go", ${action})`);
  const last = outputs.at(-1);
  if (last === undefined || !("operation" in last)) {
    throw new Error(`expected an operation, got ${JSON.stringify(last)}`);
  }
  if (!("updateComponents" in last.operation)) {
    throw new Error("expected updateComponents");
  }
  return last.operation.updateComponents.components.at(-1)?.press;
}

describe("createOpenUILangSurfaceTranslator: surface", () => {
  it("sends createSurface with the run catalog before the first operation only", () => {
    const outputs = applyLines(createTranslator(false), [
      'root = Text("Hi")',
      'other = Text("Yo")',
    ]);
    expect(outputs).toEqual([
      createSurface,
      updateComponents({ id: "root", component: "Text", text: "Hi" }),
      updateComponents({ id: "other", component: "Text", text: "Yo" }),
    ]);
  });

  it("sends no createSurface for a rejected line, and sends it with the next operation", () => {
    const outputs = applyLines(createTranslator(false), [
      "x = Nope()",
      "count = 1",
    ]);
    expect(outputs).toEqual([
      {
        rejected:
          'statement "x": unknown component "Nope"; use one of: Card, Text, Button, TextField, Table, Divider',
      },
      createSurface,
      updateDataModel("/count", 1),
    ]);
  });

  it("sends no createSurface for a surface that exists", () => {
    expect(applyExisting('root = Text("Hi")')).toEqual([
      updateComponents({ id: "root", component: "Text", text: "Hi" }),
    ]);
  });

  it("skips empty lines and comments", () => {
    expect(applyLines(createTranslator(false), ["", "   ", "// note"])).toEqual(
      [],
    );
  });

  it("deletes a surface that exists on root = null", () => {
    expect(applyExisting("root = null")).toEqual([
      { operation: { version: "1.0", deleteSurface: { surfaceId: "s1" } } },
    ]);
  });

  it("deletes a surface that this translator created on root = null", () => {
    const outputs = applyLines(createTranslator(false), [
      'root = Text("Hi")',
      "root = null",
    ]);
    expect(outputs.at(-1)).toEqual({
      operation: { version: "1.0", deleteSurface: { surfaceId: "s1" } },
    });
  });

  it("rejects root = null before the surface exists", () => {
    expect(createTranslator(false).apply("root = null")).toEqual([
      {
        rejected:
          'statement "root": root = null deletes the surface, and the surface does not exist yet',
      },
    ]);
  });
});

describe("createOpenUILangSurfaceTranslator: components", () => {
  it("maps positional args by parameterOrder, then the other props, slots and events", () => {
    expect(applyExisting('root = Card("Hi", [a, b], "Sub", f)')).toEqual([
      updateComponents({
        id: "root",
        component: "Card",
        title: "Hi",
        children: ["a", "b"],
        subtitle: "Sub",
        footer: "f",
      }),
    ]);
  });

  it("leaves out the key of a null arg", () => {
    expect(applyExisting('card = Card(null, [], "Sub")')).toEqual([
      updateComponents({
        id: "card",
        component: "Card",
        children: [],
        subtitle: "Sub",
      }),
    ]);
  });

  it("maps named args to their keys, after the positional args", () => {
    expect(
      applyExisting(
        'root = Card("Hi", footer=f, subtitle="Sub", children=[a])',
      ),
    ).toEqual([
      updateComponents({
        id: "root",
        component: "Card",
        title: "Hi",
        footer: "f",
        subtitle: "Sub",
        children: ["a"],
      }),
    ]);
  });

  it("hoists an inline call in a named slot arg and binds a named event arg", () => {
    expect(
      applyExisting(
        'root = Card("Hi", footer=Button("Go", press=@ToAssistant("Go")))',
      ),
    ).toEqual([
      updateComponents(
        {
          id: "root__footer",
          component: "Button",
          label: "Go",
          press: { event: { name: "ToAssistant", context: { message: "Go" } } },
        },
        { id: "root", component: "Card", title: "Hi", footer: "root__footer" },
      ),
    ]);
  });

  it("leaves out the key of a null named arg", () => {
    expect(applyExisting('t = TextField("Name", value=null)')).toEqual([
      updateComponents({ id: "t", component: "TextField", label: "Name" }),
    ]);
  });

  it("sends a node again with the same id when the name is redefined", () => {
    expect(applyExisting('t = Text("a")', 't = Text("b")')).toEqual([
      updateComponents({ id: "t", component: "Text", text: "a" }),
      updateComponents({ id: "t", component: "Text", text: "b" }),
    ]);
  });

  it("keeps a ref to a component that is defined later, and a ref to root", () => {
    expect(
      applyExisting('c = Card("T", [later, root])', 'later = Text("Hi")'),
    ).toEqual([
      updateComponents({
        id: "c",
        component: "Card",
        title: "T",
        children: ["later", "root"],
      }),
      updateComponents({ id: "later", component: "Text", text: "Hi" }),
    ]);
  });

  it("hoists inline calls with made-up ids, two levels deep, before their parents", () => {
    const line =
      'root = Card("T", [Card("In", [Text("a")], null, Button("Go")), Text("b")], null, Text("foot"))';
    expect(applyExisting(line)).toEqual([
      updateComponents(
        { id: "root__children__0__children__0", component: "Text", text: "a" },
        { id: "root__children__0__footer", component: "Button", label: "Go" },
        {
          id: "root__children__0",
          component: "Card",
          title: "In",
          children: ["root__children__0__children__0"],
          footer: "root__children__0__footer",
        },
        { id: "root__children__1", component: "Text", text: "b" },
        { id: "root__footer", component: "Text", text: "foot" },
        {
          id: "root",
          component: "Card",
          title: "T",
          children: ["root__children__0", "root__children__1"],
          footer: "root__footer",
        },
      ),
    ]);
  });

  it("binds $variables and data refs in props, inside lists and objects too", () => {
    expect(
      applyExisting(
        "f = TextField(user.address.city, $draft)",
        't = Table([{name: $n, n: 1, ok: true, none: null}, rows, "x"])',
      ),
    ).toEqual([
      updateComponents({
        id: "f",
        component: "TextField",
        label: { "@path": "/user/address/city" },
        value: { "@path": "/draft" },
      }),
      updateComponents({
        id: "t",
        component: "Table",
        rows: [
          { name: { "@path": "/n" }, n: 1, ok: true, none: null },
          { "@path": "/rows" },
          "x",
        ],
      }),
    ]);
  });
});

describe("createOpenUILangSurfaceTranslator: data", () => {
  it("sends a literal statement as updateDataModel at its name", () => {
    expect(
      applyExisting('items = [{name: "a", "q k": 2}, 2.5, true, null]'),
    ).toEqual([
      updateDataModel("/items", [{ name: "a", "q k": 2 }, 2.5, true, null]),
    ]);
  });

  it("sends a $variable statement as updateDataModel at its name", () => {
    expect(applyExisting("$count = 0")).toEqual([updateDataModel("/count", 0)]);
  });

  it("sends x = null as updateDataModel with null", () => {
    expect(applyExisting("x = null")).toEqual([updateDataModel("/x", null)]);
  });

  it("sends $root = null and root = <literal> as data, not as a delete", () => {
    expect(applyExisting("$root = null", 'root = "x"')).toEqual([
      updateDataModel("/root", null),
      updateDataModel("/root", "x"),
    ]);
  });
});

describe("createOpenUILangSurfaceTranslator: actions", () => {
  it.each([
    [
      '@ToAssistant("Buy", {id: 1, qty: $qty})',
      {
        event: {
          name: "ToAssistant",
          context: { message: "Buy", id: 1, qty: { "@path": "/qty" } },
        },
      },
    ],
    [
      "@ToAssistant($msg)",
      {
        event: {
          name: "ToAssistant",
          context: { message: { "@path": "/msg" } },
        },
      },
    ],
    [
      '@OpenUrl("https://example.com")',
      {
        functionCall: {
          "@call": "openUrl",
          args: { url: "https://example.com" },
        },
      },
    ],
    [
      "@Set($count, 5)",
      {
        functionCall: {
          "@call": "setData",
          args: { path: "/count", value: 5 },
        },
      },
    ],
    [
      "@Set($a, $b)",
      {
        functionCall: {
          "@call": "setData",
          args: { path: "/a", value: { "@path": "/b" } },
        },
      },
    ],
    [
      "@addToCart({id: 1, qty: $qty})",
      {
        functionCall: {
          "@call": "addToCart",
          args: { id: 1, qty: { "@path": "/qty" } },
        },
      },
    ],
    [
      '@addToCart("p1", 2)',
      {
        functionCall: { "@call": "addToCart", args: { id: "p1", qty: 2 } },
      },
    ],
    [
      "@addToCart(null, 2)",
      { functionCall: { "@call": "addToCart", args: { qty: 2 } } },
    ],
    ["@addToCart()", { functionCall: { "@call": "addToCart" } }],
    ["@addToCart(null)", { functionCall: { "@call": "addToCart" } }],
    [
      "@addToCart({id: 1}, 2)",
      {
        functionCall: {
          "@call": "addToCart",
          args: { id: { id: 1 }, qty: 2 },
        },
      },
    ],
    ["@toString()", { event: { name: "toString" } }],
    ["@Buy({id: 2})", { event: { name: "Buy", context: { id: 2 } } }],
    ["@Buy()", { event: { name: "Buy" } }],
    ["Action([@Buy()])", { event: { name: "Buy" } }],
  ])("binds %s", (action, binding) => {
    expect(pressOf(action)).toEqual(binding);
  });

  it("maps named args of an app function to its args", () => {
    expect(pressOf('@addToCart("a1", qty=$qty)')).toEqual({
      functionCall: {
        "@call": "addToCart",
        args: { id: "a1", qty: { "@path": "/qty" } },
      },
    });
    expect(pressOf("@addToCart(qty=2)")).toEqual({
      functionCall: { "@call": "addToCart", args: { qty: 2 } },
    });
  });

  it("binds @Reset to setData with the default of the variable", () => {
    expect(pressOf("@Reset($count)", "$count = 3", "$count = 7")).toEqual({
      functionCall: {
        "@call": "setData",
        args: { path: "/count", value: 7 },
      },
    });
  });

  it("does not take a default from a data statement that is not a variable", () => {
    expect(
      applyExisting("count = 3", 'b = Button("Go", @Reset($count))').at(-1),
    ).toEqual({
      rejected:
        'statement "b": Button.press: @Reset: $count has no default; define $count = <value> before this line',
    });
  });
});

describe("createOpenUILangSurfaceTranslator: rejections", () => {
  it.each([
    [
      'rows = Query("list")',
      'statement "rows": Query and Mutation are not supported; write the data as a literal statement, like items = [...]',
    ],
    [
      'rows = Mutation("save")',
      'statement "rows": Query and Mutation are not supported; write the data as a literal statement, like items = [...]',
    ],
    [
      "a = Action([@Buy()])",
      'statement "a": Action([...]) can only go in an event argument',
    ],
    [
      '$x = Text("a")',
      'statement "$x": a variable holds data, not a component; drop the $ to define a component',
    ],
    [
      "x = @Buy()",
      'statement "x": an action can only go in an event argument of a component',
    ],
    [
      "x = y",
      'statement "x": a statement cannot be another name; write the value itself',
    ],
    [
      "x = $y",
      'statement "x": a statement cannot be another name; write the value itself',
    ],
    [
      "x = [y.z]",
      'statement "x": data must be a literal; y.z is a name, write its value instead',
    ],
    [
      "x = {a: $y}",
      'statement "x": data must be a literal; $y is a name, write its value instead',
    ],
    [
      '$x = {"__proto__": 1}',
      'statement "$x": the value: the key "__proto__" is not allowed',
    ],
    [
      "x = [@Count(items)]",
      'statement "x": the value: @Count is not supported',
    ],
    [
      "x = [@Buy()]",
      'statement "x": the value: @Buy is an action, and an action can only go in an event',
    ],
    [
      'x = [Text("a")]',
      'statement "x": the value: Text(...) is a component, and a component can only go in a slot',
    ],
    [
      't = Text("a", "b")',
      'statement "t": "Text" takes at most 1 argument (text); got 2',
    ],
    [
      'c = Card("a", [], "b", f, "e")',
      'statement "c": "Card" takes at most 4 arguments (title, children, subtitle, footer); got 5',
    ],
    ['d = Divider("a")', 'statement "d": "Divider" takes no arguments; got 1'],
    [
      'c = Card("T", [Nope()])',
      'statement "c": unknown component "Nope"; use one of: Card, Text, Button, TextField, Table, Divider',
    ],
    [
      't = Text(Text("a"))',
      'statement "t": Text.text: Text(...) is a component, and a component can only go in a slot',
    ],
    [
      't = Text(Query("a"))',
      'statement "t": Text.text: Query and Mutation are not supported; write the data as a literal statement, like items = [...]',
    ],
    [
      "t = Text(@Buy())",
      'statement "t": Text.text: an action can only go in an event; "Text" has no events',
    ],
    [
      "b = Button(@Buy())",
      'statement "b": Button.label: an action can only go in an event; the events of "Button" are: press',
    ],
    [
      'c = Card("T", a)',
      'statement "c": Card.children: takes a list of components, like [a, b] or [Text("Hi")]',
    ],
    [
      'c = Card("T", ["x"])',
      'statement "c": Card.children: a slot takes a component name or a component call, like title or Text("Hi")',
    ],
    [
      'c = Card("T", [a.b])',
      'statement "c": Card.children: a slot takes a component name or a component call, like title or Text("Hi")',
    ],
    [
      'c = Card("T", [], null, "x")',
      'statement "c": Card.footer: a slot takes a component name or a component call, like title or Text("Hi")',
    ],
    [
      'b = Button("Go", "x")',
      'statement "b": Button.press: an event takes an action, like @ToAssistant("Hi")',
    ],
    [
      'b = Button("Go", Action([@Buy(), @Sell()]))',
      'statement "b": Button.press: one action per event; Action([...]) can hold only one',
    ],
    [
      'b = Button("Go", Action([@Buy()], 1))',
      'statement "b": Button.press: an event takes an action, like @ToAssistant("Hi")',
    ],
    [
      'b = Button("Go", Other([@Buy()]))',
      'statement "b": Button.press: an event takes an action, like @ToAssistant("Hi")',
    ],
    [
      "x = toString()",
      'statement "x": unknown component "toString"; use one of: Card, Text, Button, TextField, Table, Divider',
    ],
    [
      'b = Button("Go", Action([]))',
      'statement "b": Button.press: Action([...]) must hold one action, like Action([@ToAssistant("Hi")])',
    ],
    [
      'b = Button("Go", Action(["x"]))',
      'statement "b": Button.press: Action([...]) must hold one action, like Action([@ToAssistant("Hi")])',
    ],
    [
      'b = Button("Go", @ToAssistant())',
      'statement "b": Button.press: @ToAssistant takes a message and an optional context object, like @ToAssistant("Buy", {id: 1})',
    ],
    [
      'b = Button("Go", @ToAssistant("a", "b"))',
      'statement "b": Button.press: @ToAssistant takes a message and an optional context object, like @ToAssistant("Buy", {id: 1})',
    ],
    [
      'b = Button("Go", @ToAssistant("a", {}, {}))',
      'statement "b": Button.press: @ToAssistant takes a message and an optional context object, like @ToAssistant("Buy", {id: 1})',
    ],
    [
      'b = Button("Go", @ToAssistant(Text("a")))',
      'statement "b": Button.press: @ToAssistant: Text(...) is a component, and a component can only go in a slot',
    ],
    [
      'b = Button("Go", @OpenUrl())',
      'statement "b": Button.press: @OpenUrl takes one URL, like @OpenUrl("https://...")',
    ],
    [
      'b = Button("Go", @OpenUrl("a", "b"))',
      'statement "b": Button.press: @OpenUrl takes one URL, like @OpenUrl("https://...")',
    ],
    [
      'b = Button("Go", @Set(count, 1))',
      'statement "b": Button.press: @Set takes a variable and a value, like @Set($count, 1)',
    ],
    [
      'b = Button("Go", @Set($count))',
      'statement "b": Button.press: @Set takes a variable and a value, like @Set($count, 1)',
    ],
    [
      'b = Button("Go", @Set($count, 1, 2))',
      'statement "b": Button.press: @Set takes a variable and a value, like @Set($count, 1)',
    ],
    [
      'b = Button("Go", @Reset($a, $b))',
      'statement "b": Button.press: @Reset takes one variable, like @Reset($count)',
    ],
    [
      'b = Button("Go", @Reset(a))',
      'statement "b": Button.press: @Reset takes one variable, like @Reset($count)',
    ],
    [
      'b = Button("Go", @Reset($count))',
      'statement "b": Button.press: @Reset: $count has no default; define $count = <value> before this line',
    ],
    [
      'b = Button("Go", @addToCart("p", 1, 2))',
      'statement "b": Button.press: @addToCart takes at most 2 arguments (id, qty); got 3',
    ],
    [
      'b = Button("Go", @Run(query))',
      'statement "b": Button.press: @Run is not supported',
    ],
    [
      'b = Button("Go", @Filter(items))',
      'statement "b": Button.press: @Filter is not supported',
    ],
    [
      'b = Button("Go", @Buy("x"))',
      'statement "b": Button.press: @Buy is not a function of the app, so it is sent to the agent as an event; it takes one optional object, like @Buy({id: 1})',
    ],
    [
      'b = Button("Go", @Buy({}, {}))',
      'statement "b": Button.press: @Buy is not a function of the app, so it is sent to the agent as an event; it takes one optional object, like @Buy({id: 1})',
    ],
    [
      'title = Text("a" + "b")',
      'statement "title": "+" is not supported (column 18); write the whole string or number as one literal',
    ],
    [
      'Text("a")',
      'line "Text("a")": a statement must look like "name = Expression"; "=" is missing',
    ],
    [
      "this line has no equals sign at all",
      'line "this line has no equ...": a statement must look like "name = Expression"; "=" is missing',
    ],
    [
      "twenty chars exactly",
      'line "twenty chars exactly": a statement must look like "name = Expression"; "=" is missing',
    ],
    [
      "$total = 1 + 2",
      'statement "$total": "+" is not supported (column 12); write the whole string or number as one literal',
    ],
    [
      'card = Card("Hi", variant="outline")',
      'statement "card": "Card" has no arg "variant"; its args are: title, children, subtitle, footer',
    ],
    [
      'card = Card("Hi", title="Again")',
      'statement "card": "Card" gets "title" two times: by position and by name',
    ],
    [
      'b = Button("Go", @addToCart(color="red"))',
      'statement "b": Button.press: @addToCart has no arg "color"; its args are: id, qty',
    ],
    [
      'b = Button("Go", @addToCart("a1", id="a2"))',
      'statement "b": Button.press: @addToCart gets "id" two times: by position and by name',
    ],
    [
      'b = Button("Go", @ToAssistant("Hi", tone="calm"))',
      'statement "b": Button.press: @ToAssistant takes no named args; only an app function takes them, like @addToCart(productId="p-1")',
    ],
    [
      'b = Button("Go", @Set($x, value=1))',
      'statement "b": Button.press: @Set takes no named args; only an app function takes them, like @addToCart(productId="p-1")',
    ],
    [
      'b = Button("Go", @Checkout(id=1))',
      'statement "b": Button.press: @Checkout takes no named args; only an app function takes them, like @addToCart(productId="p-1")',
    ],
  ])("rejects %s", (line, reason) => {
    expect(applyExisting(line)).toEqual([{ rejected: reason }]);
  });

  it.each([
    "Each",
    "Sort",
    "Count",
    "Sum",
    "Avg",
    "Min",
    "Max",
    "Round",
    "Abs",
    "Floor",
    "Ceil",
    "First",
    "Last",
  ])("rejects the OpenUI built-in @%s", (name) => {
    expect(applyExisting(`b = Button("Go", @${name}(items))`)).toEqual([
      { rejected: `statement "b": Button.press: @${name} is not supported` },
    ]);
  });

  it("lists the first ten component names for an unknown component", () => {
    const names = "ABCDEFGHIJK".split("");
    const translator = createOpenUILangSurfaceTranslator({
      surfaceId: "s1",
      manifest: {
        ...manifest,
        components: Object.fromEntries(
          names.map((name) => [name, { props: { type: "object" } }]),
        ),
      },
      exists: true,
    });
    expect(translator.apply("x = Nope()")).toEqual([
      {
        rejected:
          'statement "x": unknown component "Nope"; use one of: A, B, C, D, E, F, G, H, I, J, ...',
      },
    ]);
  });
});

describe("createOpenUILangSurfaceTranslator: validation", () => {
  it("gives operations that the validator accepts", () => {
    const outputs = applyLines(createTranslator(false), [
      "$qty = 1",
      'rows = [{name: "a"}]',
      'root = Card("Shop", [list, Button("Buy", @addToCart({id: "p1", qty: $qty}))], "sub", Button("Reset", @Reset($qty)))',
      "list = Table(rows)",
      'ask = Button("Ask", Action([@ToAssistant("help", {q: $qty})]))',
      'open = Button("Open", @OpenUrl("https://example.com"))',
      'more = Button("More", @Set($qty, 2))',
      'agent = Button("Agent", @Buy({id: 2}))',
      'field = TextField("Name", $name)',
    ]);
    const knownSurfaces = new Set<string>();
    const results = outputs.map((output) => {
      if (!("operation" in output))
        return { ok: false, reason: output.rejected };
      const result = validateOperation(output.operation, {
        manifest,
        knownSurfaces,
        functions: manifest.functions,
      });
      if ("createSurface" in output.operation) knownSurfaces.add("s1");
      return result;
    });
    expect(results).toEqual(Array(10).fill({ ok: true }));
  });
});
