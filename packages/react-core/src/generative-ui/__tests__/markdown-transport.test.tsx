import React from "react";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import type * as SharedModule from "@copilotkit/shared";
import { CopilotKitProvider } from "../../providers/CopilotKitProvider";
import { CopilotChatConfigurationProvider } from "../../providers/CopilotChatConfigurationProvider";
import { CopilotChat } from "../../components/chat/CopilotChat";
import { CopilotChatAssistantMessage } from "../../components/chat/CopilotChatAssistantMessage";
import { useCopilotKit } from "../../context";
import {
  MockStepwiseAgent,
  runFinishedEvent,
  runStartedEvent,
  textChunkEvent,
} from "../../__tests__/utils/test-helpers";
import { createGenerativeUI } from "../catalog";
import { GenerativeUISurface } from "../GenerativeUISurface";
import { useGenerativeUIFunction } from "../hooks";
import type { GenerativeUIMarkdownConfig } from "../runtime-context";
import {
  buttonDocument,
  standardUIDocument,
  standardUISnapshot,
} from "./standard-ui-fixtures";

// The shared test setup gives every randomUUID call the same id. Core keeps
// context entries by id, so the two entries would replace each other.
vi.mock("@copilotkit/shared", async (importOriginal) => ({
  ...(await importOriginal<typeof SharedModule>()),
  randomUUID: () => crypto.randomUUID(),
}));

class CapturingAgent extends MockStepwiseAgent {
  static inputs: RunAgentInput[] = [];
  run(input: RunAgentInput) {
    CapturingAgent.inputs.push(input);
    return super.run(input);
  }
}

function Button({ label }: { label: string }) {
  return <button>{label}</button>;
}

function Column({ children }: { children?: React.ReactNode }) {
  return <div>{children}</div>;
}

function Text({ text }: { text: string }) {
  return <p data-testid="surface-text">{text}</p>;
}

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

const create = (surfaceId: string) => ({
  version: "1.0",
  createSurface: { surfaceId, catalogId: "shop" },
});
const buttonRoot = (surfaceId: string, label: string) => ({
  version: "1.0",
  updateComponents: {
    surfaceId,
    components: [{ id: "root", component: "Button", label }],
  },
});

/** An a2ui fence with one operation per line. */
function fence(operations: object[], info = "") {
  const body = operations.map((op) => JSON.stringify(op)).join("\n");
  return `\`\`\`a2ui${info}\n${body}\n\`\`\`\n`;
}

function AddToCart() {
  useGenerativeUIFunction(ui, "addToCart", () => undefined);
  return null;
}

type CopilotKit = ReturnType<typeof useCopilotKit>["copilotkit"];

function setup(
  config: Partial<Omit<GenerativeUIMarkdownConfig, "renderer">> = {},
) {
  CapturingAgent.inputs = [];
  const agent = new CapturingAgent();
  const other = new CapturingAgent();
  const captured: { copilotkit?: CopilotKit } = {};
  function Probe() {
    captured.copilotkit = useCopilotKit().copilotkit;
    return null;
  }
  render(
    <CopilotKitProvider
      agents__unsafe_dev_only={{ default: agent, other }}
      generativeUI={{ ui, transport: "markdown", ...config }}
    >
      <CopilotChatConfigurationProvider agentId="default" threadId={T}>
        <Probe />
        <AddToCart />
        <section data-testid="inline">
          <GenerativeUISurface
            id="recommendations"
            description={TARGET_DESCRIPTION}
            fallback={<span>No recommendations yet</span>}
          />
        </section>
        <div style={{ height: 400 }}>
          <CopilotChat welcomeScreen={false} />
        </div>
      </CopilotChatConfigurationProvider>
    </CopilotKitProvider>,
  );
  return { agent, other, copilotkit: captured.copilotkit! };
}

/**
 * The streaming markdown renderer wraps words in their own segments, so find
 * the innermost element that holds the whole text.
 */
function findProse(text: string) {
  return screen.findByText(
    (_, element) =>
      element?.textContent === text &&
      ![...element.children].some((child) => child.textContent === text),
  );
}

async function send(text: string) {
  const input = await screen.findByRole("textbox");
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
  await waitFor(() => expect(screen.getByText(text)).toBeTruthy());
}

/**
 * Sends `prompt`, then streams `chunks` as one assistant message, then
 * `surfaces`: the `standard-ui` activities that the runtime makes for the
 * fences of the message.
 */
async function reply(
  agent: CapturingAgent,
  prompt: string,
  messageId: string,
  chunks: string[],
  surfaces: BaseEvent[] = [],
) {
  await send(prompt);
  agent.emit(runStartedEvent({ threadId: T, runId: messageId }));
  for (const chunk of chunks) agent.emit(textChunkEvent(messageId, chunk));
  for (const surface of surfaces) agent.emit(surface);
  agent.emit(runFinishedEvent({ threadId: T, runId: messageId }));
}

/** The runtime's activity for a fence surface whose root is a Button with `label`. */
function buttonSurface(surfaceId: string, label: string, target?: string) {
  return standardUISnapshot({
    surfaceId,
    document: buttonDocument(label),
    target,
  });
}

/** Runs `agent` once to the end. Returns the input of that run. */
async function runOnce(copilotkit: CopilotKit, agent: CapturingAgent) {
  const index = CapturingAgent.inputs.length;
  const pending = copilotkit.runAgent({ agent });
  await waitFor(() => expect(CapturingAgent.inputs).toHaveLength(index + 1));
  agent.emit(runStartedEvent());
  agent.emit(runFinishedEvent());
  await pending;
  return CapturingAgent.inputs[index]!;
}

const chatSurfaces = () =>
  document.querySelectorAll<HTMLElement>("[data-generative-ui-chat-surface]");

describe("markdown transport", () => {
  it("renders the runtime's surface of a fence in the message and the prose around it as markdown", async () => {
    const { agent } = setup();

    await reply(
      agent,
      "show",
      "m1",
      [
        `Here is **the offer**:\n${fence([create("s1"), buttonRoot("s1", "Buy")])}`,
      ],
      [buttonSurface("m1", "Buy")],
    );

    await waitFor(() => expect(chatSurfaces()).toHaveLength(1));
    expect(chatSurfaces()[0]!.dataset.generativeUiChatSurface).toBe("m1");
    expect(within(chatSurfaces()[0]!).getByRole("button").textContent).toBe(
      "Buy",
    );
    expect((await findProse("the offer")).closest("strong")).not.toBeNull();
    expect(screen.queryByText(/createSurface/)).toBeNull();
  });

  it("renders the fence as code when MarkdownRenderer gets no message id", async () => {
    render(
      <CopilotKitProvider generativeUI={{ ui, transport: "markdown" }}>
        <CopilotChatAssistantMessage.MarkdownRenderer
          content={fence([create("s1"), buttonRoot("s1", "Buy")])}
        />
      </CopilotKitProvider>,
    );
    // Without the id, the fences of the message cannot be found, so the
    // fence stays visible instead of disappearing.
    await waitFor(() =>
      expect(document.body.textContent).toContain("createSurface"),
    );
    expect(chatSurfaces()).toHaveLength(0);
  });

  it("shows nothing for a fence until the runtime sends its surface", async () => {
    const { agent } = setup();
    await send("show");
    agent.emit(runStartedEvent({ threadId: T, runId: "r1" }));

    agent.emit(textChunkEvent("m1", `Hi\n${fence([create("s1")])}`));
    expect(chatSurfaces()).toHaveLength(0);

    agent.emit(buttonSurface("m1", "Buy"));
    agent.emit(runFinishedEvent({ threadId: T, runId: "r1" }));
    await waitFor(() => expect(chatSurfaces()).toHaveLength(1));
    expect(within(chatSurfaces()[0]!).getByRole("button").textContent).toBe(
      "Buy",
    );
  });

  it("renders the second fence of a message from the surface <messageId>-1", async () => {
    const { agent } = setup();

    await reply(
      agent,
      "show",
      "m1",
      [
        `${fence([create("a"), buttonRoot("a", "First")])}Between.\n${fence([create("b"), buttonRoot("b", "Second")])}`,
      ],
      [buttonSurface("m1", "First"), buttonSurface("m1-1", "Second")],
    );

    await waitFor(() => expect(chatSurfaces()).toHaveLength(2));
    const labels = [...chatSurfaces()].map((surface) => [
      surface.dataset.generativeUiChatSurface,
      within(surface).getByRole("button").textContent,
    ]);
    expect(labels).toEqual([
      ["m1", "First"],
      ["m1-1", "Second"],
    ]);
  });

  it("counts a ui language fence and finds a fence by its surface attribute", async () => {
    const { agent } = setup();
    const openui = [
      '```ui language="text/vnd.openui-lang;version=1.0"',
      'root = Button("x")',
      "```",
      "",
    ].join("\n");
    const named = fence(
      [create("c"), buttonRoot("c", "Cart")],
      ' surface="cart"',
    );

    await reply(
      agent,
      "show",
      "m1",
      [`${openui}Between.\n${named}`],
      [buttonSurface("m1", "First"), buttonSurface("cart", "Cart")],
    );

    await waitFor(() => expect(chatSurfaces()).toHaveLength(2));
    const ids = [...chatSurfaces()].map(
      (surface) => surface.dataset.generativeUiChatSurface,
    );
    expect(ids).toEqual(["m1", "cart"]);
  });

  it("renders the fence of a later reply as its own surface, under that reply", async () => {
    const { agent } = setup();
    await reply(
      agent,
      "show",
      "m1",
      [fence([create("s1"), buttonRoot("s1", "Buy")])],
      [buttonSurface("m1", "Buy")],
    );
    await waitFor(() => expect(chatSurfaces()).toHaveLength(1));

    await reply(
      agent,
      "another",
      "m2",
      [`Another one.\n${fence([buttonRoot("s1", "Buy now")])}`],
      [buttonSurface("m2", "Buy now")],
    );

    await waitFor(() => expect(chatSurfaces()).toHaveLength(2));
    expect(within(chatSurfaces()[0]!).getByRole("button").textContent).toBe(
      "Buy",
    );
    expect(within(chatSurfaces()[1]!).getByRole("button").textContent).toBe(
      "Buy now",
    );
    const secondMessage = document.querySelector('[data-message-id="m2"]');
    expect(secondMessage?.contains(chatSurfaces()[1]!)).toBe(true);
    expect(await findProse("Another one.")).toBeTruthy();
  });

  it("renders a fence surface of another target inside <GenerativeUISurface id> and not in the chat", async () => {
    const { agent } = setup();

    await reply(
      agent,
      "recommend",
      "m1",
      [fence([create("recs"), buttonRoot("recs", "Try this")])],
      [buttonSurface("m1", "Try this", "recommendations")],
    );

    const inline = screen.getByTestId("inline");
    await waitFor(() =>
      expect(within(inline).getByRole("button").textContent).toBe("Try this"),
    );
    expect(chatSurfaces()).toHaveLength(0);
  });

  it("sends the envelope only to the agents in agentIds, and no context entries", async () => {
    const { copilotkit, agent, other } = setup({ agentIds: ["default"] });

    const listed = await runOnce(copilotkit, agent);
    const unlisted = await runOnce(copilotkit, other);

    // The runtime gives the model the markdown guide and the components.
    expect(listed.context).toEqual([]);
    expect(
      listed.forwardedProps.copilotkit.ui.metadata.extensions,
    ).toMatchObject({ copilotkit_transport: "markdown" });
    expect(unlisted.context).toEqual([]);
    expect(unlisted.forwardedProps?.copilotkit).toBeUndefined();
  });

  it("sends the dropped component of a surface in the envelope of the next run", async () => {
    const { copilotkit, agent } = setup();
    const document = standardUIDocument({
      root: { type: "Column", children: ["buy", "extra"] },
      buy: { type: "Button", props: { label: "Buy" } },
      extra: { type: "Missing" },
    });
    await reply(
      agent,
      "show",
      "m1",
      [fence([create("s1"), buttonRoot("s1", "Buy")])],
      [standardUISnapshot({ surfaceId: "m1", document })],
    );
    await waitFor(() => expect(chatSurfaces()).toHaveLength(1));

    const input = await runOnce(copilotkit, agent);

    const extensions = input.forwardedProps.copilotkit.ui.metadata.extensions;
    // Each component comes in its own operation after the createSurface, so
    // only the unknown component is dropped.
    expect(extensions.copilotkit_surfaces).toEqual({
      m1: {
        target: "chat",
        rejected: [
          'operation 3: component "extra": unknown component "Missing"',
        ],
      },
    });
  });
});
