// The client half of the Standard UI wire contract. It replays the AG-UI
// events that the runtime test `standard-ui-wire.test.ts` of
// @copilotkit/runtime wrote into `wire/`, through a real core, session and
// surface manager.
import { readFileSync } from "node:fs";
import { EventType } from "@ag-ui/client";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import { createGenerativeUI } from "@copilotkit/shared/generative-ui";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { CopilotKitCore } from "../../../core/core";
import { buildCatalogManifest } from "../../manifest";
import { GenerativeUISurfaceManager, surfaceKey } from "../../surface-manager";
import type { ManagedSurface } from "../../surface-manager";
import { ɵsplitMessageFences } from "../fences";
import { createStandardUISession } from "../session";
import type { StandardUISession } from "../session";
import { ScriptedAgent } from "./fixtures";

const Noop = () => null;

/** The client UI of the wire fixtures: the runtime test sends its catalog. */
const ui = createGenerativeUI({
  id: "wire",
  components: {
    Card: { component: Noop, slots: { child: "single" } },
    Column: { component: Noop, slots: { children: "multiple" } },
    Text: { component: Noop, props: z.object({ text: z.string() }) },
    Button: {
      component: Noop,
      props: z.object({ label: z.string() }),
      events: { onClick: { parameters: z.object({}) } },
    },
    TextField: {
      component: Noop,
      props: z.object({ label: z.string(), value: z.string().default("") }),
      writable: ["value"],
    },
  },
});

/** One wire fixture: the client input of the run, and the events it got. */
interface WireFixture {
  input: RunAgentInput;
  events: BaseEvent[];
}

type FixtureName =
  | "a2ui-tool.json"
  | "openui-tool.json"
  | "openui-markdown.json"
  | "reload.json";

function readFixture(name: FixtureName) {
  const url = new URL(`./wire/${name}`, import.meta.url);
  const fixture: WireFixture = JSON.parse(readFileSync(url, "utf8"));
  return fixture;
}

/** The surface id that the runtime gave the `render_ui` call. */
const SURFACE_ID = "call-1";

/**
 * A real core, manager and session, with a fresh agent. Its next run emits
 * the events of `name`, between its own RUN_STARTED and RUN_FINISHED.
 */
function replay(name: FixtureName) {
  const fixture = readFixture(name);
  const copilotkit = new CopilotKitCore({});
  const agent = new ScriptedAgent();
  copilotkit.addAgent__unsafe_dev_only({ id: "chat", agent });
  let session: StandardUISession | undefined;
  const manager = new GenerativeUISurfaceManager(ui, {
    onUserWrite: (write) => session?.onUserWrite(write),
  });
  session = createStandardUISession({ copilotkit, manager, ui });
  session.attach(agent);
  const isRunEdge = (event: BaseEvent) =>
    event.type === EventType.RUN_STARTED ||
    event.type === EventType.RUN_FINISHED;
  agent.script = () => fixture.events.filter((event) => !isRunEdge(event));
  return { fixture, copilotkit, agent, manager, session };
}

/** Replays `name` in one run, and returns the surface that it drew. */
async function drawn(name: FixtureName) {
  const replayed = replay(name);
  await replayed.copilotkit.runAgent({ agent: replayed.agent });
  const surface = replayed.manager.getSurface("t1", SURFACE_ID);
  return { ...replayed, surface };
}

/** Each component of a manager surface, by id: its type and its props. */
function componentsOf(surface: ManagedSurface | undefined) {
  const entries = [...(surface?.model.componentsModel.entries ?? [])];
  return Object.fromEntries(
    entries.map(([id, model]) => [
      id,
      { type: model.type, props: model.properties },
    ]),
  );
}

/**
 * The sign-up form that every fixture draws, with the `onClick` binding of
 * its Button.
 */
function signUpForm(onClick: { event: Record<string, unknown> }) {
  return {
    root: { type: "Card", props: { child: "col" } },
    col: {
      type: "Column",
      props: { children: ["title", "field", "submit"] },
    },
    title: { type: "Text", props: { text: "Sign up" } },
    field: {
      type: "TextField",
      props: { label: "Name", value: { "@path": "/name" } },
    },
    submit: { type: "Button", props: { label: "Submit", onClick } },
  };
}

const submitEvent = { event: { name: "submit" } };

describe("the Standard UI wire, replayed in core", () => {
  it("sends the catalog of the client UI in the fixtures", () => {
    const envelope =
      readFixture("a2ui-tool.json").input.forwardedProps.copilotkit.ui;

    expect(envelope["1.0"].inlineCatalogs[0].components).toEqual(
      buildCatalogManifest(ui).components,
    );
  });

  it.each([
    { name: "a2ui-tool.json", onClick: submitEvent },
    // The OpenUI action `@submit()` has params, so the event has a context.
    {
      name: "openui-tool.json",
      onClick: { event: { name: "submit", context: {} } },
    },
  ] as const)(
    "$name: draws the sign-up form as a ready surface",
    async ({ name, onClick }) => {
      const { surface } = await drawn(name);

      expect(surface?.status).toBe("ready");
      expect(componentsOf(surface)).toEqual(signUpForm(onClick));
    },
  );

  it("reload.json: a fresh client draws the same form from the snapshot alone", async () => {
    const { surface, session } = await drawn("reload.json");

    expect(session.owns("t1", SURFACE_ID)).toBe(true);
    expect(componentsOf(surface)).toEqual(signUpForm(submitEvent));
  });

  it("openui-markdown.json: the client finds each fence's surface by the id that the runtime gave it", async () => {
    const replayed = replay("openui-markdown.json");
    await replayed.copilotkit.runAgent({ agent: replayed.agent });
    const message = replayed.agent.messages.find((m) => m.id === "msg-1");
    const content = typeof message?.content === "string" ? message.content : "";

    const fenceIds = ɵsplitMessageFences(content, "msg-1").flatMap((part) =>
      part.kind === "fence" ? [part.surfaceId] : [],
    );

    expect(fenceIds).toEqual(["msg-1", "msg-1-1"]);
    for (const surfaceId of fenceIds) {
      const surface = replayed.manager.getSurface("t1", surfaceId);
      expect(componentsOf(surface)).toEqual(
        signUpForm({ event: { name: "submit", context: {} } }),
      );
    }
  });

  it("sends a user write to /name in the envelope of the agent's runs", async () => {
    const { copilotkit, manager } = await drawn("a2ui-tool.json");

    manager.setOwnedValue(surfaceKey("t1", SURFACE_ID), "/name", "Ada");

    const envelope = copilotkit.getPropertiesForAgent("chat")["standard-ui"];
    expect(envelope).toMatchObject({
      sync: { surfaces: { [SURFACE_ID]: { data: { name: "Ada" } } } },
    });
  });

  it("sends the submit event of the Button as a Standard UI action", async () => {
    const { agent, session } = await drawn("a2ui-tool.json");

    await session.sendAction(
      agent,
      {
        name: "submit",
        surfaceId: SURFACE_ID,
        componentId: "submit",
        context: {},
      },
      "Submit",
    );

    const run = agent.runs.at(-1);
    expect(run?.forwardedProps["standard-ui"].action).toMatchObject({
      name: "submit",
      surfaceId: SURFACE_ID,
      componentId: "submit",
    });
  });
});
