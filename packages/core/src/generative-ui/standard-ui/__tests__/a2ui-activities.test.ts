// A plain A2UI agent behind `StandardUIMiddleware({ a2uiActivities })`, as
// an app sets it up: its `a2ui-surface` activities become `standard-ui`
// surfaces, which a real core, session and surface manager draw.
import { EventType } from "@ag-ui/client";
import type { BaseEvent } from "@ag-ui/client";
import type {
  GenerativeUI,
  GenerativeUIErrorInfo,
} from "@copilotkit/shared/generative-ui";
import {
  STANDARD_CATALOG_ID,
  createGenerativeUI,
  exportA2UICatalog,
  standardDeclarations,
  withStandardParameterOrder,
} from "@copilotkit/shared/generative-ui";
import { createA2uiAdapter, toA2uiCatalog } from "@standard_ui/a2ui";
import { StandardUIMiddleware } from "@standard_ui/ag-ui/middleware";
import { describe, expect, it, vi } from "vitest";
import { CopilotKitCore } from "../../../core/core";
import { GenerativeUISurfaceManager } from "../../surface-manager";
import type { ManagedSurface } from "../../surface-manager";
import { createStandardUISession } from "../session";
import type { StandardUISession } from "../session";
import { ScriptedAgent, ui } from "./fixtures";

/** One `a2ui-surface` snapshot with the A2UI operations of one surface. */
function a2uiSnapshot(operations: unknown[]): BaseEvent {
  return {
    type: EventType.ACTIVITY_SNAPSHOT,
    messageId: "a2ui-1",
    activityType: "a2ui-surface",
    replace: true,
    content: { a2ui_operations: operations },
  } as BaseEvent;
}

/** A `createSurface` of surface `s1` in the app catalog. */
function createSurface(components: unknown[]) {
  return {
    version: "1.0",
    createSurface: { surfaceId: "s1", catalogId: ui.id, components },
  };
}

/**
 * Runs the agent once with `events`, through the middleware with the A2UI
 * adapter of the app catalog, into a session that reports to `reportError`.
 */
async function run(events: BaseEvent[], appUI: GenerativeUI = ui) {
  const reportError = vi.fn<(info: GenerativeUIErrorInfo) => void>();
  const copilotkit = new CopilotKitCore({});
  const agent = new ScriptedAgent();
  const adapter = createA2uiAdapter({
    catalogs: [toA2uiCatalog(exportA2UICatalog(appUI))],
  });
  agent.use(new StandardUIMiddleware({ a2uiActivities: { adapter } }));
  copilotkit.addAgent__unsafe_dev_only({ id: "chat", agent });
  let session: StandardUISession | undefined;
  const manager = new GenerativeUISurfaceManager(appUI, {
    onUserWrite: (write) => session?.onUserWrite(write),
  });
  session = createStandardUISession({
    copilotkit,
    manager,
    ui: appUI,
    reportError,
  });
  session.attach(agent);
  agent.script = () => events;
  await copilotkit.runAgent({ agent });
  return { reportError, manager, agent };
}

/** The messages of the errors that `reportError` got. */
function reported(reportError: ReturnType<typeof vi.fn>) {
  return reportError.mock.calls.map(([info]) => {
    const { kind, surfaceId, error } = info as GenerativeUIErrorInfo;
    return { kind, surfaceId, message: error.message };
  });
}

describe("an A2UI surface that the producer cannot convert", () => {
  it("reports a component that the catalog does not have, by name", async () => {
    const { reportError, manager } = await run([
      a2uiSnapshot([
        createSurface([
          { id: "root", component: "Column", children: ["fancy"] },
          { id: "fancy", component: "FancyThing", text: "Hi" },
        ]),
      ]),
    ]);

    expect(manager.getSurface("t1", "s1")?.status).toBe("error");
    expect(reported(reportError)).toEqual([
      {
        kind: "operation",
        surfaceId: "s1",
        message: `UNKNOWN_COMPONENT: Component "FancyThing" is not in catalog ${ui.id}.`,
      },
    ]);
  });

  it("reports a function that the catalog does not have, by name", async () => {
    const { reportError } = await run([
      a2uiSnapshot([
        createSurface([
          {
            id: "root",
            component: "Text",
            text: { "@call": "missingFn", args: {} },
          },
        ]),
      ]),
    ]);

    const messages = reported(reportError).map((entry) => entry.message);
    expect(messages).toContain(
      `UNKNOWN_FUNCTION: Function "missingFn" is not in catalog ${ui.id}.`,
    );
    expect(reported(reportError).every((e) => e.surfaceId === "s1")).toBe(true);
  });

  it("reports nothing for a surface that converts", async () => {
    const { reportError, manager } = await run([
      a2uiSnapshot([
        createSurface([
          { id: "root", component: "Column", children: ["title"] },
          { id: "title", component: "Text", text: "Hi" },
        ]),
      ]),
    ]);

    expect(manager.getSurface("t1", "s1")?.status).toBe("ready");
    expect(reportError).not.toHaveBeenCalled();
  });
});

/** The standard catalog, as a framework gives it, with no-op components. */
const standardUI = createGenerativeUI({
  id: STANDARD_CATALOG_ID,
  components: Object.fromEntries(
    Object.entries(withStandardParameterOrder(standardDeclarations)).map(
      ([name, declaration]) => [
        name,
        { ...declaration, component: () => null },
      ],
    ),
  ) as Parameters<typeof createGenerativeUI>[0]["components"],
});

const BASIC_CATALOG =
  "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json";

/** A surface of the A2UI 1.0 basic catalog, as an A2UI agent writes it. */
function basicSurface(components: unknown[]) {
  return a2uiSnapshot([
    {
      version: "1.0",
      createSurface: { surfaceId: "s1", catalogId: BASIC_CATALOG, components },
    },
  ]);
}

/** Each component of a surface: its type and its props. */
function componentsOf(surface: ManagedSurface | undefined) {
  const entries = [...(surface?.model.componentsModel.entries ?? [])];
  return Object.fromEntries(
    entries.map(([id, model]) => [
      id,
      { type: model.type, props: model.properties },
    ]),
  );
}

describe("a surface of the A2UI basic catalog, on the standard catalog", () => {
  it("draws a caption, a Markdown heading and a Markdown list", async () => {
    const { reportError, manager } = await run(
      [
        basicSurface([
          {
            id: "root",
            component: "Column",
            children: ["title", "hint", "list"],
          },
          { id: "title", component: "Text", text: "## Your flights" },
          {
            id: "hint",
            component: "Text",
            text: "Updated just now",
            variant: "caption",
          },
          {
            id: "list",
            component: "Text",
            text: "- Oslo\n- Rome",
            variant: "body",
          },
        ]),
      ],
      standardUI,
    );

    const surface = manager.getSurface("t1", "s1");
    expect(surface?.clientRejected).toEqual([]);
    expect(reportError).not.toHaveBeenCalled();
    expect(componentsOf(surface)).toMatchObject({
      title: { type: "Markdown", props: { text: "## Your flights" } },
      hint: { type: "Caption", props: { text: "Updated just now" } },
      list: { type: "Markdown", props: { text: "- Oslo\n- Rome" } },
    });
    expect(componentsOf(surface).hint?.props).not.toHaveProperty("variant");
  });

  it("binds the action of a Button to its onClick", async () => {
    const { manager } = await run(
      [
        basicSurface([
          {
            id: "root",
            component: "Button",
            child: "label",
            action: { event: { name: "book" } },
          },
          { id: "label", component: "Text", text: "Book" },
        ]),
      ],
      standardUI,
    );

    const surface = manager.getSurface("t1", "s1");
    expect(surface?.clientRejected).toEqual([]);
    expect(componentsOf(surface).root).toMatchObject({
      type: "Button",
      props: { child: "label", onClick: { event: { name: "book" } } },
    });
  });

  it("formats a date given as a string", async () => {
    const { reportError, manager } = await run(
      [
        basicSurface([
          {
            id: "root",
            component: "Text",
            text: {
              "@call": "formatDate",
              args: { value: "2026-01-16", format: "MMM d, yyyy" },
            },
          },
        ]),
      ],
      standardUI,
    );

    expect(reportError).not.toHaveBeenCalled();
    const surface = manager.getSurface("t1", "s1");
    expect(surface?.status).toBe("ready");
    expect(componentsOf(surface).root?.type).toBe("Text");
  });

  it("keeps the props of a component of the app catalog", async () => {
    const { manager } = await run([
      a2uiSnapshot([
        createSurface([
          { id: "root", component: "Column", children: ["title"] },
          { id: "title", component: "Text", text: "# Not a heading here" },
        ]),
      ]),
    ]);

    const surface = manager.getSurface("t1", "s1");
    expect(componentsOf(surface).title).toEqual({
      type: "Text",
      props: { text: "# Not a heading here" },
    });
  });
});
