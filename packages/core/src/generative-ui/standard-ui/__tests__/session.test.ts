import { EventType } from "@ag-ui/client";
import { describe, expect, it } from "vitest";
import { CopilotKitCore } from "../../../core/core";
import { GenerativeUISurfaceManager, surfaceKey } from "../../surface-manager";
import { createStandardUISession } from "../session";
import type { StandardUISession } from "../session";
import { ScriptedAgent, activityContent, textOf, ui } from "./fixtures";

/**
 * A real core, manager and session, and an agent whose history holds one
 * Standard UI surface, `s1`, with `syncData: "always"`.
 */
function setup() {
  const copilotkit = new CopilotKitCore({});
  const agent = new ScriptedAgent();
  copilotkit.addAgent__unsafe_dev_only({ id: "chat", agent });
  agent.setMessages([
    {
      id: "standard-ui:s1",
      role: "activity",
      activityType: "standard-ui",
      content: activityContent("s1", "Hello"),
    },
  ]);
  let session: StandardUISession | undefined;
  const manager = new GenerativeUISurfaceManager(ui, {
    onUserWrite: (write) => session?.onUserWrite(write),
  });
  session = createStandardUISession({ copilotkit, manager, ui });
  session.attach(agent);
  return { copilotkit, agent, manager, session };
}

describe("createStandardUISession", () => {
  it("shows the surfaces that the agent history restores", () => {
    const { manager, session } = setup();

    expect(textOf(manager.getSurface("t1", "s1"), "title")).toBe("Hello");
    expect(session.owns("t1", "s1")).toBe(true);
    expect(session.owns("t1", "other")).toBe(false);
  });

  it("sends a user write in the envelope of the next run", async () => {
    const { copilotkit, agent, manager } = setup();
    const model = manager.getSurface("t1", "s1")?.model;

    manager.setOwnedValue(surfaceKey("t1", "s1"), "/name", "Ada");
    await copilotkit.runAgent({ agent });

    const envelope = agent.runs[0]?.forwardedProps["standard-ui"];
    expect(envelope.sync.surfaces.s1.data).toEqual({ name: "Ada" });
    // The manager wrote the value itself: the surface is not rebuilt.
    expect(manager.getSurface("t1", "s1")?.model).toBe(model);
  });

  it("sends a user event as an action and resolves when the run ends", async () => {
    const { agent, session } = setup();

    await session.sendAction(
      agent,
      {
        name: "buy",
        surfaceId: "s1",
        componentId: "title",
        context: { sku: "a" },
      },
      "Buy a",
    );

    const [run] = agent.runs;
    expect(run?.forwardedProps["standard-ui"].action).toMatchObject({
      name: "buy",
      surfaceId: "s1",
      componentId: "title",
      params: { sku: "a" },
      delivery: "message",
      userMessage: "Buy a",
    });
    expect(run?.messages.at(-1)?.content).toBe("Buy a");
  });

  it("keeps one client per thread when the agent moves to another thread", async () => {
    const { copilotkit, agent, manager, session } = setup();
    manager.setOwnedValue(surfaceKey("t1", "s1"), "/name", "Ada");

    // The app reuses the agent for thread t2, with the history of t2.
    agent.threadId = "t2";
    agent.setMessages([
      {
        id: "standard-ui:s2",
        role: "activity",
        activityType: "standard-ui",
        content: activityContent("s2", "Bye"),
      },
    ]);
    session.attach(agent);
    agent.script = () => [
      {
        type: EventType.ACTIVITY_SNAPSHOT,
        messageId: "standard-ui:s3",
        activityType: "standard-ui",
        content: activityContent("s3", "New"),
      },
    ];
    await copilotkit.runAgent({ agent });
    agent.script = () => [];

    expect(textOf(manager.getSurface("t2", "s2"), "title")).toBe("Bye");
    // Only the client of t2 reads the run on t2.
    expect(textOf(manager.getSurface("t2", "s3"), "title")).toBe("New");
    expect(manager.getSurface("t1", "s3")).toBeUndefined();
    expect(textOf(manager.getSurface("t1", "s1"), "title")).toBe("Hello");
    expect(session.owns("t2", "s2")).toBe(true);
    expect(session.owns("t2", "s1")).toBe(false);
    const t2Surfaces =
      agent.runs[0]?.forwardedProps["standard-ui"].sync.surfaces;
    expect(Object.keys(t2Surfaces)).toEqual(["s2"]);
    expect(session.owns("t1", "s3")).toBe(false);

    // Back on t1, the run carries the client of t1 with the user write.
    agent.threadId = "t1";
    session.attach(agent);
    await copilotkit.runAgent({ agent });

    const t1Surfaces =
      agent.runs[1]?.forwardedProps["standard-ui"].sync.surfaces;
    expect(Object.keys(t1Surfaces)).toEqual(["s1"]);
    expect(t1Surfaces.s1.data).toEqual({ name: "Ada" });
  });

  it("stops sending the envelope after dispose", () => {
    const { copilotkit, session } = setup();

    session.dispose();

    expect(copilotkit.getPropertiesForAgent("chat")).not.toHaveProperty(
      "standard-ui",
    );
  });
});
