import { fireEvent, render, screen, waitFor } from "@testing-library/vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineComponent } from "vue";
import { z } from "zod";
import { EventType } from "@ag-ui/client";
import type { BaseEvent, RunAgentInput } from "@ag-ui/client";
import {
  envelopeToManifest,
  GENERATIVE_UI_ACTIVITY_TYPE,
  readCopilotKitUIEnvelope,
} from "@copilotkit/shared";
import type {
  GenerativeUIRenderer,
  GenerativeUIRendererProps,
} from "@copilotkit/core/generative-ui";
import { GenerativeUIError } from "@copilotkit/shared/generative-ui";
import type { GenerativeUIErrorInfo } from "@copilotkit/shared/generative-ui";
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
import GenerativeUISurface from "../GenerativeUISurface.vue";
import type { GenerativeUIConfig, GenerativeUITheme } from "../runtime-context";
import { CapturingAgent } from "./helpers/capturing-agent";

// `generativeUI.renderer` at the provider boundary: the real
// `CopilotKitProvider`, `CopilotChat` and `<GenerativeUISurface>`, with a
// fake renderer that records what the host gives it.

const COMMON = "common_types.json#/$defs/";
const CATALOG_ID = "acme/catalog@1";

/** The A2UI 1.0 catalog of the fake renderer. */
const catalog = {
  catalogId: CATALOG_ID,
  components: {
    Text: {
      description: "Shows text.",
      type: "object",
      properties: {
        component: { const: "Text" },
        text: { $ref: `${COMMON}DynamicString` },
      },
      required: ["component", "text"],
    },
    Button: {
      type: "object",
      properties: {
        component: { const: "Button" },
        child: { $ref: `${COMMON}ComponentId` },
        action: { $ref: `${COMMON}Action` },
      },
      required: ["component", "child"],
    },
  },
};

/** One call that the fake renderer got. */
type RendererCall =
  | { kind: "mount"; element: HTMLElement; props: GenerativeUIRendererProps }
  | { kind: "update"; props: GenerativeUIRendererProps }
  | { kind: "dispose"; surfaceId: string };

/**
 * A renderer that records its calls, as the drawing library would get them.
 * It writes "drawn <surfaceId>" into its element, so a test can find it.
 */
function createFakeRenderer(rendererCatalog: unknown = catalog) {
  const calls: RendererCall[] = [];
  const renderer: GenerativeUIRenderer = {
    kind: "a2ui",
    catalog: rendererCatalog,
    mount(element, props) {
      calls.push({ kind: "mount", element, props });
      element.textContent = `drawn ${props.surfaceId}`;
      return {
        update: (next) => calls.push({ kind: "update", props: next }),
        dispose: () =>
          calls.push({ kind: "dispose", surfaceId: props.surfaceId }),
      };
    },
  };
  const mounts = () =>
    calls.flatMap((call) => (call.kind === "mount" ? [call] : []));
  const updates = () =>
    calls.flatMap((call) => (call.kind === "update" ? [call.props] : []));
  return { renderer, calls, mounts, updates };
}

const T = "thread-1";
const create = (surfaceId: string) => ({
  version: "1.0",
  createSurface: { surfaceId, catalogId: CATALOG_ID },
});
const text = (surfaceId: string, value: string) => ({
  version: "1.0",
  updateComponents: {
    surfaceId,
    components: [{ id: "root", component: "Text", text: value }],
  },
});
const snapshot = (
  surfaceId: string,
  target: string,
  operations: unknown[],
): BaseEvent => ({
  type: EventType.ACTIVITY_SNAPSHOT,
  messageId: `genui:${surfaceId}`,
  activityType: GENERATIVE_UI_ACTIVITY_TYPE,
  content: {
    surfaceId,
    target,
    catalogId: CATALOG_ID,
    operations,
    status: "streaming",
    rejected: [],
  },
  replace: true,
});
const append = (surfaceId: string, operation: unknown): BaseEvent => ({
  type: EventType.ACTIVITY_DELTA,
  messageId: `genui:${surfaceId}`,
  activityType: GENERATIVE_UI_ACTIVITY_TYPE,
  patch: [{ op: "add", path: "/operations/-", value: operation }],
});
const buyButton = (surfaceId: string, label: string) => ({
  version: "1.0",
  updateComponents: {
    surfaceId,
    components: [
      {
        id: "root",
        component: "Button",
        child: "label",
        action: { event: { name: "buy" } },
      },
      { id: "label", component: "Text", text: label },
    ],
  },
});
/** The components of the `updateComponents` operations, in order. */
const componentsOf = (operations: readonly unknown[]) =>
  operations.flatMap((operation) => {
    const parsed = z
      .object({
        updateComponents: z.object({ components: z.array(z.unknown()) }),
      })
      .safeParse(operation);
    return parsed.success ? parsed.data.updateComponents.components : [];
  });
/** An ```a2ui fence with one operation per line. */
const fence = (operations: unknown[]) =>
  `\`\`\`a2ui\n${operations.map((op) => JSON.stringify(op)).join("\n")}\n\`\`\`\n`;

interface SetupOptions {
  generativeUI?: GenerativeUIConfig;
  a2ui?: { catalog?: GenerativeUIRenderer; theme?: GenerativeUITheme };
}

function setup({ generativeUI, a2ui }: SetupOptions) {
  CapturingAgent.inputs = [];
  const agent = new CapturingAgent();
  const Host = defineComponent({
    components: {
      CopilotKitProvider,
      CopilotChatConfigurationProvider,
      CopilotChat,
      GenerativeUISurface,
    },
    setup: () => ({ agent, generativeUI, a2ui, T }),
    template: `
      <CopilotKitProvider
        :agents__unsafe_dev_only="{ default: agent }"
        :generativeUI="generativeUI"
        :a2ui="a2ui"
      >
        <CopilotChatConfigurationProvider agent-id="default" :thread-id="T">
          <section data-testid="inline">
            <GenerativeUISurface id="recommendations" />
          </section>
          <div style="height: 400px">
            <CopilotChat :welcome-screen="false" />
          </div>
        </CopilotChatConfigurationProvider>
      </CopilotKitProvider>
    `,
  });
  const result = render(Host);
  return { agent, unmount: result.unmount };
}

/**
 * Sends `text` from the chat input, and waits until the run has started.
 * The capturing agent does not buffer events, so the test emits after this.
 */
async function send(message: string) {
  // One macrotask lets core end the previous run first.
  await new Promise((resolve) => setTimeout(resolve, 0));
  const runs = CapturingAgent.inputs.length;
  const input = await screen.findByRole("textbox");
  await fireEvent.update(input, message);
  await fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
  await waitFor(() => expect(CapturingAgent.inputs).toHaveLength(runs + 1));
}

/** Sends a prompt, and answers it with `events` in one run. */
async function answer(
  agent: CapturingAgent,
  runId: string,
  events: BaseEvent[],
) {
  await send(`prompt ${runId}`);
  agent.emit(runStartedEvent({ threadId: T, runId }));
  for (const event of events) agent.emit(event);
  agent.emit(runFinishedEvent({ threadId: T, runId }));
}

/**
 * The innermost element that holds the whole text. The built-in markdown
 * renderer puts each word in its own span.
 */
function findProse(prose: string) {
  return screen.findByText(
    (_, element) =>
      element?.textContent === prose &&
      ![...element.children].some((child) => child.textContent === prose),
  );
}

/** The envelope of a run, as the runtime reads it. */
function envelopeOf(input: RunAgentInput | undefined) {
  const envelope = readCopilotKitUIEnvelope(input?.forwardedProps);
  if (!envelope) throw new Error("The run has no generative UI envelope.");
  return envelope;
}

/** Answers with a chat surface "cmp" with one Text, and waits for the mount. */
async function showChatSurface(
  agent: CapturingAgent,
  fake: ReturnType<typeof createFakeRenderer>,
) {
  await answer(agent, "r1", [
    snapshot("cmp", "chat", [create("cmp"), text("cmp", "Hello")]),
  ]);
  await waitFor(() => expect(fake.mounts()).toHaveLength(1));
  const [mount] = fake.mounts();
  if (!mount) throw new Error("The renderer was not mounted.");
  return mount;
}

afterEach(() => {
  document.documentElement.classList.remove("dark");
});

describe("generativeUI.renderer", () => {
  it("draws a chat surface activity with the renderer, inside the chat card, with its operations", async () => {
    const fake = createFakeRenderer();
    const { agent } = setup({ generativeUI: { renderer: fake.renderer } });

    const mount = await showChatSurface(agent, fake);

    expect(mount.props.surfaceId).toBe("cmp");
    expect(mount.props.operations).toEqual([
      create("cmp"),
      text("cmp", "Hello"),
    ]);
    const card = document.querySelector(
      '[data-generative-ui-chat-surface="cmp"]',
    );
    const root = card?.querySelector(
      '.a2ui-surface[data-generative-ui-root="cmp"]',
    );
    expect(root?.contains(mount.element)).toBe(true);
    expect(mount.element.textContent).toBe("drawn cmp");
    // The renderer draws it: no Standard UI component renders "Hello".
    expect(screen.queryByText("Hello")).toBeNull();
  });

  it("updates the renderer with the whole longer list when more operations arrive", async () => {
    const fake = createFakeRenderer();
    const { agent } = setup({ generativeUI: { renderer: fake.renderer } });
    await send("more");
    agent.emit(runStartedEvent({ threadId: T, runId: "r1" }));
    agent.emit(snapshot("cmp", "chat", [create("cmp"), text("cmp", "One")]));
    await waitFor(() => expect(fake.mounts()).toHaveLength(1));

    agent.emit(append("cmp", text("cmp", "Two")));
    agent.emit(runFinishedEvent({ threadId: T, runId: "r1" }));

    await waitFor(() =>
      expect(fake.updates().at(-1)?.operations).toEqual([
        create("cmp"),
        text("cmp", "One"),
        text("cmp", "Two"),
      ]),
    );
    expect(fake.mounts()).toHaveLength(1);
  });

  it("draws a surface for a named target with the renderer, in that target", async () => {
    const fake = createFakeRenderer();
    const { agent } = setup({ generativeUI: { renderer: fake.renderer } });

    await answer(agent, "r1", [
      snapshot("recs", "recommendations", [
        create("recs"),
        text("recs", "Try this"),
      ]),
    ]);

    await waitFor(() => expect(fake.mounts()).toHaveLength(1));
    const [mount] = fake.mounts();
    expect(mount?.props.surfaceId).toBe("recs");
    expect(screen.getByTestId("inline").contains(mount?.element ?? null)).toBe(
      true,
    );
  });

  it("draws the surface of an ```a2ui fence with the renderer, in the message, with the prose around it", async () => {
    const fake = createFakeRenderer();
    const { agent } = setup({
      generativeUI: { renderer: fake.renderer, transport: "markdown" },
    });

    await answer(agent, "m1", [
      textMessageStartEvent("m1"),
      textMessageContentEvent(
        "m1",
        `Your offer:\n${fence([create("offer"), buyButton("offer", "Half price")])}`,
      ),
      textMessageEndEvent("m1"),
    ]);

    await waitFor(() => expect(fake.mounts()).toHaveLength(1));
    const [mount] = fake.mounts();
    expect(mount?.props.surfaceId).toBe("offer");
    // A fence surface is an interactive one: a lone Text becomes prose.
    const drawn = fake.updates().at(-1) ?? mount?.props;
    expect(drawn?.operations[0]).toEqual(create("offer"));
    expect(componentsOf(drawn?.operations ?? [])).toEqual(
      buyButton("offer", "Half price").updateComponents.components,
    );
    const card = document.querySelector('[data-a2ui-markdown-surface="offer"]');
    expect(card?.contains(mount?.element ?? null)).toBe(true);
    expect(await findProse("Your offer:")).toBeTruthy();
    expect(screen.queryByText(/a2ui/)).toBeNull();
  });

  it("sends the envelope of a markdown run with the renderer flag and no Standard UI guideline", async () => {
    const fake = createFakeRenderer();
    setup({ generativeUI: { renderer: fake.renderer, transport: "markdown" } });

    await send("hi");

    const envelope = envelopeOf(CapturingAgent.inputs[0]);
    expect(envelope.metadata.extensions.copilotkit_renderer).toBe("a2ui");
    expect(envelope.metadata.extensions.copilotkit_transport).toBe("markdown");
    expect(envelope["1.0"].inlineCatalogs?.[0]?.instructions).toBeUndefined();
  });

  it("sends the renderer flag and the renderer's catalog in the envelope", async () => {
    const fake = createFakeRenderer();
    setup({ generativeUI: { renderer: fake.renderer } });

    await send("hi");

    const envelope = envelopeOf(CapturingAgent.inputs[0]);
    expect(envelope.metadata.extensions.copilotkit_renderer).toBe("a2ui");
    const manifest = envelopeToManifest(envelope);
    expect(manifest.catalogId).toBe(CATALOG_ID);
    expect(Object.keys(manifest.components)).toEqual(["Text", "Button"]);
  });

  it("sends a renderer action as a run with the A2UI action and a visible user message", async () => {
    const fake = createFakeRenderer();
    const { agent } = setup({ generativeUI: { renderer: fake.renderer } });
    const mount = await showChatSurface(agent, fake);
    const runs = CapturingAgent.inputs.length;

    mount.props.sendAction({
      name: "buy",
      sourceComponentId: "root",
      context: { sku: "p1" },
      userMessage: "Buy p1",
    });

    await waitFor(() => expect(CapturingAgent.inputs).toHaveLength(runs + 1));
    const input = CapturingAgent.inputs[runs];
    expect(
      envelopeOf(input).metadata.extensions.copilotkit_action,
    ).toMatchObject({
      action: {
        name: "buy",
        surfaceId: "cmp",
        sourceComponentId: "root",
        userMessage: "Buy p1",
        context: { sku: "p1" },
      },
    });
    expect(input?.messages.at(-1)).toMatchObject({
      role: "user",
      content: "Buy p1\n\nsku: p1",
    });
    agent.emit(runStartedEvent({ threadId: T, runId: "r2" }));
    agent.emit(runFinishedEvent({ threadId: T, runId: "r2" }));
  });

  it("gives a renderer error to errorBoundary.onError", async () => {
    const fake = createFakeRenderer();
    const onError = vi.fn<(info: GenerativeUIErrorInfo) => void>();
    const { agent } = setup({
      generativeUI: { renderer: fake.renderer, errorBoundary: { onError } },
    });
    const mount = await showChatSurface(agent, fake);

    mount.props.reportError({
      code: "unknown_component",
      message: "No Fancy component",
      componentId: "fancy",
    });

    expect(onError).toHaveBeenCalledOnce();
    const [info] = onError.mock.calls[0] ?? [];
    expect(info).toMatchObject({
      kind: "render",
      surfaceId: "cmp",
      componentId: "fancy",
    });
    expect(info?.error.message).toBe("unknown_component: No Fancy component");
  });

  it("gives a renderer catalog that is not valid to errorBoundary.onError, and draws no surface", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fake = createFakeRenderer({ components: {} });
    const onError = vi.fn<(info: GenerativeUIErrorInfo) => void>();
    const { agent } = setup({
      generativeUI: { renderer: fake.renderer, errorBoundary: { onError } },
    });
    await answer(agent, "r1", [
      snapshot("cmp", "chat", [create("cmp"), text("cmp", "Hello")]),
    ]);

    expect(onError).toHaveBeenCalledWith({
      kind: "render",
      surfaceId: "",
      error: new GenerativeUIError(
        "invalid_arguments",
        "[generativeUI] importA2UICatalog: the catalog must have a string catalogId.",
      ),
    });
    expect(fake.mounts()).toEqual([]);
  });

  it("gives the renderer the flat theme values, and the dark values over them in dark mode", async () => {
    const fake = createFakeRenderer();
    const theme: GenerativeUITheme = {
      "--a2ui-color-accent": "red",
      "--a2ui-radius-md": "4px",
      dark: { "--a2ui-color-accent": "white" },
    };
    const { agent } = setup({
      generativeUI: { renderer: fake.renderer, theme },
    });
    const mount = await showChatSurface(agent, fake);
    expect(mount.props.theme).toEqual({
      "--a2ui-color-accent": "red",
      "--a2ui-radius-md": "4px",
    });

    document.documentElement.classList.add("dark");

    await waitFor(() =>
      expect(fake.updates().at(-1)?.theme).toEqual({
        "--a2ui-color-accent": "white",
        "--a2ui-radius-md": "4px",
      }),
    );
  });

  it("disposes the renderer view when the surface unmounts", async () => {
    const fake = createFakeRenderer();
    const { agent, unmount } = setup({
      generativeUI: { renderer: fake.renderer },
    });
    await showChatSurface(agent, fake);
    expect(fake.calls.some((call) => call.kind === "dispose")).toBe(false);

    unmount();

    expect(fake.calls.at(-1)).toEqual({ kind: "dispose", surfaceId: "cmp" });
  });

  it("takes a renderer in the deprecated a2ui prop as generativeUI.renderer, with its theme", async () => {
    const fake = createFakeRenderer();
    const { agent } = setup({
      a2ui: {
        catalog: fake.renderer,
        theme: { "--a2ui-color-accent": "green" },
      },
    });

    const mount = await showChatSurface(agent, fake);

    expect(
      envelopeOf(CapturingAgent.inputs[0]).metadata.extensions
        .copilotkit_renderer,
    ).toBe("a2ui");
    expect(mount.props.theme).toEqual({ "--a2ui-color-accent": "green" });
  });

  it("draws with the Vue components and sends no renderer flag without a renderer", async () => {
    const Text = defineComponent({
      props: { text: { type: String, required: true } },
      template: `<p data-testid="vue-text">{{ text }}</p>`,
    });
    const ui = createGenerativeUI({
      id: CATALOG_ID,
      components: {
        Text: { component: Text, props: z.object({ text: z.string() }) },
      },
    });
    const { agent } = setup({ generativeUI: { ui } });

    await answer(agent, "r1", [
      snapshot("cmp", "chat", [create("cmp"), text("cmp", "Hello")]),
    ]);

    expect((await screen.findByTestId("vue-text")).textContent).toBe("Hello");
    expect(document.querySelector("[data-generative-ui-renderer]")).toBeNull();
    expect(
      envelopeOf(CapturingAgent.inputs[0]).metadata.extensions,
    ).not.toHaveProperty("copilotkit_renderer");
  });
});
