import { createClient } from "@standard_ui/client";
import { describe, expect, it, vi } from "vitest";
import type { GenerativeUIErrorInfo } from "@copilotkit/shared/generative-ui";
import { GenerativeUISurfaceManager } from "../../surface-manager";
import { createA2UIRenderBridge } from "../bridge";
import { textOf, titleDocument, ui } from "./fixtures";

const SCOPE = { threadId: "t1", agentId: "chat" };

/**
 * A real Standard UI client, a real manager, and the bridge between them.
 * The binding sends nothing: these tests only feed producer messages.
 */
function setup() {
  const manager = new GenerativeUISurfaceManager(ui);
  const bridge = createA2UIRenderBridge({ manager, ui });
  const connect = () => {
    const client = createClient({ binding: { send: async () => undefined } });
    client.subscribe((event) => bridge.receive(event, SCOPE));
    return (message: Record<string, unknown>) =>
      client.receive({ standardUI: "0.1", surfaceId: "s1", ...message });
  };
  const receive = connect();
  const surface = () => manager.getSurface("t1", "s1");
  return { manager, connect, receive, surface };
}

function create(text: string) {
  return {
    type: "surface.create",
    catalog: { id: "app" },
    document: titleDocument(text),
  };
}

const setTitle = (text: string) => ({
  type: "surface.update",
  patch: [{ op: "replace", path: "/components/title/props/text", value: text }],
});

describe("createA2UIRenderBridge", () => {
  it("shows a created surface with its components in the manager", () => {
    const { receive, surface } = setup();

    receive(create("Hello"));

    expect(surface()?.status).toBe("streaming");
    expect(surface()?.target).toBe("chat");
    expect(surface()?.model.componentsModel.get("root")?.type).toBe("Column");
    expect(textOf(surface(), "title")).toBe("Hello");
  });

  it("keeps visibility, watches, actions and envelope fields across patches", () => {
    const { receive, surface } = setup();
    const set = { do: "set", path: "/name", value: { $bind: "/draft" } };
    receive({
      type: "surface.create",
      catalog: { id: "app" },
      document: {
        root: "go",
        components: {
          go: {
            type: "Button",
            catalog: "app",
            a11y: { label: "Save" },
            checks: [{ $bind: "/valid", message: "Missing name" }],
            visible: { $bind: "/enabled" },
            meta: {
              "dev.standard-ui/a2ui": {
                metadata: { extensions: { other: { id: 1 } } },
              },
            },
            handlers: { onClick: [set] },
            watch: {
              "/draft": [
                {
                  do: "emit",
                  name: "change",
                  params: { text: { $bind: "/draft" } },
                },
              ],
              "/save": [set],
            },
          },
        },
      },
    });
    const model = surface()?.model;
    expect(surface()?.clientRejected).toEqual([]);
    expect(surface()?.serverRejected).toEqual([]);
    const write = {
      functionCall: {
        "@call": "setData",
        args: { path: "/name", value: { "@path": "/draft" } },
      },
    };
    expect(surface()?.operations.at(-1)).toMatchObject({
      updateComponents: {
        components: [
          {
            id: "root",
            component: "Button",
            catalogId: "app",
            accessibility: { label: "Save" },
            checks: [
              { condition: { "@path": "/valid" }, message: "Missing name" },
            ],
            onClick: write,
            metadata: {
              extensions: {
                other: { id: 1 },
                copilotkit: {
                  visible: { "@path": "/enabled" },
                  watch: {
                    "/draft": {
                      event: {
                        name: "change",
                        context: { text: { "@path": "/draft" } },
                      },
                    },
                    "/save": write,
                  },
                },
              },
            },
          },
        ],
      },
    });
    receive({
      type: "surface.update",
      patch: [
        { op: "replace", path: "/components/go/visible", value: false },
        { op: "remove", path: "/components/go/watch" },
        {
          op: "replace",
          path: "/components/go/handlers/onClick/0/value",
          value: "New",
        },
      ],
    });
    expect(surface()?.model).toBe(model);
    expect(surface()?.operations.at(-1)).toMatchObject({
      updateComponents: {
        components: [
          {
            onClick: { functionCall: { args: { value: "New" } } },
            metadata: { extensions: { copilotkit: { visible: false } } },
          },
        ],
      },
    });
    expect(surface()?.operations.at(-1)).not.toHaveProperty(
      "updateComponents.components.0.metadata.extensions.copilotkit.watch",
    );
    expect(surface()?.clientRejected).toEqual([]);
    expect(surface()?.serverRejected).toEqual([]);
  });

  it("wraps multiple roots in a catalog Column", () => {
    const { receive, surface } = setup();
    receive({
      type: "surface.create",
      catalog: { id: "app" },
      document: {
        root: ["a", "b"],
        components: {
          a: { type: "Text", props: { text: "A" } },
          b: { type: "Text", props: { text: "B" } },
        },
      },
    });
    expect(surface()?.model.componentsModel.get("root")?.type).toBe("Column");
    expect(surface()?.operations[1]).toMatchObject({
      updateComponents: { components: [{ children: ["a", "b"] }] },
    });
    expect(surface()?.serverRejected).toEqual([]);
  });

  it("reports unsupported features without executing part of a guarded action", () => {
    const { receive, surface } = setup();
    receive({
      type: "surface.create",
      catalog: { id: "app" },
      document: {
        root: "go",
        placeholders: false,
        components: {
          go: {
            type: "Button",
            handlers: {
              onClick: [
                { do: "emit", name: "buy", confirm: { title: "Buy?" } },
              ],
            },
            watch: {
              "/amount": [
                { do: "emit", name: "first" },
                { do: "emit", name: "second" },
              ],
            },
          },
        },
      },
    });
    expect(surface()?.model.componentsModel.get("root")?.type).toBe("Button");
    expect(surface()?.operations.at(-1)).not.toHaveProperty(
      "updateComponents.components.0.onClick",
    );
    const reasons = surface()?.serverRejected.map((error) => error.reason);
    expect(reasons).toEqual(
      expect.arrayContaining([
        expect.stringContaining("handlers.onClick"),
        expect.stringContaining("watch./amount"),
        expect.stringContaining("placeholders"),
      ]),
    );
    receive({
      type: "surface.update",
      patch: [{ op: "replace", path: "", value: titleDocument("Fixed") }],
    });
    receive({ type: "surface.status", status: "ready" });
    expect(surface()?.serverRejected).toEqual([]);
    expect(textOf(surface(), "title")).toBe("Fixed");
  });

  it("draws the other components when one component is unknown, and reports it", () => {
    const { receive, surface } = setup();
    const document = titleDocument("Hello");
    const withChart = {
      ...document,
      components: {
        ...document.components,
        root: { type: "Column", children: ["title", "chart"] },
        chart: { type: "Chart", props: {} },
      },
    };

    receive({
      type: "surface.create",
      catalog: { id: "app" },
      document: withChart,
    });

    expect(surface()?.model.componentsModel.get("root")?.type).toBe("Column");
    expect(textOf(surface(), "title")).toBe("Hello");
    expect(surface()?.model.componentsModel.get("chart")).toBeUndefined();
    expect(surface()?.clientRejected).toHaveLength(1);
    expect(surface()?.clientRejected[0]?.reason).toContain("Chart");
  });

  it("adds the operations of an update patch without rebuilding the surface", () => {
    const { receive, surface } = setup();
    receive(create("Hello"));
    const model = surface()?.model;

    receive(setTitle("Bye"));

    expect(surface()?.model).toBe(model);
    // createSurface, one updateComponents for each of the two components,
    // then the update.
    expect(surface()?.operations).toHaveLength(4);
    expect(textOf(surface(), "title")).toBe("Bye");
  });

  it("replaces the surface when it is created again", () => {
    const { connect, receive, surface } = setup();
    receive(create("Hello"));
    const model = surface()?.model;

    // A new client, for example after a reload, creates the surface again.
    connect()(create("Again"));

    expect(surface()?.model).not.toBe(model);
    // createSurface, then one updateComponents for each of the two components.
    expect(surface()?.operations).toHaveLength(3);
    expect(textOf(surface(), "title")).toBe("Again");
  });

  it("writes surface.data into the data model", () => {
    const { receive, surface } = setup();
    receive(create("Hello"));

    receive({ type: "surface.data", set: { path: "/name", value: "Ada" } });

    expect(surface()?.model.dataModel.get("/name")).toBe("Ada");
  });

  it("writes the document data that a later update adds into the data model", () => {
    const { receive, surface } = setup();
    // The producer creates the surface before the args arrive, then adds the
    // whole document with its starting values in one update.
    receive({ type: "surface.create", catalog: { id: "app" } });

    receive({
      type: "surface.update",
      patch: [
        {
          op: "add",
          path: "",
          value: { ...titleDocument("Hello"), data: { accepted: false } },
        },
      ],
    });

    expect(textOf(surface(), "title")).toBe("Hello");
    expect(surface()?.model.dataModel.get("/accepted")).toBe(false);
  });

  it("keeps the values that the user set when the document data changes", () => {
    const { receive, surface } = setup();
    receive({
      type: "surface.create",
      catalog: { id: "app" },
      document: { ...titleDocument("Hello"), data: { name: "", city: "" } },
    });
    receive({ type: "surface.data", set: { path: "/name", value: "Ada" } });

    receive({
      type: "surface.update",
      patch: [
        { op: "replace", path: "/data", value: { name: "", city: "Oslo" } },
      ],
    });

    expect(surface()?.model.dataModel.get("/name")).toBe("Ada");
    expect(surface()?.model.dataModel.get("/city")).toBe("Oslo");
  });

  it("drops a rejection at ready when a later update fixed the component", () => {
    const { receive, surface } = setup();
    receive(create("Hello"));
    // While the args stream, a component can be invalid for a moment, for
    // example when it points at a component that is not written yet.
    receive({
      type: "surface.update",
      patch: [
        { op: "replace", path: "/components/title/props/text", value: 5 },
      ],
    });
    expect(surface()?.clientRejected).toHaveLength(1);
    receive(setTitle("Fixed"));

    receive({ type: "surface.status", status: "ready" });

    expect(surface()?.clientRejected).toEqual([]);
    expect(surface()?.status).toBe("ready");
    expect(textOf(surface(), "title")).toBe("Fixed");
  });

  it("keeps a rejection at ready when the component is still invalid", () => {
    const { receive, surface } = setup();
    receive(create("Hello"));
    receive({
      type: "surface.update",
      patch: [
        { op: "replace", path: "/components/title/props/text", value: 5 },
      ],
    });

    receive({ type: "surface.status", status: "ready" });

    expect(surface()?.clientRejected).toHaveLength(1);
    expect(surface()?.clientRejected[0]?.reason).toContain("title");
  });

  it("keeps the values that the user set when it rebuilds at ready", () => {
    const { receive, surface } = setup();
    receive({
      type: "surface.create",
      catalog: { id: "app" },
      document: { ...titleDocument("Hello"), data: { name: "" } },
    });
    receive({
      type: "surface.update",
      patch: [
        { op: "replace", path: "/components/title/props/text", value: 5 },
      ],
    });
    receive({ type: "surface.data", set: { path: "/name", value: "Ada" } });
    receive(setTitle("Fixed"));

    receive({ type: "surface.status", status: "ready" });

    expect(surface()?.clientRejected).toEqual([]);
    expect(surface()?.model.dataModel.get("/name")).toBe("Ada");
  });

  it("removes the surface on surface.delete", () => {
    const { receive, surface } = setup();
    receive(create("Hello"));

    receive({ type: "surface.delete" });

    expect(surface()).toBeUndefined();
  });

  it("rebuilds the last ready state when a cancel reverts", () => {
    const { receive, surface } = setup();
    receive(create("Hello"));
    receive({ type: "surface.status", status: "ready" });
    // The next turn streams again, then the producer cancels it.
    receive({ type: "surface.status", status: "streaming" });
    receive(setTitle("Half written"));
    const model = surface()?.model;

    receive({ type: "surface.status", status: "cancelled", revert: true });

    expect(surface()?.model).not.toBe(model);
    expect(surface()?.status).toBe("error");
    expect(textOf(surface(), "title")).toBe("Hello");
  });

  it("reports the producer error issues as rejections", () => {
    const { receive, surface } = setup();
    receive(create("Hello"));

    receive({
      type: "issue",
      code: "UNKNOWN_COMPONENT",
      message: "No Chart",
      severity: "error",
      source: "validator",
    });

    expect(surface()?.serverRejected).toEqual([
      { index: 0, reason: "UNKNOWN_COMPONENT: No Chart" },
    ]);
  });
});

describe("createA2UIRenderBridge: reportError", () => {
  /** A bridge with a `reportError` spy, and a client per thread. */
  function setupReporting() {
    const reportError = vi.fn<(info: GenerativeUIErrorInfo) => void>();
    const manager = new GenerativeUISurfaceManager(ui);
    const bridge = createA2UIRenderBridge({ manager, ui, reportError });
    const connect = (threadId: string) => {
      const client = createClient({ binding: { send: async () => undefined } });
      client.subscribe((event) =>
        bridge.receive(event, { threadId, agentId: "chat" }),
      );
      return (message: Record<string, unknown>) =>
        client.receive({ standardUI: "0.1", ...message });
    };
    return { reportError, bridge, connect };
  }

  const missingChart = {
    type: "issue",
    surfaceId: "s1",
    code: "UNKNOWN_COMPONENT",
    message: 'Component "Chart" is not in catalog app.',
    severity: "error",
  };

  it("reports a producer error issue with its surface", () => {
    const { reportError, connect } = setupReporting();
    const receive = connect("t1");
    receive({ ...create("Hello"), surfaceId: "s1" });

    receive(missingChart);

    expect(reportError).toHaveBeenCalledTimes(1);
    const [info] = reportError.mock.calls[0]!;
    expect(info.kind).toBe("operation");
    expect(info.surfaceId).toBe("s1");
    expect(info.componentId).toBeUndefined();
    expect(info.error.message).toBe(
      'UNKNOWN_COMPONENT: Component "Chart" is not in catalog app.',
    );
  });

  it('reports an issue with no surface with the surface id ""', () => {
    const { reportError, connect } = setupReporting();

    connect("t1")({
      type: "issue",
      code: "SURFACE_EXISTS",
      message: "Delete it first.",
      severity: "error",
      componentId: "chart",
    });

    expect(reportError.mock.calls[0]?.[0]).toMatchObject({
      surfaceId: "",
      componentId: "chart",
    });
  });

  it("does not report a warning", () => {
    const { reportError, connect } = setupReporting();

    connect("t1")({ ...missingChart, severity: "warning" });

    expect(reportError).not.toHaveBeenCalled();
  });

  it("reports an issue once for each thread", () => {
    const { reportError, connect } = setupReporting();

    connect("t1")(missingChart);
    // A client that restores the thread gets the stored issue again.
    connect("t1")(missingChart);
    expect(reportError).toHaveBeenCalledTimes(1);

    connect("t2")(missingChart);
    expect(reportError).toHaveBeenCalledTimes(2);
  });

  it("reports an issue again after dispose", () => {
    const { reportError, bridge, connect } = setupReporting();
    const receive = connect("t1");
    receive(missingChart);

    bridge.dispose();
    receive(missingChart);

    expect(reportError).toHaveBeenCalledTimes(2);
  });
});
