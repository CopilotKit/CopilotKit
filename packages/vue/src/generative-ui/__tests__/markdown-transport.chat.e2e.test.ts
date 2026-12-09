import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/vue";
import { describe, expect, it } from "vitest";
import { defineComponent } from "vue";
import { z } from "zod";
import CopilotKitProvider from "../../providers/CopilotKitProvider.vue";
import CopilotChatConfigurationProvider from "../../providers/CopilotChatConfigurationProvider.vue";
import CopilotChat from "../../components/chat/CopilotChat.vue";
import type { BaseEvent } from "@ag-ui/client";
import {
  runFinishedEvent,
  runStartedEvent,
  textMessageContentEvent,
  textMessageEndEvent,
  textMessageStartEvent,
} from "../../__tests__/utils/test-helpers";
import { createGenerativeUI } from "../catalog";
import GenerativeUISurface from "../GenerativeUISurface.vue";
import { useGenerativeUIFunction } from "../hooks";
import { CapturingAgent } from "./helpers/capturing-agent";
import { buttonDocument, standardUISnapshot } from "./helpers/standard-ui";

// The rendering cases of React's markdown-transport.test.tsx, at the same
// boundary: the real `CopilotKitProvider` with the markdown transport, and
// `CopilotChat`. The context cases are in markdown-transport.test.ts. The
// agent streams the text, and the `standard-ui` activity that the runtime
// makes for each UI fence when the fence closes.
//
// React's "renders the fence as code when MarkdownRenderer gets no message
// id" has no Vue counterpart: Vue has no standalone `MarkdownRenderer`, and
// the assistant message always has an id (`AssistantMessage.id` is
// required), so it always gives one to `MarkdownSurfaces`.

const Button = defineComponent({
  props: { label: { type: String, required: true } },
  template: `<button>{{ label }}</button>`,
});
const Column = defineComponent({
  template: `<div><slot name="children" /></div>`,
});
const Text = defineComponent({
  props: { text: { type: String, required: true } },
  template: `<p data-testid="surface-text">{{ text }}</p>`,
});

const ui = createGenerativeUI({
  id: "shop",
  functions: {
    addToCart: { parameters: z.object({ sku: z.string() }) },
  },
  components: {
    Button: { component: Button, props: z.object({ label: z.string() }) },
    Column: { component: Column, slots: { children: "multiple" } },
    Text: { component: Text, props: z.object({ text: z.string() }) },
  },
});

const T = "thread-1";
const TARGET_DESCRIPTION = "Next to the product list.";

/** A UI fence. The client reads only its position, not its body. */
const FENCE = "```a2ui\n{}\n```\n";

const AddToCart = defineComponent({
  setup() {
    useGenerativeUIFunction(ui, "addToCart", () => undefined);
    return () => null;
  },
});

function setup() {
  CapturingAgent.inputs = [];
  const agent = new CapturingAgent();
  const other = new CapturingAgent();
  const Host = defineComponent({
    components: {
      CopilotKitProvider,
      CopilotChatConfigurationProvider,
      CopilotChat,
      GenerativeUISurface,
      AddToCart,
    },
    setup: () => ({ agent, other, ui, T, TARGET_DESCRIPTION }),
    template: `
      <CopilotKitProvider
        :agents__unsafe_dev_only="{ default: agent, other }"
        :generativeUI="{ ui, transport: 'markdown' }"
      >
        <CopilotChatConfigurationProvider agent-id="default" :thread-id="T">
          <AddToCart />
          <section data-testid="inline">
            <GenerativeUISurface id="recommendations" :description="TARGET_DESCRIPTION">
              <span>No recommendations yet</span>
            </GenerativeUISurface>
          </section>
          <div style="height: 400px">
            <CopilotChat :welcome-screen="false" />
          </div>
        </CopilotChatConfigurationProvider>
      </CopilotKitProvider>
    `,
  });
  render(Host);
  return { agent, other };
}

/**
 * Sends `text` from the chat input, and waits until the run has started.
 * The capturing agent does not buffer events, so the test emits after this.
 */
async function send(text: string) {
  // One macrotask lets core end the previous run first.
  await new Promise((resolve) => setTimeout(resolve, 0));
  const runs = CapturingAgent.inputs.length;
  const input = await screen.findByRole("textbox");
  await fireEvent.update(input, text);
  await fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
  await waitFor(() => expect(screen.getByText(text)).toBeTruthy());
  await waitFor(() => expect(CapturingAgent.inputs).toHaveLength(runs + 1));
}

/**
 * Sends `prompt`, then answers with one assistant message, `messageId`.
 * `parts` are its text chunks and the events between them, in order.
 */
async function reply(
  agent: CapturingAgent,
  prompt: string,
  messageId: string,
  parts: Array<string | BaseEvent>,
) {
  await send(prompt);
  agent.emit(runStartedEvent({ threadId: T, runId: messageId }));
  agent.emit(textMessageStartEvent(messageId));
  for (const part of parts) {
    agent.emit(
      typeof part === "string"
        ? textMessageContentEvent(messageId, part)
        : part,
    );
  }
  agent.emit(textMessageEndEvent(messageId));
  agent.emit(runFinishedEvent({ threadId: T, runId: messageId }));
}

const chatSurfaces = () =>
  document.querySelectorAll<HTMLElement>("[data-generative-ui-chat-surface]");

/**
 * The innermost element that holds the whole text. The built-in markdown
 * renderer puts each word in its own span, so a text match by element fails;
 * this finds the element whose text is exactly `text`.
 */
function findProse(text: string) {
  return screen.findByText(
    (_, element) =>
      element?.textContent === text &&
      ![...element.children].some((child) => child.textContent === text),
  );
}

describe("markdown transport", () => {
  it("renders the surface of a fence in the message and the prose around it as markdown", async () => {
    const { agent } = setup();

    await reply(agent, "show", "m1", [
      `Here is **the offer**:\n${FENCE}`,
      standardUISnapshot("m1", buttonDocument("Buy")),
    ]);

    await waitFor(() => expect(chatSurfaces()).toHaveLength(1));
    expect(chatSurfaces()[0].dataset.generativeUiChatSurface).toBe("m1");
    expect(within(chatSurfaces()[0]).getByRole("button").textContent).toBe(
      "Buy",
    );
    // The markdown renders after a tick.
    expect((await findProse("the offer")).closest("strong")).not.toBeNull();
    expect(screen.queryByText(/a2ui/)).toBeNull();
  });

  it("shows nothing for a fence until its surface has a root component", async () => {
    const { agent } = setup();
    await send("show");
    agent.emit(runStartedEvent({ threadId: T, runId: "r1" }));
    agent.emit(textMessageStartEvent("m1"));

    agent.emit(textMessageContentEvent("m1", `Hi\n${FENCE}`));
    agent.emit(
      standardUISnapshot(
        "m1",
        { root: "root", components: {} },
        { status: "streaming" },
      ),
    );
    // The prose of the message is on screen, and the fence shows nothing.
    await screen.findByText("Hi");
    expect(chatSurfaces()).toHaveLength(0);

    agent.emit(standardUISnapshot("m1", buttonDocument("Buy"), { rev: 1 }));
    agent.emit(textMessageEndEvent("m1"));
    agent.emit(runFinishedEvent({ threadId: T, runId: "r1" }));
    await waitFor(() => expect(chatSurfaces()).toHaveLength(1));
    expect(within(chatSurfaces()[0]).getByRole("button").textContent).toBe(
      "Buy",
    );
  });

  it("renders the fence of a later reply from the surface of that reply, under it", async () => {
    const { agent } = setup();
    await reply(agent, "show", "m1", [
      FENCE,
      standardUISnapshot("m1", buttonDocument("Buy")),
    ]);
    await waitFor(() => expect(chatSurfaces()).toHaveLength(1));

    await reply(agent, "another", "m2", [
      `Another one.\n${FENCE}`,
      standardUISnapshot("m2", buttonDocument("Buy now")),
    ]);

    await waitFor(() => expect(chatSurfaces()).toHaveLength(2));
    expect(within(chatSurfaces()[0]).getByRole("button").textContent).toBe(
      "Buy",
    );
    expect(within(chatSurfaces()[1]).getByRole("button").textContent).toBe(
      "Buy now",
    );
    const secondMessage = document.querySelector('[data-message-id="m2"]');
    expect(secondMessage?.contains(chatSurfaces()[1])).toBe(true);
    expect(await findProse("Another one.")).toBeTruthy();
  });

  it("renders a surface for a named target inside <GenerativeUISurface id> and not in the chat", async () => {
    const { agent } = setup();

    await reply(agent, "recommend", "m1", [
      FENCE,
      standardUISnapshot("m1", buttonDocument("Try this"), {
        target: "recommendations",
      }),
    ]);

    const inline = screen.getByTestId("inline");
    await waitFor(() =>
      expect(within(inline).getByRole("button").textContent).toBe("Try this"),
    );
    expect(chatSurfaces()).toHaveLength(0);
  });
});
