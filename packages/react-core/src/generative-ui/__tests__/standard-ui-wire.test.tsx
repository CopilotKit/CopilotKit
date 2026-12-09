// The React half of the Standard UI wire contract. It replays the AG-UI
// events that the runtime test `standard-ui-wire.test.ts` of
// @copilotkit/runtime wrote into the `wire/` fixtures of @copilotkit/core,
// draws the surface with `SurfaceView`, and clicks its Button.
//
// The test builds the Standard UI session itself, and its `forwardEvent`
// sends a user event of a Standard UI surface with `session.sendAction`, as
// the generative UI root does.
import React from "react";
import type { ReactNode } from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { AbstractAgent, EventType } from "@ag-ui/client";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import { from } from "rxjs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { CopilotKitCore } from "@copilotkit/core";
import {
  GenerativeUISurfaceManager,
  createGenerativeUIDispatcher,
  createStandardUISession,
} from "@copilotkit/core/generative-ui";
import type { StandardUISession } from "@copilotkit/core/generative-ui";
import { createGenerativeUI } from "../catalog";
import { GenerativeUIRuntimeContext } from "../runtime-context";
import type { GenerativeUIRuntime } from "../runtime-context";
import { SurfaceView } from "../SurfaceView";

function Card({ child }: { child?: ReactNode }) {
  return <section>{child}</section>;
}
function Column({ children }: { children?: ReactNode }) {
  return <div>{children}</div>;
}
function Text({ text }: { text: string }) {
  return <h2>{text}</h2>;
}
function Button({
  label,
  onClick,
}: {
  label: string;
  onClick?: (args: Record<string, never>) => unknown;
}) {
  return <button onClick={() => onClick?.({})}>{label}</button>;
}
function TextField({
  label,
  value,
  setValue,
}: {
  label: string;
  value: string;
  setValue: (value: string) => void;
}) {
  return (
    <input
      aria-label={label}
      value={value}
      onChange={(e) => setValue(e.target.value)}
    />
  );
}

/** The client UI of the wire fixtures, with the catalog the runtime got. */
const ui = createGenerativeUI({
  id: "wire",
  components: {
    Card: { component: Card, slots: { child: "single" } },
    Column: { component: Column, slots: { children: "multiple" } },
    Text: { component: Text, props: z.object({ text: z.string() }) },
    Button: {
      component: Button,
      props: z.object({ label: z.string() }),
      events: { onClick: { parameters: z.object({}) } },
    },
    TextField: {
      component: TextField,
      props: z.object({ label: z.string(), value: z.string().default("") }),
      writable: ["value"],
    },
  },
});

/** The events of one wire fixture. */
interface WireFixture {
  events: BaseEvent[];
}

type FixtureName = "a2ui-tool.json" | "openui-tool.json";

function fixtureEvents(name: FixtureName) {
  const file = join(
    __dirname,
    "../../../../core/src/generative-ui/standard-ui/__tests__/wire",
    name,
  );
  const fixture: WireFixture = JSON.parse(readFileSync(file, "utf8"));
  const isRunEdge = (event: BaseEvent) =>
    event.type === EventType.RUN_STARTED ||
    event.type === EventType.RUN_FINISHED;
  return fixture.events.filter((event) => !isRunEdge(event));
}

/**
 * An agent that records the input of each run. Its next run emits
 * `script`, between its own RUN_STARTED and RUN_FINISHED, then the script
 * is empty.
 */
class ReplayAgent extends AbstractAgent {
  readonly runs: RunAgentInput[] = [];
  script: BaseEvent[] = [];

  constructor() {
    super({ agentId: "default", threadId: "t1" });
  }

  run(input: RunAgentInput) {
    this.runs.push(input);
    const events = this.script;
    this.script = [];
    return from([
      {
        type: EventType.RUN_STARTED,
        threadId: input.threadId,
        runId: input.runId,
      },
      ...events,
      {
        type: EventType.RUN_FINISHED,
        threadId: input.threadId,
        runId: input.runId,
      },
    ]);
  }
}

/** The surface id that the runtime gave the `render_ui` call. */
const SURFACE_ID = "call-1";

/** Replays `name` through a real core and session, then draws its surface. */
async function drawFixture(name: FixtureName) {
  const copilotkit = new CopilotKitCore({});
  const agent = new ReplayAgent();
  copilotkit.addAgent__unsafe_dev_only({ id: "default", agent });
  let session: StandardUISession | undefined;
  const manager = new GenerativeUISurfaceManager(ui, {
    onUserWrite: (write) => session?.onUserWrite(write),
  });
  session = createStandardUISession({ copilotkit, manager, ui });
  session.attach(agent);
  const runtime: GenerativeUIRuntime = {
    manager,
    ui,
    transport: "tool",
    config: { ui },
    reportError: () => {},
    forwardEvent: async (event) => {
      await session.sendAction(agent, event, event.name);
      return { ok: true, result: undefined };
    },
    dispatcher: createGenerativeUIDispatcher({
      getDeclared: () => ui.functions,
    }),
  };
  agent.script = fixtureEvents(name);
  await act(() => copilotkit.runAgent({ agent }));
  const surface = manager.getSurface("t1", SURFACE_ID);
  if (!surface) throw new Error(`${name} drew no surface ${SURFACE_ID}`);
  render(
    <GenerativeUIRuntimeContext.Provider value={runtime}>
      <SurfaceView surface={surface} />
    </GenerativeUIRuntimeContext.Provider>,
  );
  return agent;
}

describe.each(["a2ui-tool.json", "openui-tool.json"] as const)(
  "the Standard UI wire of %s, drawn by SurfaceView",
  (name) => {
    it("draws the title, the field and the Submit button", async () => {
      await drawFixture(name);

      expect(screen.getByRole("heading").textContent).toBe("Sign up");
      expect(screen.getByLabelText<HTMLInputElement>("Name").value).toBe("");
      expect(screen.getByRole("button").textContent).toBe("Submit");
    });

    it("sends a click on Submit as the submit action, with what the user typed", async () => {
      const agent = await drawFixture(name);

      fireEvent.change(screen.getByLabelText("Name"), {
        target: { value: "Ada" },
      });
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Submit" }));
      });

      await waitFor(() => expect(agent.runs).toHaveLength(2));
      const envelope = agent.runs[1]?.forwardedProps["standard-ui"];
      expect(envelope.action).toMatchObject({
        name: "submit",
        surfaceId: SURFACE_ID,
        componentId: "submit",
      });
      expect(envelope.sync.surfaces[SURFACE_ID].data).toEqual({
        name: "Ada",
      });
    });
  },
);
