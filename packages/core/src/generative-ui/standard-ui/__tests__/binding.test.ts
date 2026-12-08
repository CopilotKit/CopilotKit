import { EventType } from "@ag-ui/client";
import { createClient } from "@standard_ui/client";
import type { ClientEvent } from "@standard_ui/client";
import { describe, expect, it } from "vitest";
import { CopilotKitCore } from "../../../core/core";
import { createCopilotKitStandardUIBinding } from "../binding";
import { ScriptedAgent, activityContent, titleDocument } from "./fixtures";

/** A real core with the scripted agent, and a client over the binding. */
function setup(prepare: (agent: ScriptedAgent) => void = () => undefined) {
  const copilotkit = new CopilotKitCore({});
  const agent = new ScriptedAgent();
  copilotkit.addAgent__unsafe_dev_only({ id: "chat", agent });
  prepare(agent);
  const events: ClientEvent[] = [];
  const client = createClient({
    binding: createCopilotKitStandardUIBinding({ copilotkit, agent }),
  });
  client.subscribe((event) => events.push(event));
  return { copilotkit, agent, client, events };
}

/** The message types of the surface events, in order. */
function messageTypes(events: ClientEvent[]) {
  return events.map((event) =>
    event.type === "issue" ? "issue" : event.message?.type,
  );
}

describe("createCopilotKitStandardUIBinding", () => {
  it("gives the client the activity snapshot and delta of a run", async () => {
    const { copilotkit, agent, client, events } = setup();
    agent.script = () => [
      {
        type: EventType.ACTIVITY_SNAPSHOT,
        messageId: "standard-ui:s1",
        activityType: "standard-ui",
        content: activityContent("s1", "Hello"),
      },
      {
        type: EventType.ACTIVITY_DELTA,
        messageId: "standard-ui:s1",
        activityType: "standard-ui",
        patch: [
          {
            op: "replace",
            path: "/document/components/title/props/text",
            value: "Bye",
          },
          { op: "replace", path: "/rev", value: 1 },
        ],
      },
    ];

    await copilotkit.runAgent({ agent });

    expect(messageTypes(events)).toEqual(["surface.create", "surface.update"]);
    expect(client.getSurface("s1")?.document).toEqual(titleDocument("Bye"));
  });

  it("restores a surface from the activity messages of the agent at connect", () => {
    const { client } = setup((agent) => {
      agent.setMessages([
        {
          id: "standard-ui:s1",
          role: "activity",
          activityType: "standard-ui",
          content: activityContent("s1", "Hello"),
        },
      ]);
    });

    expect(client.getSurface("s1")?.document).toEqual(titleDocument("Hello"));
  });

  it("adds the user message of an action and runs with the envelope", async () => {
    const { agent, client } = setup();

    await client.action({
      surfaceId: "s1",
      name: "buy",
      params: { sku: "a" },
      delivery: "message",
    });

    const [run] = agent.runs;
    expect(run?.forwardedProps["standard-ui"].action).toMatchObject({
      type: "action",
      surfaceId: "s1",
      name: "buy",
      params: { sku: "a" },
    });
    expect(run?.messages.map((message) => message.content)).toEqual([
      'buy {"sku":"a"}',
    ]);
  });

  it("takes the user message back and rejects when the run does not start", async () => {
    const { agent, client } = setup((scripted) => {
      scripted.failing = true;
    });

    const sent = client.action({
      surfaceId: "s1",
      name: "buy",
      delivery: "message",
    });

    await expect(sent).rejects.toThrow("The agent run did not start.");
    expect(agent.messages).toEqual([]);
  });
});
