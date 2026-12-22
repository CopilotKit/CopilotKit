import { describe, expect, it, vi } from "vitest";
import { Catalog } from "../catalog/catalog";
import type { A2uiMetadata } from "../types";
import { ComponentModel } from "./component-model";
import { SurfaceGroupModel } from "./surface-group-model";
import { SurfaceModel } from "./surface-model";
import type {
  A2uiErrorPayload,
  ActionPayload,
  SurfaceModelOptions,
} from "./surface-model";

const catalog = new Catalog("test", [
  {
    name: "Column",
    schema: {
      type: "object",
      properties: { children: { $ref: "common_types.json#/$defs/ChildList" } },
    },
  },
  { name: "Text", schema: { type: "object" } },
]);

function createSurface(id = "main", options?: SurfaceModelOptions) {
  return new SurfaceModel(id, catalog, options);
}

function createAction(overrides?: Partial<ActionPayload>): ActionPayload {
  return {
    name: "submit",
    surfaceId: "main",
    sourceComponentId: "button",
    timestamp: "2026-12-21T00:00:00.000Z",
    context: { email: "ada@example.com" },
    ...overrides,
  };
}

const failure: A2uiErrorPayload = {
  code: "VALIDATION_FAILED",
  message: "bad prop",
};

function groupWith(...surfaces: SurfaceModel[]) {
  const group = new SurfaceGroupModel();
  const actions: ActionPayload[] = [];
  const errors: A2uiErrorPayload[] = [];
  const deleted: string[] = [];
  group.onAction.subscribe((action) => {
    actions.push(action);
  });
  group.onError.subscribe((error) => {
    errors.push(error);
  });
  group.onSurfaceDeleted.subscribe((id) => {
    deleted.push(id);
  });
  for (const surface of surfaces) group.addSurface(surface);
  return { group, actions, errors, deleted };
}

describe("SurfaceModel", () => {
  it("defaults to v1.0, root id 'root', empty theme and no sendDataModel", () => {
    const surface = createSurface();
    expect(surface.version).toBe("v1.0");
    expect(surface.rootId).toBe("root");
    expect(surface.theme).toEqual({});
    expect(surface.sendDataModel).toBe(false);
  });

  it("finds children through the catalog ref map", () => {
    const surface = createSurface();
    surface.componentsModel.addComponent(
      new ComponentModel("root", "Column", { children: ["a", "b"] }),
    );
    expect(surface.componentsModel.getChildIds("root")).toEqual(["a", "b"]);
  });

  it("fires onMetadataChanged only for a different value, with a copy", () => {
    const initial = { extensions: { a: 1 } };
    const surface = createSurface("main", { metadata: initial });
    const seen: (A2uiMetadata | undefined)[] = [];
    surface.onMetadataChanged.subscribe((metadata) => {
      seen.push(metadata);
    });
    initial.extensions.a = 99;
    surface.metadata = { extensions: { a: 1 } };
    const next = { extensions: { a: 2 } };
    surface.metadata = next;
    next.extensions.a = 3;
    surface.metadata = undefined;
    expect(seen).toEqual([{ extensions: { a: 2 } }, undefined]);
  });

  it("dispatchAction settles only after async listeners finish", async () => {
    const surface = createSurface();
    const order: string[] = [];
    surface.onAction.subscribe(async (action) => {
      await Promise.resolve();
      order.push(`handled ${action.name}`);
    });
    const dispatched = surface.dispatchAction(createAction());
    order.push("dispatched");
    await dispatched;
    order.push("settled");
    expect(order).toEqual(["dispatched", "handled submit", "settled"]);
  });

  it("dispatchAction settles even when a listener rejects", async () => {
    const surface = createSurface();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    surface.onAction.subscribe(async () => {
      throw new Error("handler failed");
    });
    await expect(
      surface.dispatchAction(createAction()),
    ).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });

  it("sets surfaceId on dispatched errors and warnings", async () => {
    const surface = createSurface("checkout");
    const seen: unknown[] = [];
    surface.onError.subscribe((error) => {
      seen.push(error);
    });
    surface.onWarning.subscribe((warning) => {
      seen.push(warning);
    });
    await surface.dispatchError({ ...failure, surfaceId: "other" });
    await surface.dispatchWarning({
      code: "MISSING_DATA_BINDING",
      path: "/user",
      message: "no value at /user",
    });
    expect(seen).toEqual([
      { ...failure, surfaceId: "checkout" },
      {
        code: "MISSING_DATA_BINDING",
        path: "/user",
        message: "no value at /user",
        surfaceId: "checkout",
      },
    ]);
  });

  it("dispose stops data subscriptions and every event", () => {
    const surface = createSurface();
    const seen: unknown[] = [];
    surface.dataModel.subscribe("/name", (value) => {
      seen.push(value);
    });
    surface.onAction.subscribe((action) => {
      seen.push(action);
    });
    surface.dispose();
    surface.dataModel.set("/name", "Ada");
    void surface.dispatchAction(createAction());
    expect(surface.disposed).toBe(true);
    expect(seen).toEqual([]);
  });
});

describe("SurfaceGroupModel", () => {
  it("forwards the actions and errors of each surface", async () => {
    const main = createSurface("main");
    const side = createSurface("side");
    const { actions, errors } = groupWith(main, side);
    await main.dispatchAction(createAction());
    await side.dispatchError(failure);
    expect(actions).toEqual([createAction()]);
    expect(errors).toEqual([{ ...failure, surfaceId: "side" }]);
  });

  it("surface dispatchAction settles after async group listeners finish", async () => {
    const surface = createSurface();
    const { group } = groupWith(surface);
    let handled = false;
    group.onAction.subscribe(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      handled = true;
    });
    await surface.dispatchAction(createAction());
    expect(handled).toBe(true);
  });

  it("emitError reaches onError listeners as given", () => {
    const { group, errors } = groupWith();
    group.emitError(failure);
    expect(errors).toEqual([failure]);
  });

  it("deleteSurface disposes the surface, fires onSurfaceDeleted and forwards nothing after", async () => {
    const surface = createSurface("main");
    const { group, actions, deleted } = groupWith(surface);
    group.deleteSurface("main");
    await surface.dispatchAction(createAction());
    expect(surface.disposed).toBe(true);
    expect(group.getSurface("main")).toBeUndefined();
    expect(deleted).toEqual(["main"]);
    expect(actions).toEqual([]);
  });

  it("ignores a second surface with an existing id", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const first = createSurface("main");
    const second = createSurface("main");
    const { group } = groupWith(first, second);
    expect(group.getSurface("main")).toBe(first);
    expect(second.disposed).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(
      "Surface main already exists. Ignoring.",
    );
    warnSpy.mockRestore();
  });

  it("fires onSurfaceCreated and lists surfaces in surfacesMap", () => {
    const group = new SurfaceGroupModel();
    const created: string[] = [];
    group.onSurfaceCreated.subscribe((surface) => {
      created.push(surface.id);
    });
    group.addSurface(createSurface("main"));
    expect(created).toEqual(["main"]);
    expect([...group.surfacesMap.keys()]).toEqual(["main"]);
  });

  it("dispose deletes every surface", () => {
    const main = createSurface("main");
    const side = createSurface("side");
    const { group, deleted } = groupWith(main, side);
    group.dispose();
    expect(deleted).toEqual(["main", "side"]);
    expect(main.disposed && side.disposed).toBe(true);
    expect(group.surfacesMap.size).toBe(0);
  });
});
