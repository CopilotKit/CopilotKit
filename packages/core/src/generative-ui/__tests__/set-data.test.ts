import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type {
  A2UIOperation,
  GenerativeUIActionBinding,
  GenerativeUISurfaceContent,
} from "@copilotkit/shared";
import { createGenerativeUI } from "@copilotkit/shared/generative-ui";
import { createGenerativeUIDispatcher } from "../dispatcher";
import { invokeBoundEvent } from "../events";
import type { GenerativeUIEngine } from "../runtime";
import { GenerativeUISurfaceManager, surfaceKey } from "../surface-manager";

const Noop = () => null;
const components = {
  Panel: { component: Noop, props: z.object({}) },
};
const plainUI = createGenerativeUI({ id: "shop", components });
/** An app that declares its own function named setData. */
const appSetDataUI = createGenerativeUI({
  id: "shop",
  functions: {
    setData: {
      parameters: z.object({ path: z.string(), value: z.unknown() }),
    },
  },
  components,
});

const KEY = surfaceKey("t1", "form");

/** The data model that every surface starts with. */
function initialData() {
  return {
    view: "list",
    draft: "grid",
    items: [{ done: false }, { done: false }],
  };
}

function content(operations: A2UIOperation[]): GenerativeUISurfaceContent {
  return {
    surfaceId: "form",
    target: "main",
    catalogId: "shop",
    operations,
    status: "streaming",
    rejected: [],
  };
}

const setData = (args: Record<string, unknown>): GenerativeUIActionBinding => ({
  functionCall: { "@call": "setData", args },
});

/**
 * A real manager and dispatcher with one surface. Only `forwardEvent` (the
 * agent) and `reportError` (the host) are stand-ins.
 */
function setup(ui = plainUI) {
  const manager = new GenerativeUISurfaceManager(ui);
  manager.ingest(
    "t1",
    "default",
    content([
      {
        version: "1.0",
        createSurface: {
          surfaceId: "form",
          catalogId: "shop",
          dataModel: initialData(),
        },
      },
    ]),
  );
  const surface = manager.getSurfaceByKey(KEY);
  if (!surface) throw new Error("the surface was not created");
  const engine: GenerativeUIEngine = {
    manager,
    dispatcher: createGenerativeUIDispatcher({
      getDeclared: () => ui.functions,
    }),
    ui,
    forwardEvent: vi.fn<GenerativeUIEngine["forwardEvent"]>(async () => ({
      ok: true,
      result: undefined,
    })),
    reportError: vi.fn(),
  };
  /** A click on the "save" button with this binding. */
  const click = (
    binding: GenerativeUIActionBinding,
    options: { args?: Record<string, unknown>; basePath?: string } = {},
  ) =>
    invokeBoundEvent({
      runtime: engine,
      surface,
      componentId: "save",
      name: "onClick",
      args: options.args ?? {},
      binding,
      basePath: options.basePath,
    });
  const read = (path: string) => surface.model.dataModel.get(path);
  return { engine, click, read };
}

describe("setData from an event", () => {
  it("writes a literal value at an absolute path, without the agent", async () => {
    const { engine, click, read } = setup();

    const result = await click(setData({ path: "/view", value: "compact" }));

    expect(result).toEqual({ ok: true, result: undefined });
    expect(read("/view")).toBe("compact");
    expect(engine.forwardEvent).not.toHaveBeenCalled();
    expect(engine.reportError).not.toHaveBeenCalled();
  });

  it("writes the value of a bound path", async () => {
    const { click, read } = setup();

    await click(setData({ path: "/view", value: { "@path": "/draft" } }));

    expect(read("/view")).toBe("grid");
  });

  it("takes the value from the component when the binding has none", async () => {
    const { click, read } = setup();

    await click(setData({ path: "/view" }), { args: { value: "table" } });

    expect(read("/view")).toBe("table");
  });

  it("uses the binding value over the value from the component", async () => {
    const { click, read } = setup();

    await click(setData({ path: "/view", value: "compact" }), {
      args: { value: "table" },
    });

    expect(read("/view")).toBe("compact");
  });

  it("writes a relative path under the template item", async () => {
    const { click, read } = setup();

    await click(setData({ path: "done", value: true }), {
      basePath: "/items/1",
    });

    expect(read("/items")).toEqual([{ done: false }, { done: true }]);
    expect(read("/done")).toBeUndefined();
  });

  it("reports a path that is not a string and changes nothing", async () => {
    const { engine, click, read } = setup();

    const result = await click(setData({ path: 5, value: "compact" }));

    const message = 'Invalid arguments for "setData": path must be a string';
    expect(result).toMatchObject({
      ok: false,
      error: { code: "invalid_arguments", message },
    });
    expect(engine.reportError).toHaveBeenCalledExactlyOnceWith({
      kind: "event",
      surfaceId: "form",
      componentId: "save",
      error: expect.objectContaining({ code: "invalid_arguments", message }),
    });
    expect(read("/")).toEqual(initialData());
  });

  it("reports a path the data model refuses, without a throw", async () => {
    const { engine, click, read } = setup();

    const result = await click(setData({ path: "/view/size", value: 2 }));

    expect(result).toMatchObject({
      ok: false,
      error: { code: "event_forward_failed" },
    });
    expect(engine.reportError).toHaveBeenCalledOnce();
    expect(read("/")).toEqual(initialData());
  });

  it("runs a declared app function named setData instead", async () => {
    const { engine, click, read } = setup(appSetDataUI);
    const handler = vi.fn(() => "handled by the app");
    engine.dispatcher.register("setData", { current: handler });

    const result = await click(setData({ path: "/view", value: "compact" }));

    expect(result).toEqual({ ok: true, result: "handled by the app" });
    expect(handler).toHaveBeenCalledExactlyOnceWith({
      path: "/view",
      value: "compact",
    });
    expect(read("/view")).toBe("list");
    expect(engine.forwardEvent).not.toHaveBeenCalled();
  });
});
