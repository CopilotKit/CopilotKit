import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type {
  A2UIOperation,
  GenerativeUIActionBinding,
  GenerativeUISurfaceContent,
} from "@copilotkit/shared";
import { createGenerativeUI } from "@copilotkit/shared/generative-ui";
import { createGenerativeUIDispatcher } from "../dispatcher";
import type { GenerativeUIEngine } from "../runtime";
import { GenerativeUISurfaceManager, surfaceKey } from "../surface-manager";
import { watchGenerativeUISurfaces } from "../watch";

const Noop = () => null;
const ui = createGenerativeUI({
  id: "shop",
  functions: {
    bump: { parameters: z.object({ count: z.number() }) },
  },
  components: {
    Panel: { component: Noop, props: z.object({}) },
  },
});

const KEY = surfaceKey("t1", "form");

const create: A2UIOperation = {
  version: "1.0",
  createSurface: {
    surfaceId: "form",
    catalogId: "shop",
    dataModel: { country: "DE", count: 0, address: { city: "Berlin" } },
  },
};

/** An update of the "panel" component, with `watch` when given. */
function panel(watch?: Record<string, GenerativeUIActionBinding>) {
  const metadata = watch ? { extensions: { copilotkit: { watch } } } : {};
  const operation: A2UIOperation = {
    version: "1.0",
    updateComponents: {
      surfaceId: "form",
      components: [{ id: "panel", component: "Panel", metadata }],
    },
  };
  return operation;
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

const countryChanged: GenerativeUIActionBinding = {
  event: {
    name: "countryChanged",
    context: { country: { "@path": "/country" } },
  },
};

const addressChanged: GenerativeUIActionBinding = {
  event: { name: "addressChanged" },
};

const bumpCount: GenerativeUIActionBinding = {
  functionCall: { "@call": "bump", args: { count: { "@path": "/count" } } },
};

const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

/**
 * A real manager and dispatcher with one surface whose "panel" watches
 * `watch`. Only `forwardEvent` (the agent) and `reportError` (the host) are
 * stand-ins.
 */
function setup(watch: Record<string, GenerativeUIActionBinding>) {
  const manager = new GenerativeUISurfaceManager(ui);
  const operations = [create, panel(watch)];
  manager.ingest("t1", "default", content(operations));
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
  const stop = watchGenerativeUISurfaces(engine);
  stops.push(stop);
  /** Commits one more agent operation, after the earlier ones. */
  const ingest = (operation: A2UIOperation) => {
    operations.push(operation);
    manager.ingest("t1", "default", content(operations));
  };
  /** A user write, from outside the watch. */
  const write = (path: string, value: unknown) =>
    manager.setOwnedValue(KEY, path, value);
  return { manager, engine, stop, ingest, write };
}

/** The countries sent to the agent, in order. */
function forwardedCountries(engine: GenerativeUIEngine) {
  return vi
    .mocked(engine.forwardEvent)
    .mock.calls.map(([event]) => event.context.country);
}

/** Lets the dispatcher finish its async argument checks. */
function settle() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("watchGenerativeUISurfaces", () => {
  it("sends the event of the binding to the agent when the value changes", () => {
    const { engine, write } = setup({ "/country": countryChanged });

    write("/country", "FR");

    expect(engine.forwardEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        name: "countryChanged",
        surfaceId: "form",
        componentId: "panel",
        context: { country: "FR" },
      }),
      "default",
    );
  });

  it("does not run for the start value or for a write of the same value", () => {
    const { engine, write, ingest } = setup({ "/address": addressChanged });

    write("/address", { city: "Berlin" });
    ingest({
      version: "1.0",
      updateDataModel: { surfaceId: "form", path: "/count", value: 3 },
    });

    expect(engine.forwardEvent).not.toHaveBeenCalled();
  });

  it("runs when the content of an object changes", () => {
    const { engine, write } = setup({ "/address": addressChanged });

    write("/address/city", "Paris");

    expect(engine.forwardEvent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: "addressChanged" }),
      "default",
    );
  });

  it("runs a functionCall through the dispatcher", async () => {
    const { engine, write } = setup({ "/count": bumpCount });
    const handler = vi.fn();
    engine.dispatcher.register("bump", { current: handler });

    write("/count", 1);
    await settle();

    expect(handler).toHaveBeenCalledExactlyOnceWith({ count: 1 });
    expect(engine.forwardEvent).not.toHaveBeenCalled();
  });

  it("runs an action that writes its own path once per outside change", async () => {
    const { manager, engine, write } = setup({ "/count": bumpCount });
    const handler = vi.fn((args: { count: number }) =>
      write("/count", args.count + 1),
    );
    engine.dispatcher.register("bump", { current: handler });

    write("/count", 1);
    await settle();
    write("/count", 10);
    await settle();

    expect(handler.mock.calls).toEqual([[{ count: 1 }], [{ count: 10 }]]);
    expect(manager.getSurfaceByKey(KEY)?.model.dataModel.get("/count")).toBe(
      11,
    );
  });

  it("runs an event that writes its own path at once only one time", async () => {
    const { engine, write } = setup({ "/country": countryChanged });
    vi.mocked(engine.forwardEvent).mockImplementation(async (event) => {
      write("/country", `${String(event.context.country)}!`);
      return { ok: true, result: undefined };
    });

    write("/country", "FR");
    await settle();
    write("/country", "IT");
    await settle();

    expect(forwardedCountries(engine)).toEqual(["FR", "IT"]);
  });

  it("stops when an update removes the watch from the component", () => {
    const { engine, write, ingest } = setup({ "/country": countryChanged });

    ingest(panel());
    write("/country", "FR");

    expect(engine.forwardEvent).not.toHaveBeenCalled();
  });

  it("starts a watch that an update adds, from the value at that time", () => {
    const { engine, write, ingest } = setup({});

    write("/country", "FR");
    ingest(panel({ "/country": countryChanged }));
    write("/country", "IT");

    expect(forwardedCountries(engine)).toEqual(["IT"]);
  });

  it("stops every watch when disposed", () => {
    const { engine, write, stop } = setup({ "/country": countryChanged });

    stop();
    write("/country", "FR");

    expect(engine.forwardEvent).not.toHaveBeenCalled();
  });
});
