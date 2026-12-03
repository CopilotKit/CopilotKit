import { describe, expect, it } from "vitest";
import { applyJsonRenderPatch } from "../formats/json-render/patch";
import type { JsonRenderSpec } from "../formats/json-render/patch";
import { createJsonRenderSurfaceTranslator } from "../formats/json-render/translate";
import type { GenerativeUIFormatOutput } from "../format";
import type { GenerativeUIManifest } from "../types";
import { validateOperation } from "../validate-operation";

const manifest: GenerativeUIManifest = {
  catalogId: "shop",
  components: {
    Card: {
      props: { type: "object", properties: { title: { type: "string" } } },
      slots: { content: "multiple" },
    },
    Text: {
      props: { type: "object", properties: { text: { type: "string" } } },
    },
    TextField: {
      props: {
        type: "object",
        properties: { value: { type: "string" }, label: { type: "string" } },
      },
    },
    Button: {
      props: { type: "object", properties: { label: { type: "string" } } },
      events: { press: { parameters: { type: "object" } } },
    },
    Split: {
      props: { type: "object", properties: {} },
      slots: { left: "multiple", right: "multiple" },
    },
    Frame: {
      props: { type: "object", properties: {} },
      slots: { child: "single" },
    },
  },
  functions: { addToCart: { parameters: { type: "object" } } },
  targets: [],
  surfaces: {},
};

function createTranslator(exists = false) {
  return createJsonRenderSurfaceTranslator({
    surfaceId: "s1",
    manifest,
    exists,
  });
}

function applyAll(
  translator: ReturnType<typeof createTranslator>,
  patches: unknown[],
) {
  const outputs: GenerativeUIFormatOutput[] = [];
  for (const patch of patches) outputs.push(...translator.apply(patch));
  return outputs;
}

/** The component nodes of the `updateComponents` outputs, in order. */
function nodesOf(outputs: GenerativeUIFormatOutput[]) {
  return outputs.flatMap((output) =>
    "operation" in output && "updateComponents" in output.operation
      ? output.operation.updateComponents.components
      : [],
  );
}

function rejectionsOf(outputs: GenerativeUIFormatOutput[]) {
  return outputs.flatMap((output) =>
    "rejected" in output ? [output.rejected] : [],
  );
}

/** Sends `element` as the root element, and gives its node. */
function renderRoot(element: Record<string, unknown>) {
  const outputs = applyAll(createTranslator(), [
    { op: "add", path: "/root", value: "main" },
    { op: "add", path: "/elements/main", value: element },
  ]);
  expect(rejectionsOf(outputs)).toEqual([]);
  return nodesOf(outputs).at(-1);
}

const add = (path: string, value: unknown) => ({ op: "add", path, value });

describe("createJsonRenderSurfaceTranslator", () => {
  it("sends createSurface with the run catalog on the first patch only", () => {
    const translator = createTranslator();
    expect(translator.apply(add("/state", { count: 1 }))[0]).toEqual({
      operation: {
        version: "1.0",
        createSurface: { surfaceId: "s1", catalogId: "shop" },
      },
    });
    expect(translator.apply(add("/state/count", 2))).toEqual([
      {
        operation: {
          version: "1.0",
          updateDataModel: { surfaceId: "s1", path: "/count", value: 2 },
        },
      },
    ]);
  });

  it("sends no createSurface for a surface that exists", () => {
    const outputs = createTranslator(true).apply(add("/root", "main"));
    expect(outputs).toEqual([]);
  });

  it("sends an element as one node with its props and children slot", () => {
    const outputs = applyAll(createTranslator(), [
      add("/root", "main"),
      add("/elements/card-1", {
        type: "Card",
        props: { title: "Hello" },
        children: ["btn-1"],
      }),
    ]);
    expect(outputs.at(-1)).toEqual({
      operation: {
        version: "1.0",
        updateComponents: {
          surfaceId: "s1",
          components: [
            {
              id: "card-1",
              component: "Card",
              title: "Hello",
              content: ["btn-1"],
            },
          ],
        },
      },
    });
  });

  it('renders the /root element as "root" and rewrites references to it', () => {
    const nodes = nodesOf(
      applyAll(createTranslator(), [
        add("/root", "main"),
        add("/elements/main", { type: "Card", children: ["inner"] }),
        add("/elements/inner", { type: "Card", children: ["main"] }),
      ]),
    );
    expect(nodes).toEqual([
      { id: "root", component: "Card", content: ["inner"] },
      { id: "inner", component: "Card", content: ["root"] },
    ]);
  });

  it("renders elements added before /root once /root arrives", () => {
    const translator = createTranslator();
    applyAll(translator, [
      add("/elements/card-1", { type: "Card", children: ["btn-1"] }),
      add("/elements/btn-1", { type: "Button", props: { label: "Buy" } }),
    ]);
    const nodes = nodesOf(translator.apply(add("/root", "card-1")));
    expect(nodes).toEqual([
      { id: "root", component: "Card", content: ["btn-1"] },
      { id: "btn-1", component: "Button", label: "Buy" },
    ]);
  });

  it("sends the old root under its own id when /root changes", () => {
    const translator = createTranslator();
    applyAll(translator, [
      add("/root", "a"),
      add("/elements/a", { type: "Text", props: { text: "A" } }),
      add("/elements/b", { type: "Text", props: { text: "B" } }),
    ]);
    const nodes = nodesOf(
      translator.apply({ ...add("/root", "b"), op: "replace" }),
    );
    expect(nodes).toEqual([
      { id: "a", component: "Text", text: "A" },
      { id: "root", component: "Text", text: "B" },
    ]);
  });

  it("sends a child that arrives after its parent", () => {
    const translator = createTranslator();
    applyAll(translator, [
      add("/root", "main"),
      add("/elements/main", { type: "Card", children: ["late"] }),
    ]);
    const nodes = nodesOf(
      translator.apply(
        add("/elements/late", { type: "Text", props: { text: "Hi" } }),
      ),
    );
    expect(nodes).toEqual([{ id: "late", component: "Text", text: "Hi" }]);
  });

  it("sends the whole element again after a deep patch", () => {
    const translator = createTranslator();
    applyAll(translator, [
      add("/root", "main"),
      add("/elements/main", { type: "Card", props: { title: "Old" } }),
    ]);
    const nodes = nodesOf(
      translator.apply({
        op: "replace",
        path: "/elements/main/props/title",
        value: "New",
      }),
    );
    expect(nodes).toEqual([
      { id: "root", component: "Card", title: "New", content: [] },
    ]);
  });

  it("rejects a deep patch on an element it never saw", () => {
    const outputs = createTranslator(true).apply({
      op: "replace",
      path: "/elements/x/props/label",
      value: "Hi",
    });
    expect(outputs).toEqual([
      {
        rejected:
          'patch "/elements/x/props/label": element "x" is unknown here; send the whole element with "add" at /elements/x',
      },
    ]);
  });

  it.each(["move", "copy", "test"])("rejects the %s op", (op) => {
    const outputs = createTranslator().apply({ op, from: "/a", path: "/root" });
    expect(outputs).toEqual([
      {
        rejected: `patch "/root": op "${op}" is not supported; use "add", "replace" or "remove"`,
      },
    ]);
  });

  it("rejects a path outside /root, /elements and /state", () => {
    const outputs = createTranslator().apply(add("/theme", "dark"));
    expect(rejectionsOf(outputs)).toEqual([
      'patch "/theme": path "/theme" is not supported; a path starts with /root, /elements or /state',
    ]);
  });

  it("rejects a value that is not a patch, and does not throw", () => {
    expect(createTranslator().apply("nope")).toEqual([
      { rejected: 'a patch must be an object like {"op": "add", ...}' },
    ]);
  });

  describe("state", () => {
    it('sets the whole data model at "/" for /state', () => {
      const outputs = createTranslator(true).apply(add("/state", { n: 1 }));
      expect(outputs).toEqual([
        {
          operation: {
            version: "1.0",
            updateDataModel: { surfaceId: "s1", path: "/", value: { n: 1 } },
          },
        },
      ]);
    });

    it("deletes the key with a null value on remove", () => {
      const translator = createTranslator(true);
      translator.apply(add("/state", { n: 1 }));
      expect(translator.apply({ op: "remove", path: "/state/n" })).toEqual([
        {
          operation: {
            version: "1.0",
            updateDataModel: { surfaceId: "s1", path: "/n", value: null },
          },
        },
      ]);
    });
  });

  describe("expressions", () => {
    it("turns $state and $bindState into data bindings", () => {
      const node = renderRoot({
        type: "TextField",
        props: { value: { $bindState: "/form/name" }, label: { $state: "/l" } },
      });
      expect(node).toEqual({
        id: "root",
        component: "TextField",
        value: { "@path": "/form/name" },
        label: { "@path": "/l" },
      });
    });

    it("turns $template into a formatString call", () => {
      const node = renderRoot({
        type: "Text",
        props: { text: { $template: "Hi ${/user/name}" } },
      });
      expect(node?.text).toEqual({
        "@call": "formatString",
        args: { value: "Hi ${/user/name}" },
      });
    });

    it("turns $cond into a calc call with named args", () => {
      const node = renderRoot({
        type: "Text",
        props: {
          text: {
            $cond: { $state: "/count", gt: 0 },
            $then: "Some",
            $else: "None",
          },
        },
      });
      expect(node?.text).toEqual({
        "@call": "calc",
        args: {
          expression: "(v0 > v1) ? v2 : v3",
          v0: { "@path": "/count" },
          v1: 0,
          v2: "Some",
          v3: "None",
        },
      });
    });

    it("turns $computed into a call with translated args", () => {
      const node = renderRoot({
        type: "Text",
        props: {
          text: { $computed: "fullName", args: { first: { $state: "/f" } } },
        },
      });
      expect(node?.text).toEqual({
        "@call": "fullName",
        args: { first: { "@path": "/f" } },
      });
    });
  });

  describe("repeat", () => {
    it("turns repeat, $item, $bindItem and $index into template children", () => {
      const nodes = nodesOf(
        applyAll(createTranslator(), [
          add("/root", "list"),
          add("/elements/list", {
            type: "Card",
            repeat: { statePath: "/items", key: "id" },
            children: ["row"],
          }),
          add("/elements/row", {
            type: "TextField",
            props: {
              value: { $bindItem: "name" },
              label: { $item: "label" },
              position: { $index: true },
            },
          }),
        ]),
      );
      expect(nodes).toEqual([
        {
          id: "root",
          component: "Card",
          content: { componentId: "row", path: "/items" },
        },
        {
          id: "row",
          component: "TextField",
          value: { "@path": "name" },
          label: { "@path": "label" },
          position: { "@call": "@index" },
        },
      ]);
    });

    it("rejects repeat with more than one child", () => {
      const outputs = applyAll(createTranslator(), [
        add("/elements/list", {
          type: "Card",
          repeat: { statePath: "/items" },
          children: ["a", "b"],
        }),
      ]);
      expect(rejectionsOf(outputs)).toEqual([
        'element "list": "repeat" needs exactly one child; put the repeated content in one element',
      ]);
    });
  });

  describe("on", () => {
    it("calls a declared function with functionCall", () => {
      const node = renderRoot({
        type: "Button",
        on: {
          press: { action: "addToCart", params: { sku: { $state: "/sku" } } },
        },
      });
      expect(node?.press).toEqual({
        functionCall: {
          "@call": "addToCart",
          args: { sku: { "@path": "/sku" } },
        },
      });
    });

    it("sends any other action to the agent as an event", () => {
      const node = renderRoot({
        type: "Button",
        on: { press: { action: "checkout", params: { total: 3 } } },
      });
      expect(node?.press).toEqual({
        event: { name: "checkout", context: { total: 3 } },
      });
    });
    it.each([
      [
        "Button",
        'element "b": on.click: "Button" has no event "click"; use one of: press',
      ],
      ["Text", 'element "b": on.click: "Text" has no events; remove "on"'],
    ])("rejects an event that %s does not declare", (type, reason) => {
      const outputs = createTranslator(true).apply(
        add("/elements/b", { type, on: { click: { action: "buy" } } }),
      );
      expect(rejectionsOf(outputs)).toEqual([reason]);
    });
  });

  describe("slot props", () => {
    it("sends slot props as element ids, with the root id rewritten", () => {
      const outputs = applyAll(createTranslator(true), [
        add("/root", "main"),
        add("/elements/main", { type: "Card", children: ["frame", "split"] }),
        add("/elements/frame", { type: "Frame", props: { child: "main" } }),
        add("/elements/split", {
          type: "Split",
          props: { left: ["main", "note"], right: [] },
        }),
      ]);
      expect(rejectionsOf(outputs)).toEqual([]);
      expect(nodesOf(outputs).slice(-2)).toEqual([
        { id: "frame", component: "Frame", child: "root" },
        { id: "split", component: "Split", left: ["root", "note"], right: [] },
      ]);
    });
  });

  describe("visible and watch", () => {
    it("puts a condition in the visible extension as a calc call", () => {
      const node = renderRoot({
        type: "Text",
        visible: [
          { $state: "/a" },
          { $or: [{ $state: "/b", eq: "x" }, { not: { $state: "/c" } }] },
        ],
      });
      expect(node?.metadata).toEqual({
        extensions: {
          copilotkit: {
            visible: {
              "@call": "calc",
              args: {
                expression: "((v0) && ((v1 == v2) || !((v3))))",
                v0: { "@path": "/a" },
                v1: { "@path": "/b" },
                v2: "x",
                v3: { "@path": "/c" },
              },
            },
          },
        },
      });
    });

    it("keeps a literal visible as a boolean", () => {
      const node = renderRoot({ type: "Text", visible: false });
      expect(node?.metadata).toEqual({
        extensions: { copilotkit: { visible: false } },
      });
    });

    it("puts watch actions in the watch extension", () => {
      const node = renderRoot({
        type: "Text",
        watch: { "/country": { action: "countryChanged" } },
      });
      expect(node?.metadata).toEqual({
        extensions: {
          copilotkit: {
            watch: { "/country": { event: { name: "countryChanged" } } },
          },
        },
      });
    });
  });

  describe("children slot", () => {
    it("rejects children on a component with no multiple slot", () => {
      const outputs = createTranslator(true).apply(
        add("/elements/t", { type: "Text", children: ["x"] }),
      );
      expect(rejectionsOf(outputs)).toEqual([
        'element "t": "Text" takes no children; remove "children" and "repeat"',
      ]);
    });

    it("rejects children on a component with two multiple slots", () => {
      const outputs = createTranslator(true).apply(
        add("/elements/s", { type: "Split", children: ["x"] }),
      );
      expect(rejectionsOf(outputs)).toEqual([
        'element "s": "Split" has more than one children slot (left, right), so its children cannot be placed',
      ]);
    });

    it("still sends an element of an unknown type for the validator", () => {
      const outputs = createTranslator(true).apply(
        add("/elements/m", { type: "Mystery", props: { a: 1 } }),
      );
      expect(nodesOf(outputs)).toEqual([
        { id: "m", component: "Mystery", a: 1 },
      ]);
    });
  });

  it("gives operations that the validator accepts", () => {
    const outputs = applyAll(createTranslator(true), [
      add("/state", { items: [{ name: "a" }], show: true }),
      add("/root", "main"),
      add("/elements/main", {
        type: "Card",
        props: { title: { $template: "${/items/0/name}" } },
        repeat: { statePath: "/items" },
        children: ["row"],
        visible: { $state: "/show", eq: true },
        watch: { "/show": { action: "addToCart" } },
      }),
      add("/elements/row", {
        type: "Button",
        props: { label: { $item: "name" } },
        on: { press: { action: "buy", params: { name: { $item: "name" } } } },
      }),
    ]);
    const results = outputs.map((output) =>
      "operation" in output
        ? validateOperation(output.operation, {
            manifest,
            knownSurfaces: new Set(["s1"]),
            functions: manifest.functions,
          })
        : { ok: false, reason: output.rejected },
    );
    expect(results).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
  });
});

describe("applyJsonRenderPatch", () => {
  it("returns a new spec and leaves the input as it was", () => {
    const spec: JsonRenderSpec = {
      elements: { a: { type: "Text", props: { text: "A" } } },
    };
    const next = applyJsonRenderPatch(spec, {
      op: "replace",
      path: "/elements/a/props/text",
      value: "B",
    });
    expect(next.elements.a?.props).toEqual({ text: "B" });
    expect(spec.elements.a?.props).toEqual({ text: "A" });
  });

  it("appends to a list with the - index", () => {
    const next = applyJsonRenderPatch(
      { elements: { a: { type: "Card", children: ["x"] } } },
      { op: "add", path: "/elements/a/children/-", value: "y" },
    );
    expect(next.elements.a?.children).toEqual(["x", "y"]);
  });

  it("makes the missing parents of a state path", () => {
    const next = applyJsonRenderPatch(
      { elements: {} },
      { op: "add", path: "/state/cart/count", value: 2 },
    );
    expect(next.state).toEqual({ cart: { count: 2 } });
  });

  it("throws when a patch breaks an element", () => {
    expect(() =>
      applyJsonRenderPatch(
        { elements: { a: { type: "Card" } } },
        { op: "add", path: "/elements/a/children", value: [1] },
      ),
    ).toThrow('element "a": "children" must be a list of element ids');
  });
});
