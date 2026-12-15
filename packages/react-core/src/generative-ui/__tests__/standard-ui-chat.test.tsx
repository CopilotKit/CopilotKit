import React from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { RunAgentInput } from "@ag-ui/client";
import { CopilotKitProvider } from "../../providers/CopilotKitProvider";
import { CopilotChatConfigurationProvider } from "../../providers/CopilotChatConfigurationProvider";
import { CopilotChat } from "../../components/chat/CopilotChat";
import {
  MockStepwiseAgent,
  runFinishedEvent,
  runStartedEvent,
  textChunkEvent,
  toolCallChunkEvent,
  toolCallResultEvent,
} from "../../__tests__/utils/test-helpers";
import { createGenerativeUI } from "../catalog";
import type { GenerativeUIComponentProps } from "../catalog";
import type { GenerativeUIConfig } from "../runtime-context";
import { standardUIDocument, standardUISnapshot } from "./standard-ui-fixtures";

class CapturingAgent extends MockStepwiseAgent {
  static inputs: RunAgentInput[] = [];
  run(input: RunAgentInput) {
    CapturingAgent.inputs.push(input);
    return super.run(input);
  }
}

function Column({ children }: { children?: React.ReactNode }) {
  return <div>{children}</div>;
}

function Button({
  label,
  onBuy,
}: GenerativeUIComponentProps<typeof ui, "Button">) {
  return <button onClick={() => void onBuy?.({})}>{label}</button>;
}

function TextField({
  label,
  value,
  setValue,
}: GenerativeUIComponentProps<typeof ui, "TextField">) {
  return (
    <input
      aria-label={label}
      value={value}
      onChange={(event) => setValue(event.target.value)}
    />
  );
}

const ui = createGenerativeUI({
  id: "shop",
  components: {
    Column: { component: Column, slots: { children: "multiple" } },
    Button: {
      component: Button,
      props: z.object({ label: z.string() }),
      events: { onBuy: { parameters: z.object({}) } },
    },
    TextField: {
      component: TextField,
      props: z.object({ label: z.string(), value: z.string().default("") }),
      writable: ["value"],
    },
  },
});

const T = "thread-1";

/** A Column with a Buy button and a Name field bound to /name. */
const offerDocument = standardUIDocument({
  root: { type: "Column", children: ["buy", "name"] },
  buy: {
    type: "Button",
    props: { label: "Buy" },
    handlers: { onBuy: [{ do: "emit", name: "buy" }] },
  },
  name: {
    type: "TextField",
    props: { label: "Name", value: { $bind: "/name" } },
  },
});

function setup(config: GenerativeUIConfig = { ui }) {
  CapturingAgent.inputs = [];
  const agent = new CapturingAgent();
  render(
    <CopilotKitProvider
      agents__unsafe_dev_only={{ default: agent }}
      generativeUI={config}
    >
      <CopilotChatConfigurationProvider agentId="default" threadId={T}>
        <div style={{ height: 400 }}>
          <CopilotChat welcomeScreen={false} />
        </div>
      </CopilotChatConfigurationProvider>
    </CopilotKitProvider>,
  );
  return { agent };
}

async function send(text: string) {
  // The chat input: the surface has a text field too.
  const textboxes = await screen.findAllByRole("textbox");
  const input = textboxes.find((element) => element.tagName === "TEXTAREA")!;
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
  await waitFor(() => expect(screen.getByText(text)).toBeTruthy());
}

/** Waits for run number `index` (from 0), then ends it with `events` in between. */
async function finishRun(
  agent: CapturingAgent,
  index: number,
  events: Parameters<CapturingAgent["emit"]>[0][] = [],
) {
  await waitFor(() => expect(CapturingAgent.inputs).toHaveLength(index + 1));
  const runId = `r${index}`;
  agent.emit(runStartedEvent({ threadId: T, runId }));
  for (const event of events) agent.emit(event);
  agent.emit(runFinishedEvent({ threadId: T, runId }));
  return CapturingAgent.inputs[index]!;
}

const chatSurfaces = () =>
  document.querySelectorAll<HTMLElement>("[data-generative-ui-chat-surface]");

/** Sends a prompt; the run replies with the `standard-ui` surface `s1` of a render tool call. */
async function showOffer(agent: CapturingAgent) {
  await send("show the offer");
  await finishRun(agent, 0, [
    standardUISnapshot({
      surfaceId: "s1",
      document: offerDocument,
      toolCallId: "s1",
    }),
  ]);
  await waitFor(() => expect(chatSurfaces()).toHaveLength(1));
  return chatSurfaces()[0]!;
}

const COMPOSE_REPORT_URL = "https://compose.test/generations/gen-1/render";

/**
 * The events of a `compose_ui` call whose result made the surface `c1`: the
 * call, its result with the Compose info, and the surface activity.
 */
function composeCallEvents() {
  const result = {
    "standard-ui": [],
    compose: {
      generationId: "gen-1",
      surfaceId: "c1",
      report: { token: "report-token", url: COMPOSE_REPORT_URL },
    },
  };
  return [
    toolCallChunkEvent({
      toolCallId: "call-1",
      toolCallName: "compose_ui",
      parentMessageId: "a1",
      delta: '{"intent":"an offer"}',
    }),
    toolCallResultEvent({
      toolCallId: "call-1",
      messageId: "tool-1",
      content: JSON.stringify(result),
    }),
    standardUISnapshot({ surfaceId: "c1", document: offerDocument }),
  ];
}

/** Stubs the global fetch (the HTTP boundary) with one that answers 204. */
function stubFetch() {
  const post = vi.fn<typeof fetch>(
    async () => new Response(null, { status: 204 }),
  );
  vi.stubGlobal("fetch", post);
  return post;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("standard-ui activities in the chat", () => {
  it("draws a chat surface with its components in the default card", async () => {
    const { agent } = setup();

    const card = await showOffer(agent);

    expect(card.dataset.generativeUiChatSurface).toBe("s1");
    expect(card.className).toBe("cpk-generative-ui-chat-card");
    expect(within(card).getByRole("button").textContent).toBe("Buy");
    expect(within(card).getByRole("textbox", { name: "Name" })).toBeTruthy();
  });

  it("sends a click as a Standard UI action, with the user message of the button", async () => {
    const { agent } = setup();
    const card = await showOffer(agent);

    await act(async () => {
      fireEvent.click(within(card).getByRole("button", { name: "Buy" }));
    });
    const input = await finishRun(agent, 1);

    expect(input.forwardedProps["standard-ui"].action).toMatchObject({
      name: "buy",
      surfaceId: "s1",
      componentId: "buy",
      delivery: "message",
      userMessage: "Buy",
    });
    expect(input.messages.at(-1)).toMatchObject({
      role: "user",
      content: "Buy",
    });
  });

  it("sends a user edit in the sync of the next run", async () => {
    const { agent } = setup();
    const card = await showOffer(agent);

    fireEvent.change(within(card).getByRole("textbox", { name: "Name" }), {
      target: { value: "Ada" },
    });
    await send("next");
    const input = await finishRun(agent, 1);

    expect(input.forwardedProps["standard-ui"].sync.surfaces.s1.data).toEqual({
      name: "Ada",
    });
  });

  it("draws the surface of a markdown fence once, inside its message", async () => {
    const { agent } = setup({ ui, transport: "markdown" });

    await send("show the offer");
    await finishRun(agent, 0, [
      textChunkEvent("m1", "Here you go:\n```a2ui\n{}\n```\n"),
      standardUISnapshot({ surfaceId: "m1", document: offerDocument }),
    ]);

    await waitFor(() => expect(chatSurfaces()).toHaveLength(1));
    const surface = chatSurfaces()[0]!;
    expect(surface.dataset.generativeUiChatSurface).toBe("m1");
    // The markdown wrapper, not the chat card of the activity renderer.
    expect(surface.dataset.a2uiMarkdownSurface).toBe("m1");
    const message = document.querySelector('[data-message-id="m1"]');
    expect(message?.contains(surface)).toBe(true);
    expect(within(surface).getByRole("button").textContent).toBe("Buy");
  });

  it("sends one render report for a Compose surface and none for another surface", async () => {
    const post = stubFetch();
    const { agent } = setup();

    await send("show the offers");
    await finishRun(agent, 0, [
      standardUISnapshot({
        surfaceId: "s1",
        document: offerDocument,
        toolCallId: "s1",
      }),
      ...composeCallEvents(),
    ]);
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    await send("thanks");
    await finishRun(agent, 1);

    expect(chatSurfaces()).toHaveLength(2);
    expect(post).toHaveBeenCalledTimes(1);
    const [url, init] = post.mock.calls[0]!;
    expect(url).toBe(COMPOSE_REPORT_URL);
    expect(init?.headers).toEqual({
      "content-type": "application/json",
      authorization: "Bearer report-token",
    });
    const report = JSON.parse(String(init?.body));
    const parsed = document.createElement("div");
    parsed.innerHTML = report.html;
    const reported = parsed.querySelector<HTMLElement>(
      ":scope > [data-generative-ui-chat-surface]",
    );
    expect(reported?.dataset.generativeUiChatSurface).toBe("c1");
    expect(within(reported!).getByRole("button").textContent).toBe("Buy");
  });
});
