// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type {
  A2UIOperation,
  GenerativeUISurfaceContent,
  GenerativeUIUserEvent,
} from "@copilotkit/shared";
import {
  createGenerativeUI,
  GenerativeUIError,
} from "@copilotkit/shared/generative-ui";
import type { GenerativeUIErrorInfo } from "@copilotkit/shared/generative-ui";
import { createGenerativeUIDispatcher } from "../dispatcher";
import { buildGenerativeUIEnvelope, envelopeOptionsFor } from "../manifest";
import {
  createRendererSurfaceHost,
  generativeUIFromRenderer,
  isGenerativeUIRenderer,
  ɵacceptedCatalogIds,
  ɵgenerativeUIForHost,
} from "../renderer";
import type {
  GenerativeUIRenderer,
  GenerativeUIRendererProps,
} from "../renderer";
import { GenerativeUISurfaceManager } from "../surface-manager";

const COMMON = "common_types.json#/$defs/";
const CATALOG_ID = "acme/catalog@1";
const BASIC_V10 =
  "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json";
const BASIC_V09 =
  "https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json";
const BASIC_V09_SHORT =
  "https://a2ui.org/specification/v0_9/basic_catalog.json";

/** An A2UI 1.0 catalog with two components and one function. */
const catalog = {
  catalogId: CATALOG_ID,
  components: {
    Text: {
      description: "Shows text.",
      type: "object",
      properties: {
        component: { const: "Text" },
        text: { $ref: `${COMMON}DynamicString` },
      },
      required: ["component", "text"],
    },
    Button: {
      type: "object",
      properties: {
        component: { const: "Button" },
        child: { $ref: `${COMMON}ComponentId` },
        action: { $ref: `${COMMON}Action` },
      },
      required: ["component", "child"],
    },
  },
  functions: {
    shout: {
      type: "object",
      properties: {
        "@call": { const: "shout" },
        args: {
          type: "object",
          properties: { value: { type: "string" } },
        },
      },
      returnType: "string",
    },
  },
};

/** One call that the fake renderer got. */
type RendererCall =
  | { kind: "mount"; element: HTMLElement; props: GenerativeUIRendererProps }
  | { kind: "update"; props: GenerativeUIRendererProps }
  | { kind: "dispose" };

/**
 * What the fake renderer throws: `mount` and `update` throw while their flag
 * is on. Tests turn the flags on and off.
 */
interface RendererFailures {
  mount: unknown;
  update: unknown;
}

/** A renderer that records its calls, as the drawing library would get them. */
function createFakeRenderer(rendererCatalog: unknown = catalog) {
  const calls: RendererCall[] = [];
  const failures: RendererFailures = { mount: undefined, update: undefined };
  const renderer: GenerativeUIRenderer = {
    kind: "a2ui",
    catalog: rendererCatalog,
    mount(element, props) {
      calls.push({ kind: "mount", element, props });
      if (failures.mount !== undefined) throw failures.mount;
      return {
        update: (next) => {
          calls.push({ kind: "update", props: next });
          if (failures.update !== undefined) throw failures.update;
        },
        dispose: () => calls.push({ kind: "dispose" }),
      };
    },
  };
  return { renderer, calls, failures };
}

const create = (catalogId = CATALOG_ID): A2UIOperation => ({
  version: "1.0",
  createSurface: { surfaceId: "s1", catalogId },
});
const text = (value: string): A2UIOperation => ({
  version: "1.0",
  updateComponents: {
    surfaceId: "s1",
    components: [{ id: "root", component: "Text", text: value }],
  },
});
const callFunction: A2UIOperation = {
  version: "1.0",
  callRendererFunction: {
    functionCallId: "f1",
    callFunction: { "@call": "shout", args: { value: "hi" } },
  },
};
const remove: A2UIOperation = {
  version: "1.0",
  deleteSurface: { surfaceId: "s1" },
};
const content = (operations: A2UIOperation[]): GenerativeUISurfaceContent => ({
  surfaceId: "s1",
  target: "chat",
  catalogId: CATALOG_ID,
  operations,
  status: "streaming",
  rejected: [],
});

/** The engine parts that the envelope needs, with the renderer's UI. */
function rendererEngine(renderer: GenerativeUIRenderer) {
  const ui = generativeUIFromRenderer(renderer);
  const manager = new GenerativeUISurfaceManager(ui);
  const dispatcher = createGenerativeUIDispatcher({
    getDeclared: () => ui.functions,
  });
  return { ui, manager, dispatcher };
}

/**
 * A host over a real surface manager, with the forwarded events and the
 * reported errors collected.
 */
function hostWith(
  initial: A2UIOperation[] = [],
  failures: Partial<RendererFailures> = {},
) {
  const fake = createFakeRenderer();
  Object.assign(fake.failures, failures);
  const { renderer, calls } = fake;
  const manager = new GenerativeUISurfaceManager(
    generativeUIFromRenderer(renderer),
  );
  const ingest = (operations: A2UIOperation[]) =>
    manager.ingest("t1", "agent-1", content(operations));
  if (initial.length > 0) ingest(initial);
  const events: { event: GenerativeUIUserEvent; agentId?: string }[] = [];
  const errors: GenerativeUIErrorInfo[] = [];
  const element = document.createElement("div");
  const host = createRendererSurfaceHost({
    element,
    renderer,
    getSurface: () => manager.getSurface("t1", "s1"),
    subscribe: manager.subscribe,
    forwardEvent: (event, agentId) => {
      events.push({ event, agentId });
      return Promise.resolve({ ok: true, result: undefined });
    },
    reportError: (info) => errors.push(info),
    theme: { "--a2ui-color-accent": "red" },
    agentId: "agent-1",
  });
  return {
    host,
    calls,
    element,
    ingest,
    events,
    errors,
    failures: fake.failures,
  };
}

/** The reported errors as `[info without error, error message]` pairs. */
const reported = (errors: GenerativeUIErrorInfo[]) =>
  errors.map(({ error, ...rest }) => [rest, error.message]);

/** The kinds of the renderer calls, in order. */
const kindsOf = (calls: RendererCall[]) => calls.map((call) => call.kind);

/** The props of the latest mount or update. */
function latestProps(calls: RendererCall[]) {
  const drawn = calls.filter(
    (call): call is Exclude<RendererCall, { kind: "dispose" }> =>
      call.kind !== "dispose",
  );
  const last = drawn[drawn.length - 1];
  if (!last) throw new Error("nothing drawn");
  return last.props;
}

describe("isGenerativeUIRenderer", () => {
  it("is true for an object with kind a2ui, mount and a catalog object", () => {
    expect(isGenerativeUIRenderer(createFakeRenderer().renderer)).toBe(true);
  });

  const mount = () => ({ update() {}, dispose() {} });
  it.each([
    ["null", null],
    ["a string", "a2ui"],
    ["another kind", { kind: "standard", catalog, mount }],
    ["no mount function", { kind: "a2ui", catalog, mount: "mount" }],
    ["a catalog that is not an object", { kind: "a2ui", catalog: "x", mount }],
    ["no catalog", { kind: "a2ui", mount }],
  ])("is false for %s", (_name, value) => {
    expect(isGenerativeUIRenderer(value)).toBe(false);
  });

  it("is false for a createGenerativeUI catalog", () => {
    const ui = createGenerativeUI({
      id: "app",
      components: { Box: { component: () => null } },
    });
    expect(isGenerativeUIRenderer(ui)).toBe(false);
  });
});

describe("generativeUIFromRenderer", () => {
  it("has the catalog id and the components of the renderer catalog", () => {
    const ui = generativeUIFromRenderer(createFakeRenderer().renderer);

    expect(ui.id).toBe(CATALOG_ID);
    expect([...ui.components.keys()]).toEqual(["Text", "Button"]);
    expect(ui.components.get("Text")?.description).toBe("Shows text.");
    expect(ui.manifestComponents.Text).toEqual({
      description: "Shows text.",
      props: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
    });
    expect(ui.manifestComponents.Button?.slots).toEqual({ child: "single" });
  });

  it("gives the same object for the same renderer", () => {
    const { renderer } = createFakeRenderer();
    const other = createFakeRenderer().renderer;

    expect(generativeUIFromRenderer(renderer)).toBe(
      generativeUIFromRenderer(renderer),
    );
    expect(generativeUIFromRenderer(other)).not.toBe(
      generativeUIFromRenderer(renderer),
    );
  });

  it("throws a GenerativeUIError for a catalog with no catalogId", () => {
    const { renderer } = createFakeRenderer({ components: {} });

    expect(() => generativeUIFromRenderer(renderer)).toThrow(GenerativeUIError);
  });

  it("has components that no host can render", () => {
    const ui = generativeUIFromRenderer(createFakeRenderer().renderer);

    expect(() => ui.components.get("Text")?.component).toThrow(
      '[generativeUI] The renderer draws "Text": it has no framework component.',
    );
  });

  it("cannot omit components", () => {
    const ui = generativeUIFromRenderer(createFakeRenderer().renderer);

    expect(() => ui.omit(["Text"])).toThrow(
      `[generativeUI] The UI of a renderer cannot omit components: leave them out of the renderer catalog "${CATALOG_ID}".`,
    );
  });

  it("accepts its catalog id and the A2UI basic catalog ids", () => {
    const ui = generativeUIFromRenderer(createFakeRenderer().renderer);

    expect(ɵacceptedCatalogIds(ui)).toEqual([
      CATALOG_ID,
      BASIC_V10,
      BASIC_V09,
      BASIC_V09_SHORT,
    ]);
  });

  it("names a basic catalog id once when the renderer catalog has it", () => {
    const ui = generativeUIFromRenderer(
      createFakeRenderer({ ...catalog, catalogId: BASIC_V09 }).renderer,
    );

    expect(ɵacceptedCatalogIds(ui)).toEqual([
      BASIC_V09,
      BASIC_V10,
      BASIC_V09_SHORT,
    ]);
  });

  describe("checks the operations of the surface manager", () => {
    const rejectionsOf = (operations: A2UIOperation[]) => {
      const { manager } = rendererEngine(createFakeRenderer().renderer);
      manager.ingest("t1", "agent-1", content(operations));
      const surface = manager.getSurface("t1", "s1");
      return surface?.clientRejected.map(({ reason }) => reason);
    };

    it.each([CATALOG_ID, BASIC_V10, BASIC_V09, BASIC_V09_SHORT])(
      "accepts a surface created with %s",
      (catalogId) => {
        expect(rejectionsOf([create(catalogId), text("Hi")])).toEqual([]);
      },
    );

    it("rejects a surface created with another catalog", () => {
      const { manager } = rendererEngine(createFakeRenderer().renderer);
      manager.ingest("t1", "agent-1", content([create("acme/other")]));

      expect(manager.getSurface("t1", "s1")).toBeUndefined();
    });

    it("rejects a component that the catalog does not have", () => {
      const missing: A2UIOperation = {
        version: "1.0",
        updateComponents: {
          surfaceId: "s1",
          components: [{ id: "root", component: "Chart" }],
        },
      };

      expect(rejectionsOf([create(), missing])).toHaveLength(1);
    });
  });
});

describe("ɵgenerativeUIForHost", () => {
  const INVALID_ID = "copilotkit/invalid-renderer-catalog";

  /** The host UI of `renderer`, with the reported errors collected. */
  function hostUI(renderer: GenerativeUIRenderer) {
    const errors: GenerativeUIErrorInfo[] = [];
    const ui = ɵgenerativeUIForHost(renderer, (info) => errors.push(info));
    return { ui, errors };
  }

  it("gives the renderer UI and reports nothing for a valid catalog", () => {
    const { renderer } = createFakeRenderer();
    const { ui, errors } = hostUI(renderer);

    expect(ui).toBe(generativeUIFromRenderer(renderer));
    expect(errors).toEqual([]);
  });

  it("reports a catalog that is not valid as a render error with no surface", () => {
    const { renderer } = createFakeRenderer({ components: {} });
    const { errors } = hostUI(renderer);

    expect(reported(errors)).toStrictEqual([
      [
        { kind: "render", surfaceId: "" },
        "[generativeUI] importA2UICatalog: the catalog must have a string catalogId.",
      ],
    ]);
    expect(errors[0]?.error).toBeInstanceOf(GenerativeUIError);
  });

  it("gives an empty catalog in place of a catalog that is not valid", () => {
    const { renderer } = createFakeRenderer({ components: {} });
    const { ui } = hostUI(renderer);

    expect(ui.id).toBe(INVALID_ID);
    expect(ui.components.size).toBe(0);
    expect(ui.manifestComponents).toEqual({});
  });

  it("reports once, and then gives the same empty UI everywhere", () => {
    const { renderer } = createFakeRenderer({ components: {} });
    const first = hostUI(renderer);
    const second = hostUI(renderer);

    expect(second.errors).toEqual([]);
    expect(second.ui).toBe(first.ui);
    expect(generativeUIFromRenderer(renderer)).toBe(first.ui);
  });

  it("rejects every component of a surface after a catalog that is not valid", () => {
    const { renderer } = createFakeRenderer({ components: {} });
    const manager = new GenerativeUISurfaceManager(hostUI(renderer).ui);

    manager.ingest("t1", "agent-1", content([create(BASIC_V10), text("Hi")]));

    expect(
      manager
        .getSurface("t1", "s1")
        ?.clientRejected.map(({ reason }) => reason),
    ).toHaveLength(1);
  });
});

describe("the envelope of a renderer run", () => {
  const appUI = createGenerativeUI({
    id: "app",
    components: {
      Card: { component: () => null, props: z.object({ title: z.string() }) },
    },
  });

  /** The engine of a provider whose UI is the Standard UI-style `appUI`. */
  function appEngine() {
    const manager = new GenerativeUISurfaceManager(appUI);
    const dispatcher = createGenerativeUIDispatcher({
      getDeclared: () => appUI.functions,
    });
    return { ui: appUI, manager, dispatcher };
  }

  it("sends the renderer catalog, its functions and the renderer flag", () => {
    const { renderer } = createFakeRenderer();
    const envelope = buildGenerativeUIEnvelope(
      appEngine(),
      "t1",
      envelopeOptionsFor({ transport: "tool", renderer }),
    );
    const inline = envelope["1.0"].inlineCatalogs?.[0];

    expect(envelope["1.0"].supportedCatalogIds).toEqual([
      CATALOG_ID,
      BASIC_V10,
      BASIC_V09,
      BASIC_V09_SHORT,
    ]);
    expect(inline?.catalogId).toBe(CATALOG_ID);
    expect(Object.keys(inline?.components ?? {})).toEqual(["Text", "Button"]);
    expect(inline?.functions).toEqual({
      shout: {
        parameters: {
          type: "object",
          properties: { value: { type: "string" } },
        },
        returnType: "string",
      },
    });
    expect(envelope.metadata.extensions.copilotkit_renderer).toBe("a2ui");
  });

  it("sends no built guideline on the markdown transport", () => {
    const { renderer } = createFakeRenderer();
    const envelope = buildGenerativeUIEnvelope(
      appEngine(),
      "t1",
      envelopeOptionsFor({ transport: "markdown", renderer }),
    );

    expect(envelope["1.0"].inlineCatalogs?.[0]?.instructions).toBeUndefined();
    expect(envelope.metadata.extensions.copilotkit_renderer).toBe("a2ui");
  });

  it("keeps the UI catalog and sends no flag without a renderer", () => {
    const envelope = buildGenerativeUIEnvelope(
      appEngine(),
      "t1",
      envelopeOptionsFor({ transport: "tool" }),
    );
    const inline = envelope["1.0"].inlineCatalogs?.[0];

    expect(envelope["1.0"].supportedCatalogIds).toEqual(["app"]);
    expect(Object.keys(inline?.components ?? {})).toEqual(["Card"]);
    expect(inline?.functions).not.toHaveProperty("shout");
    expect(envelope.metadata.extensions).not.toHaveProperty(
      "copilotkit_renderer",
    );
  });

  it.each(["tool", "markdown"] as const)(
    "envelopeOptionsFor keeps the renderer on the %s transport",
    (transport) => {
      const { renderer } = createFakeRenderer();

      expect(envelopeOptionsFor({ transport, renderer }).renderer).toBe(
        renderer,
      );
      expect(envelopeOptionsFor({ transport })).not.toHaveProperty("renderer");
    },
  );
});

describe("createRendererSurfaceHost", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("mounts once in the element with the surface operations and the theme", () => {
    const { calls, element } = hostWith([create(), text("Hi")]);

    expect(kindsOf(calls)).toEqual(["mount"]);
    const [mount] = calls;
    expect(mount?.kind === "mount" && mount.element).toBe(element);
    expect(latestProps(calls)).toMatchObject({
      surfaceId: "s1",
      operations: [create(), text("Hi")],
      theme: { "--a2ui-color-accent": "red" },
    });
  });

  it("mounts when the surface appears", () => {
    const { calls, ingest } = hostWith();
    expect(calls).toEqual([]);

    ingest([create()]);

    expect(kindsOf(calls)).toEqual(["mount"]);
  });

  it("updates with the longer list when the surface gets operations", () => {
    const { host, calls, ingest } = hostWith([create()]);

    ingest([create(), text("Hi")]);
    host.update();

    expect(kindsOf(calls)).toEqual(["mount", "update"]);
    expect(latestProps(calls).operations).toEqual([create(), text("Hi")]);
  });

  it("updates once with a new theme", () => {
    const { host, calls } = hostWith([create()]);
    const blue = { "--a2ui-color-accent": "blue" };

    host.update({ theme: blue });
    host.update({ theme: blue });

    expect(kindsOf(calls)).toEqual(["mount", "update"]);
    expect(latestProps(calls).theme).toEqual({
      "--a2ui-color-accent": "blue",
    });
  });

  it("does not update when nothing changed", () => {
    const { host, calls } = hostWith([create()]);

    host.update();

    expect(kindsOf(calls)).toEqual(["mount"]);
  });

  it("disposes and mounts again when the surface is rebuilt", () => {
    const { calls, ingest } = hostWith([create(), text("Hi")]);

    // Content that does not extend the applied operations rebuilds the surface.
    ingest([create(), text("Bye")]);

    expect(kindsOf(calls)).toEqual(["mount", "dispose", "mount"]);
    expect(latestProps(calls).operations).toEqual([create(), text("Bye")]);
  });

  it("disposes the view when the surface is deleted", () => {
    const { calls, ingest } = hostWith([create()]);

    ingest([create(), remove]);

    expect(kindsOf(calls)).toEqual(["mount", "dispose"]);
  });

  it("leaves out the callRendererFunction operations", () => {
    const { calls, ingest } = hostWith([create(), callFunction]);
    expect(latestProps(calls).operations).toEqual([create()]);

    ingest([create(), callFunction, text("Hi")]);

    expect(latestProps(calls).operations).toEqual([create(), text("Hi")]);
  });

  it("does not update for a new callRendererFunction only", () => {
    const { calls, ingest } = hostWith([create()]);

    ingest([create(), callFunction]);

    expect(kindsOf(calls)).toEqual(["mount"]);
  });

  it("sends an action to forwardEvent as a user event of the surface", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-22T10:00:00.000Z"));
    const { calls, events } = hostWith([create()]);

    latestProps(calls).sendAction({
      name: "submit",
      sourceComponentId: "button-1",
      context: { email: "a@x.io" },
      userMessage: "Submit the form",
    });

    expect(events).toEqual([
      {
        event: {
          name: "submit",
          surfaceId: "s1",
          componentId: "button-1",
          context: { email: "a@x.io" },
          userMessage: "Submit the form",
          timestamp: "2026-12-22T10:00:00.000Z",
        },
        agentId: "agent-1",
      },
    ]);
  });

  it("sends an action with no context as an empty context, to the latest agent", () => {
    const { host, calls, events } = hostWith([create()]);

    host.update({ agentId: "agent-2" });
    latestProps(calls).sendAction({ name: "open", sourceComponentId: "b" });

    expect(events).toHaveLength(1);
    expect(events[0]?.event.context).toEqual({});
    expect(events[0]?.event).not.toHaveProperty("userMessage");
    expect(events[0]?.agentId).toBe("agent-2");
  });

  it("reports a renderer error as a render error of the surface", () => {
    const { calls, errors } = hostWith([create()]);

    latestProps(calls).reportError({
      code: "UNKNOWN_COMPONENT",
      message: "Chart is not in the catalog",
      componentId: "c1",
    });
    latestProps(calls).reportError({ code: "BAD", message: "no id" });

    expect(reported(errors)).toStrictEqual([
      [
        { kind: "render", surfaceId: "s1", componentId: "c1" },
        "UNKNOWN_COMPONENT: Chart is not in the catalog",
      ],
      [{ kind: "render", surfaceId: "s1" }, "BAD: no id"],
    ]);
  });

  it("checks the surface only on update when it has no subscribe", () => {
    const { renderer, calls } = createFakeRenderer();
    const manager = new GenerativeUISurfaceManager(
      generativeUIFromRenderer(renderer),
    );
    const host = createRendererSurfaceHost({
      element: document.createElement("div"),
      renderer,
      getSurface: () => manager.getSurface("t1", "s1"),
      forwardEvent: () => Promise.resolve({ ok: true, result: undefined }),
      reportError: () => {},
      agentId: undefined,
    });

    manager.ingest("t1", "agent-1", content([create()]));
    expect(calls).toEqual([]);
    host.update();
    host.dispose();

    expect(kindsOf(calls)).toEqual(["mount", "dispose"]);
  });

  it("reports a mount that throws as a render error of the surface", () => {
    const { calls, errors } = hostWith([create()], {
      mount: new Error("no canvas"),
    });

    expect(kindsOf(calls)).toEqual(["mount"]);
    expect(reported(errors)).toStrictEqual([
      [{ kind: "render", surfaceId: "s1" }, "no canvas"],
    ]);
  });

  it("reports a thrown value that is not an Error with its text", () => {
    const { errors } = hostWith([create()], { mount: "no canvas" });

    expect(reported(errors)).toStrictEqual([
      [{ kind: "render", surfaceId: "s1" }, "no canvas"],
    ]);
  });

  it("does not mount a surface again after its mount threw", () => {
    const { host, calls, ingest, errors, failures } = hostWith([create()], {
      mount: new Error("no canvas"),
    });
    failures.mount = undefined;

    ingest([create(), text("Hi")]);
    host.update({ theme: { "--a2ui-color-accent": "blue" } });

    expect(kindsOf(calls)).toEqual(["mount"]);
    expect(errors).toHaveLength(1);
  });

  it("mounts again when the surface whose mount threw is rebuilt", () => {
    const { calls, ingest, failures } = hostWith([create(), text("Hi")], {
      mount: new Error("no canvas"),
    });
    failures.mount = undefined;

    ingest([create(), text("Bye")]);

    expect(kindsOf(calls)).toEqual(["mount", "mount"]);
    expect(latestProps(calls).operations).toEqual([create(), text("Bye")]);
  });

  it("reports an update that throws, and does not try the same update again", () => {
    const { host, calls, ingest, errors, failures } = hostWith([create()], {
      update: new Error("bad update"),
    });

    ingest([create(), text("Hi")]);
    host.update();
    failures.update = undefined;
    host.update();

    expect(kindsOf(calls)).toEqual(["mount", "update"]);
    expect(reported(errors)).toStrictEqual([
      [{ kind: "render", surfaceId: "s1" }, "bad update"],
    ]);
  });

  it("keeps the view after an update threw, and updates it with later operations", () => {
    const { calls, ingest, failures } = hostWith([create()], {
      update: new Error("bad update"),
    });

    ingest([create(), text("Hi")]);
    failures.update = undefined;
    ingest([create(), text("Hi"), text("Bye")]);

    expect(kindsOf(calls)).toEqual(["mount", "update", "update"]);
    expect(latestProps(calls).operations).toEqual([
      create(),
      text("Hi"),
      text("Bye"),
    ]);
  });

  it("stops drawing after dispose", () => {
    const { host, calls, ingest } = hostWith([create()]);

    host.dispose();
    host.dispose();
    ingest([create(), text("Hi")]);
    host.update({ theme: { "--a2ui-color-accent": "blue" } });

    expect(kindsOf(calls)).toEqual(["mount", "dispose"]);
  });
});
