import { describe, expect, it } from "vitest";
import {
  A2uiIntegrityError,
  A2uiRecursionError,
  A2uiStateError,
} from "../errors";
import type { ComponentRefMap } from "../types";
import { ComponentModel } from "./component-model";
import { SurfaceComponentsModel } from "./surface-components-model";

const refMap: ComponentRefMap = new Map([
  ["Column", [{ path: ["children"], kind: "list" }]],
  ["Card", [{ path: ["child"], kind: "single" }]],
  ["Tabs", [{ path: ["tabs", "*", "child"], kind: "single" }]],
]);

type Spec = [id: string, type: string, props?: Record<string, unknown>];

function surfaceWith(...specs: Spec[]) {
  const model = new SurfaceComponentsModel(refMap);
  for (const [id, type, props = {}] of specs) {
    model.addComponent(new ComponentModel(id, type, props));
  }
  return model;
}

function messages(model: SurfaceComponentsModel) {
  return model.validateReferences().map((error) => error.message);
}

describe("ComponentModel", () => {
  it("fires onUpdated when props change by value, and not for an equal update", () => {
    const model = new ComponentModel("t", "Text", {
      text: "a",
      style: { bold: true },
    });
    const seen: unknown[] = [];
    model.onUpdated.subscribe((m) => {
      seen.push(m.properties);
    });
    model.applyUpdate({ text: "a", style: { bold: true } }, undefined);
    model.applyUpdate({ text: "b" }, undefined);
    expect(seen).toEqual([{ text: "b" }]);
  });

  it("fires onMetadataChanged only for a different metadata value", () => {
    const model = new ComponentModel("t", "Text", {}, { extensions: { a: 1 } });
    const seen: unknown[] = [];
    model.onMetadataChanged.subscribe((m) => {
      seen.push(m);
    });
    model.applyUpdate({}, { extensions: { a: 1 } });
    model.metadata = { extensions: { a: 2 } };
    model.applyUpdate({}, undefined);
    expect(seen).toEqual([{ extensions: { a: 2 } }, undefined]);
    expect(model.metadata).toBeUndefined();
  });

  it("fires onUpdated on every properties assignment", () => {
    const model = new ComponentModel("t", "Text", { text: "a" });
    let count = 0;
    model.onUpdated.subscribe(() => {
      count++;
    });
    model.properties = { text: "a" };
    expect(count).toBe(1);
    expect(model.properties).toEqual({ text: "a" });
  });

  it("stops notifying after dispose", () => {
    const model = new ComponentModel("t", "Text", {});
    let count = 0;
    model.onUpdated.subscribe(() => {
      count++;
    });
    model.dispose();
    model.properties = { text: "x" };
    expect(count).toBe(0);
  });
});

describe("SurfaceComponentsModel child references", () => {
  it("reads a single child, a list of ids and a template", () => {
    const model = surfaceWith(
      ["card", "Card", { child: "body" }],
      ["col", "Column", { children: ["a", "b"] }],
      ["list", "Column", { children: { componentId: "row", path: "/items" } }],
    );
    expect(model.getChildReferences("card")).toEqual([["body", "child"]]);
    expect(model.getChildReferences("col")).toEqual([
      ["a", "children[0]"],
      ["b", "children[1]"],
    ]);
    expect(model.getChildReferences("list")).toEqual([
      ["row", "children.componentId"],
    ]);
  });

  it("walks array items for a '*' path and ignores sibling props", () => {
    const model = surfaceWith([
      "tabs",
      "Tabs",
      {
        tabs: [
          { title: "One", child: "p1" },
          { title: "Two", child: "p2" },
        ],
      },
    ]);
    expect(model.getChildReferences("tabs")).toEqual([
      ["p1", "tabs[0].child"],
      ["p2", "tabs[1].child"],
    ]);
  });

  it("gives no children for a bound list, an unmapped type or an unknown id", () => {
    const model = surfaceWith(
      ["bound", "Column", { children: { path: "/ids" } }],
      ["text", "Text", { child: "x", children: ["y"] }],
    );
    expect(model.getChildIds("bound")).toEqual([]);
    expect(model.getChildIds("text")).toEqual([]);
    expect(model.getChildIds("missing")).toEqual([]);
  });

  it("uses the ref map given to setRefMap", () => {
    const model = new SurfaceComponentsModel();
    model.addComponent(new ComponentModel("box", "Box", { inner: "x" }));
    expect(model.getChildIds("box")).toEqual([]);
    model.setRefMap(new Map([["Box", [{ path: ["inner"], kind: "single" }]]]));
    expect(model.getChildIds("box")).toEqual(["x"]);
  });
});

describe("SurfaceComponentsModel lifecycle", () => {
  it("fires onCreated on add and onDeleted on remove, and disposes the component", () => {
    const model = new SurfaceComponentsModel(refMap);
    const events: string[] = [];
    model.onCreated.subscribe((c) => {
      events.push(`created:${c.id}`);
    });
    model.onDeleted.subscribe((id) => {
      events.push(`deleted:${id}`);
    });
    const component = new ComponentModel("a", "Text", {});
    let updates = 0;
    component.onUpdated.subscribe(() => {
      updates++;
    });
    model.addComponent(component);
    model.removeComponent("a");
    model.removeComponent("a");
    component.properties = { text: "late" };
    expect(events).toEqual(["created:a", "deleted:a"]);
    expect(model.has("a")).toBe(false);
    expect(updates).toBe(0);
  });

  it("rejects a duplicate id", () => {
    const model = surfaceWith(["a", "Text"]);
    expect(() =>
      model.addComponent(new ComponentModel("a", "Text", {})),
    ).toThrow(A2uiStateError);
  });

  it("fires onDeleted for every component on dispose", () => {
    const model = surfaceWith(["a", "Text"], ["b", "Text"]);
    const deleted: string[] = [];
    model.onDeleted.subscribe((id) => {
      deleted.push(id);
    });
    model.dispose();
    expect(deleted).toEqual(["a", "b"]);
    expect(model.size).toBe(0);
  });
});

describe("SurfaceComponentsModel.detectCycles", () => {
  it("returns the ids reachable from the root", () => {
    const model = surfaceWith(
      ["root", "Column", { children: ["a", "gone"] }],
      ["a", "Card", { child: "b" }],
      ["b", "Text"],
      ["loose", "Text"],
    );
    expect([...model.detectCycles()].sort()).toEqual(["a", "b", "root"]);
  });

  it("throws on a cycle through several components", () => {
    const model = surfaceWith(
      ["root", "Column", { children: ["a"] }],
      ["a", "Card", { child: "b" }],
      ["b", "Card", { child: "a" }],
    );
    expect(() => model.detectCycles()).toThrow(
      "Circular reference detected involving component 'a'",
    );
  });

  it("throws on a self reference even when the root cannot reach it", () => {
    const model = surfaceWith(["root", "Text"], ["x", "Card", { child: "x" }]);
    expect(() => model.detectCycles()).toThrow(A2uiRecursionError);
  });

  it("throws when the tree is deeper than maxDepth", () => {
    const model = surfaceWith(
      ["root", "Card", { child: "a" }],
      ["a", "Card", { child: "b" }],
      ["b", "Text"],
    );
    expect(() => model.detectCycles({ maxDepth: 1 })).toThrow(
      "Global recursion limit exceeded: logical depth > 1",
    );
  });
});

describe("SurfaceComponentsModel.validateReferences", () => {
  it("returns no errors for a valid tree or an empty model", () => {
    const model = surfaceWith(["root", "Card", { child: "a" }], ["a", "Text"]);
    expect(model.validateReferences()).toEqual([]);
    expect(new SurfaceComponentsModel(refMap).validateReferences()).toEqual([]);
  });

  it("reports each reference to a missing id", () => {
    const model = surfaceWith(
      ["root", "Column", { children: ["a", "ghost"] }],
      ["a", "Card", { child: "phantom" }],
    );
    const errors = model.validateReferences();
    expect(errors.every((e) => e instanceof A2uiIntegrityError)).toBe(true);
    expect(errors.map((e) => e.message)).toEqual([
      "Component 'root' references non-existent component 'ghost' in field 'children[1]'",
      "Component 'a' references non-existent component 'phantom' in field 'child'",
    ]);
  });

  it("reports a missing root", () => {
    const model = surfaceWith(["a", "Text"]);
    expect(messages(model)).toEqual([
      "Missing root component: No component has id='root'",
    ]);
  });

  it("reports a cycle as a recursion error", () => {
    const model = surfaceWith(
      ["root", "Card", { child: "a" }],
      ["a", "Card", { child: "root" }],
    );
    const [error] = model.validateReferences();
    expect(error).toBeInstanceOf(A2uiRecursionError);
  });

  it("reports a component the root cannot reach", () => {
    const model = surfaceWith(["root", "Text"], ["stray", "Text"]);
    expect(messages(model)).toEqual([
      "Component 'stray' is not reachable from 'root'",
    ]);
  });
});
