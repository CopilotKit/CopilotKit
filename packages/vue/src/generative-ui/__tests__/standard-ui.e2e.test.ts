import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/vue";
import { describe, expect, it } from "vitest";
import { defineComponent } from "vue";
import type { PropType } from "vue";
import { z } from "zod";
import { EventType } from "@ag-ui/client";
import type { BaseEvent, Message, RunAgentInput } from "@ag-ui/client";
import { from } from "rxjs";
import CopilotKitProvider from "../../providers/CopilotKitProvider.vue";
import CopilotChatConfigurationProvider from "../../providers/CopilotChatConfigurationProvider.vue";
import CopilotChat from "../../components/chat/CopilotChat.vue";
import {
  runFinishedEvent,
  runStartedEvent,
  textMessageContentEvent,
  textMessageEndEvent,
  textMessageStartEvent,
} from "../../__tests__/utils/test-helpers";
import { createGenerativeUI } from "../catalog";
import ModelField from "./fixtures/ModelField.vue";
import { CapturingAgent } from "./helpers/capturing-agent";
import {
  buttonDocument,
  standardUIContent,
  standardUISnapshot,
} from "./helpers/standard-ui";

// The Standard UI wire at the provider boundary: the real
// `CopilotKitProvider` and `CopilotChat`, an agent that emits the
// `standard-ui` activities that the runtime makes, and the runs that the
// surfaces start.

const Button = defineComponent({
  props: {
    label: { type: String, required: true },
    onClick: Function as PropType<(args: Record<string, never>) => unknown>,
  },
  template: `<button type="button" @click="onClick?.({})">{{ label }}</button>`,
});
const Column = defineComponent({
  template: `<div><slot name="children" /></div>`,
});

const ui = createGenerativeUI({
  id: "shop",
  components: {
    Column: { component: Column, slots: { children: "multiple" } },
    Button: {
      component: Button,
      props: z.object({ label: z.string() }),
      events: { onClick: { parameters: z.object({}) } },
    },
    ModelField: {
      component: ModelField,
      props: z.object({
        label: z.string().optional(),
        value: z.string().default(""),
      }),
      writable: ["value"],
    },
  },
});

const T = "thread-1";

/** A Column with a name field bound to `/name` and a Buy button. */
const orderDocument = {
  root: "root",
  components: {
    root: { type: "Column", children: ["name", "buy"] },
    name: {
      type: "ModelField",
      props: { label: "Name", value: { $bind: "/name" } },
    },
    buy: {
      type: "Button",
      props: { label: "Buy" },
      handlers: {
        onClick: [{ do: "emit", name: "buy", params: { sku: "a" } }],
      },
    },
  },
};

/** The order surface comes from the render-tool call `tc1`. */
const ORDER = { toolCallId: "tc1", data: { name: "Ada" } };

/** An agent whose connect loads a stored thread: `history` is its messages. */
class HistoryAgent extends CapturingAgent {
  constructor(private readonly history: Message[]) {
    super();
  }

  protected connect(input: RunAgentInput) {
    const { threadId, runId } = input;
    return from<BaseEvent[]>([
      { type: EventType.RUN_STARTED, threadId, runId },
      { type: EventType.MESSAGES_SNAPSHOT, messages: this.history },
      { type: EventType.RUN_FINISHED, threadId, runId },
    ]);
  }

  clone() {
    const cloned = new HistoryAgent(this.history);
    cloned.agentId = this.agentId;
    return cloned;
  }
}

function setup({
  transport = "tool",
  agent = new CapturingAgent(),
}: { transport?: "tool" | "markdown"; agent?: CapturingAgent } = {}) {
  CapturingAgent.inputs = [];
  const Host = defineComponent({
    components: {
      CopilotKitProvider,
      CopilotChatConfigurationProvider,
      CopilotChat,
    },
    setup: () => ({ agent, ui, T, transport }),
    template: `
      <CopilotKitProvider
        :agents__unsafe_dev_only="{ default: agent }"
        :generativeUI="{ ui, transport }"
      >
        <CopilotChatConfigurationProvider agent-id="default" :thread-id="T">
          <div style="height: 400px">
            <CopilotChat :welcome-screen="false" />
          </div>
        </CopilotChatConfigurationProvider>
      </CopilotKitProvider>
    `,
  });
  render(Host);
  return { agent };
}

/**
 * Sends `text` from the chat input, and waits until the run has started.
 * The capturing agent does not buffer events, so the test emits after this.
 */
async function send(text: string) {
  // One macrotask lets core end the previous run first.
  await new Promise((resolve) => setTimeout(resolve, 0));
  const runs = CapturingAgent.inputs.length;
  // A surface can have its own text boxes, so the chat input is found by id.
  const input = await screen.findByTestId("copilot-chat-input-textarea");
  await fireEvent.update(input, text);
  await fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
  await waitFor(() => expect(CapturingAgent.inputs).toHaveLength(runs + 1));
}

/** Sends `prompt`, and answers with `events` in one run. */
async function reply(
  agent: CapturingAgent,
  prompt: string,
  events: BaseEvent[],
) {
  await send(prompt);
  agent.emit(runStartedEvent({ threadId: T, runId: prompt }));
  for (const event of events) agent.emit(event);
  agent.emit(runFinishedEvent({ threadId: T, runId: prompt }));
}

/** Ends the run that a surface started, and waits for it. */
async function finishNextRun(agent: CapturingAgent, runs: number) {
  await waitFor(() => expect(CapturingAgent.inputs).toHaveLength(runs + 1));
  agent.emit(runStartedEvent({ threadId: T, runId: `run-${runs}` }));
  agent.emit(runFinishedEvent({ threadId: T, runId: `run-${runs}` }));
  return CapturingAgent.inputs[runs];
}

const chatSurface = (surfaceId: string) =>
  document.querySelector<HTMLElement>(
    `[data-generative-ui-chat-surface="${surfaceId}"]`,
  );
const messageElement = (id: string) =>
  document.querySelector<HTMLElement>(`[data-message-id="${id}"]`);
const chatSurfaces = () =>
  document.querySelectorAll<HTMLElement>("[data-generative-ui-chat-surface]");

/** Shows the order surface `tc1` of a render-tool call in the chat. */
async function showOrder(agent: CapturingAgent) {
  await reply(agent, "order", [
    standardUISnapshot("tc1", orderDocument, ORDER),
  ]);
  await waitFor(() => expect(chatSurface("tc1")).not.toBeNull());
  return chatSurface("tc1")!;
}

describe("Standard UI surfaces", () => {
  it("draws a standard-ui chat surface in the chat card", async () => {
    const { agent } = setup();

    const surface = await showOrder(agent);

    expect(within(surface).getByRole("button").textContent).toBe("Buy");
    expect(within(surface).getByLabelText<HTMLInputElement>("Name").value).toBe(
      "Ada",
    );
  });

  it("starts a run with the Standard UI action of a click and its user message", async () => {
    const { agent } = setup();
    const surface = await showOrder(agent);
    const runs = CapturingAgent.inputs.length;

    await fireEvent.click(within(surface).getByRole("button"));

    const input = await finishNextRun(agent, runs);
    expect(input.forwardedProps["standard-ui"].action).toMatchObject({
      surfaceId: "tc1",
      name: "buy",
      params: { sku: "a" },
      delivery: "message",
      userMessage: "Buy\n\nsku: a",
    });
    expect(input.messages.at(-1)).toMatchObject({
      role: "user",
      content: "Buy\n\nsku: a",
    });
  });

  it("sends a user edit in the sync of the next run", async () => {
    const { agent } = setup();
    const surface = await showOrder(agent);

    await fireEvent.update(within(surface).getByLabelText("Name"), "Grace");
    await reply(agent, "next", []);

    const input = CapturingAgent.inputs.at(-1);
    expect(input?.forwardedProps["standard-ui"].sync.surfaces.tc1.data).toEqual(
      { name: "Grace" },
    );
  });

  it("draws the surface of an a2ui fence once, inside its message", async () => {
    const { agent } = setup({ transport: "markdown" });

    await reply(agent, "show", [
      textMessageStartEvent("m1"),
      textMessageContentEvent("m1", "Here it is:\n```a2ui\n{}\n```\n"),
      // The runtime sends the surface when the fence closes.
      standardUISnapshot("m1", buttonDocument("Buy")),
      textMessageContentEvent("m1", "Done."),
      textMessageEndEvent("m1"),
    ]);

    await waitFor(() =>
      expect(
        within(messageElement("m1")!).getByRole("button", { name: "Buy" }),
      ).toBeTruthy(),
    );
    // The activity of the fence surface is in the chat too. It must not
    // draw the surface a second time.
    await waitFor(() =>
      expect(agent.messages.map((entry) => entry.id)).toEqual(
        expect.arrayContaining(["m1", "standard-ui:m1"]),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(chatSurfaces()).toHaveLength(1);
    const surface = chatSurfaces()[0];
    expect(surface.dataset.a2uiMarkdownSurface).toBe("m1");
    expect(messageElement("m1")?.contains(surface)).toBe(true);
  });

  it("restores the surfaces of a stored thread when its agent connects", async () => {
    const agent = new HistoryAgent([
      { id: "u1", role: "user", content: "order" },
      {
        id: "standard-ui:tc1",
        role: "activity",
        activityType: "standard-ui",
        content: standardUIContent("tc1", orderDocument, ORDER),
      },
    ]);

    setup({ agent });

    await waitFor(() => expect(chatSurface("tc1")).not.toBeNull());
    expect(within(chatSurface("tc1")!).getByRole("button").textContent).toBe(
      "Buy",
    );
    expect(CapturingAgent.inputs).toHaveLength(0);
  });
});
