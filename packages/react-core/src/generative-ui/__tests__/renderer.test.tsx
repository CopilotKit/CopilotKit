import React, { StrictMode } from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventType } from "@ag-ui/client";
import type {
  ActivityDeltaEvent,
  ActivitySnapshotEvent,
  BaseEvent,
  RunAgentInput,
} from "@ag-ui/client";
import { readCopilotKitUIEnvelope } from "@copilotkit/shared";
import { GenerativeUIError, isRecord } from "@copilotkit/shared/generative-ui";
import type { GenerativeUIErrorInfo } from "@copilotkit/shared/generative-ui";
import type {
  GenerativeUIRenderer,
  GenerativeUIRendererProps,
} from "@copilotkit/core/generative-ui";
import { CopilotKitProvider } from "../../providers/CopilotKitProvider";
import type { CopilotKitProviderProps } from "../../providers/CopilotKitProvider";
import { CopilotChatConfigurationProvider } from "../../providers/CopilotChatConfigurationProvider";
import { CopilotChat } from "../../components/chat/CopilotChat";
import {
  MockStepwiseAgent,
  runFinishedEvent,
  runStartedEvent,
  textChunkEvent,
} from "../../__tests__/utils/test-helpers";
import { createGenerativeUI } from "../catalog";
import { GenerativeUISurface } from "../GenerativeUISurface";
import type { GenerativeUIConfig, GenerativeUITheme } from "../runtime-context";
import { buttonDocument, standardUISnapshot } from "./standard-ui-fixtures";

class CapturingAgent extends MockStepwiseAgent {
  static inputs: RunAgentInput[] = [];
  run(input: RunAgentInput) {
    CapturingAgent.inputs.push(input);
    return super.run(input);
  }
}

const T = "thread-1";
const CATALOG_ID = "acme/catalog@1";
const COMMON = "common_types.json#/$defs/";

/** The schema of a component that shows `text`. */
const textComponent = (name: string) => ({
  type: "object",
  properties: {
    component: { const: name },
    text: { $ref: `${COMMON}DynamicString` },
  },
  required: ["component", "text"],
});

/**
 * An A2UI 1.0 catalog with two components. The markdown source lifts a
 * Text into the prose of the message, and draws a Badge as a surface.
 */
const catalog = {
  catalogId: CATALOG_ID,
  components: { Text: textComponent("Text"), Badge: textComponent("Badge") },
};

/** One call that the fake renderer got, with the surface it was for. */
type RendererCall =
  | { kind: "mount"; element: HTMLElement; props: GenerativeUIRendererProps }
  | { kind: "update"; props: GenerativeUIRendererProps }
  | { kind: "dispose"; surfaceId: string };

/** The `text` of every component in `operations`, in order. */
function textsOf(operations: readonly unknown[]) {
  return operations.flatMap((operation) => {
    const update = isRecord(operation) ? operation.updateComponents : undefined;
    const components = isRecord(update) ? update.components : undefined;
    if (!Array.isArray(components)) return [];
    return components.flatMap((component: unknown) =>
      isRecord(component) ? [String(component.text)] : [],
    );
  });
}

/**
 * A renderer that records its calls and draws the text of the components of
 * a surface into its element, as a drawing library would.
 */
function createFakeRenderer(
  rendererCatalog: unknown = catalog,
  { mountError }: { mountError?: Error } = {},
) {
  const calls: RendererCall[] = [];
  const renderer: GenerativeUIRenderer = {
    kind: "a2ui",
    catalog: rendererCatalog,
    mount(element, props) {
      calls.push({ kind: "mount", element, props });
      if (mountError) throw mountError;
      element.textContent = textsOf(props.operations).join(" ");
      return {
        update: (next) => {
          calls.push({ kind: "update", props: next });
          element.textContent = textsOf(next.operations).join(" ");
        },
        dispose: () => {
          calls.push({ kind: "dispose", surfaceId: props.surfaceId });
          element.textContent = "";
        },
      };
    },
  };
  /** The props of the latest mount or update of `surfaceId`. */
  const latestProps = (surfaceId: string) =>
    calls
      .filter((call) => call.kind !== "dispose")
      .map((call) => call.props)
      .filter((props) => props.surfaceId === surfaceId)
      .at(-1);
  const count = (kind: RendererCall["kind"]) =>
    calls.filter((call) => call.kind === kind).length;
  return { renderer, calls, latestProps, count };
}

const create = (surfaceId: string) => ({
  version: "1.0",
  createSurface: { surfaceId, catalogId: CATALOG_ID },
});
const text = (
  surfaceId: string,
  id: string,
  value: string,
  component = "Text",
) => ({
  version: "1.0",
  updateComponents: {
    surfaceId,
    components: [{ id, component, text: value }],
  },
});

/** The `generative-ui-surface` activity of a new surface, as the runtime sends it. */
const snapshot = (
  surfaceId: string,
  target: string,
  operations: unknown[],
): ActivitySnapshotEvent => ({
  type: EventType.ACTIVITY_SNAPSHOT,
  messageId: `genui:${surfaceId}`,
  activityType: "generative-ui-surface",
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

/** One more operation of the surface. */
const append = (surfaceId: string, operation: unknown): ActivityDeltaEvent => ({
  type: EventType.ACTIVITY_DELTA,
  messageId: `genui:${surfaceId}`,
  activityType: "generative-ui-surface",
  patch: [{ op: "add", path: "/operations/-", value: operation }],
});

/** An a2ui fence with one operation per line. */
function fence(operations: object[]) {
  const body = operations.map((op) => JSON.stringify(op)).join("\n");
  return `\`\`\`a2ui\n${body}\n\`\`\`\n`;
}

type ProviderOptions = Pick<CopilotKitProviderProps, "generativeUI" | "a2ui">;

function setup(
  options: ProviderOptions,
  { strict = false }: { strict?: boolean } = {},
) {
  CapturingAgent.inputs = [];
  const agent = new CapturingAgent();
  const tree = (
    <CopilotKitProvider
      agents__unsafe_dev_only={{ default: agent }}
      {...options}
    >
      <CopilotChatConfigurationProvider agentId="default" threadId={T}>
        <section data-testid="inline">
          <GenerativeUISurface
            id="recommendations"
            description="Next to the product list."
            fallback={<span>No recommendations yet</span>}
          />
        </section>
        <div style={{ height: 400 }}>
          <CopilotChat welcomeScreen={false} />
        </div>
      </CopilotChatConfigurationProvider>
    </CopilotKitProvider>
  );
  const { unmount } = render(strict ? <StrictMode>{tree}</StrictMode> : tree);
  return { agent, unmount };
}

async function send(prompt: string) {
  const input = await screen.findByRole("textbox");
  fireEvent.change(input, { target: { value: prompt } });
  fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
  await waitFor(() => expect(screen.getByText(prompt)).toBeTruthy());
}

/** Sends `prompt`, then streams `events` as the run of the reply. */
async function reply(
  agent: CapturingAgent,
  prompt: string,
  runId: string,
  events: BaseEvent[],
) {
  await send(prompt);
  agent.emit(runStartedEvent({ threadId: T, runId }));
  for (const event of events) agent.emit(event);
  agent.emit(runFinishedEvent({ threadId: T, runId }));
}

/** Streams a chat surface `s1` whose root is a Text with `value`. */
function replyWithText(agent: CapturingAgent, value: string) {
  return reply(agent, "show", "r1", [
    snapshot("s1", "chat", [create("s1"), text("s1", "root", value)]),
  ]);
}

const chatSurface = (surfaceId: string) =>
  document.querySelector<HTMLElement>(
    `[data-generative-ui-chat-surface="${surfaceId}"]`,
  );
const rendererElement = (surfaceId: string) =>
  document.querySelector<HTMLElement>(
    `[data-generative-ui-renderer="${surfaceId}"]`,
  );

afterEach(() => {
  document.documentElement.classList.remove("dark");
  vi.restoreAllMocks();
});

describe("generativeUI.renderer", () => {
  it("mounts the renderer for a generative-ui-surface activity in the chat, in the themed surface root", async () => {
    const fake = createFakeRenderer();
    const { agent } = setup({ generativeUI: { renderer: fake.renderer } });

    await replyWithText(agent, "Hello");

    await waitFor(() => expect(fake.count("mount")).toBe(1));
    const [mount] = fake.calls;
    expect(mount).toMatchObject({
      kind: "mount",
      props: {
        surfaceId: "s1",
        operations: [create("s1"), text("s1", "root", "Hello")],
        theme: undefined,
      },
    });
    const element = rendererElement("s1")!;
    expect(mount?.kind === "mount" && mount.element).toBe(element);
    expect(element.textContent).toBe("Hello");
    expect(chatSurface("s1")!.contains(element)).toBe(true);
    expect(element.parentElement!.className).toBe("a2ui-surface");
  });

  it("gives the renderer the new operations of the surface with update, without mounting again", async () => {
    const fake = createFakeRenderer();
    const { agent } = setup({ generativeUI: { renderer: fake.renderer } });

    await reply(agent, "show", "r1", [
      snapshot("s1", "chat", [create("s1"), text("s1", "root", "Hello")]),
      append("s1", text("s1", "root", "Hello again")),
    ]);

    await waitFor(() =>
      expect(rendererElement("s1")?.textContent).toBe("Hello Hello again"),
    );
    expect(fake.count("mount")).toBe(1);
    expect(fake.count("dispose")).toBe(0);
    expect(fake.latestProps("s1")?.operations).toEqual([
      create("s1"),
      text("s1", "root", "Hello"),
      text("s1", "root", "Hello again"),
    ]);
  });

  it("draws a surface for a <GenerativeUISurface id> target in that target only", async () => {
    const fake = createFakeRenderer();
    const { agent } = setup({ generativeUI: { renderer: fake.renderer } });
    expect(screen.getByText("No recommendations yet")).toBeTruthy();

    await reply(agent, "recommend", "r1", [
      snapshot("recs", "recommendations", [
        create("recs"),
        text("recs", "root", "Try the blue one"),
      ]),
    ]);

    const inline = screen.getByTestId("inline");
    await waitFor(() =>
      expect(within(inline).getByText("Try the blue one")).toBeTruthy(),
    );
    expect(screen.getAllByText("Try the blue one")).toHaveLength(1);
    expect(fake.count("mount")).toBe(1);
  });

  it("reads the a2ui fences of a markdown reply on the client and draws their surfaces in the message", async () => {
    const fake = createFakeRenderer();
    const { agent } = setup({
      generativeUI: { renderer: fake.renderer, transport: "markdown" },
    });

    await reply(agent, "show", "m1", [
      textChunkEvent(
        "m1",
        `Here it is:\n${fence([create("s1"), text("s1", "root", "From a fence", "Badge")])}`,
      ),
    ]);

    await waitFor(() =>
      expect(rendererElement("s1")?.textContent).toBe("From a fence"),
    );
    expect(chatSurface("s1")!.contains(rendererElement("s1"))).toBe(true);
    expect(screen.queryByText(/createSurface/)).toBeNull();
    const message = document.querySelector('[data-message-id="m1"]');
    expect(message?.textContent).toMatch(/Here it is:\s*From a fence/);
  });

  it("sends a renderer action to the agent as a user message and as the copilotkit_action of the run", async () => {
    const fake = createFakeRenderer();
    const { agent } = setup({ generativeUI: { renderer: fake.renderer } });
    await replyWithText(agent, "Buy now");
    await waitFor(() => expect(fake.count("mount")).toBe(1));
    const runsBefore = CapturingAgent.inputs.length;

    act(() =>
      fake.latestProps("s1")!.sendAction({
        name: "buy",
        sourceComponentId: "root",
        context: { sku: "a" },
      }),
    );

    await waitFor(() =>
      expect(CapturingAgent.inputs).toHaveLength(runsBefore + 1),
    );
    const input = CapturingAgent.inputs.at(-1)!;
    expect(input.messages.at(-1)).toMatchObject({
      role: "user",
      content: "Buy now\n\nsku: a",
    });
    const action = readCopilotKitUIEnvelope(input.forwardedProps)?.metadata
      .extensions.copilotkit_action;
    expect(action).toEqual({
      version: "1.0",
      action: {
        name: "buy",
        surfaceId: "s1",
        sourceComponentId: "root",
        timestamp: expect.any(String),
        context: { sku: "a" },
      },
    });
    agent.emit(runStartedEvent({ threadId: T, runId: "r2" }));
    agent.emit(runFinishedEvent({ threadId: T, runId: "r2" }));
  });

  it("reports a renderer error to errorBoundary.onError", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const onError = vi.fn((_info: GenerativeUIErrorInfo) => {});
    const fake = createFakeRenderer();
    const { agent } = setup({
      generativeUI: { renderer: fake.renderer, errorBoundary: { onError } },
    });
    await replyWithText(agent, "Hello");
    await waitFor(() => expect(fake.count("mount")).toBe(1));

    fake.latestProps("s1")!.reportError({
      code: "unknown_component",
      message: "No Chart in the catalog",
      componentId: "c1",
    });

    expect(onError).toHaveBeenCalledExactlyOnceWith({
      kind: "render",
      surfaceId: "s1",
      componentId: "c1",
      error: new Error("unknown_component: No Chart in the catalog"),
    });
  });

  it("reports a renderer catalog that is not valid to errorBoundary.onError, and draws no surface", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const onError = vi.fn((_info: GenerativeUIErrorInfo) => {});
    const fake = createFakeRenderer({ components: {} });
    const { agent } = setup({
      generativeUI: { renderer: fake.renderer, errorBoundary: { onError } },
    });
    await replyWithText(agent, "Hello");

    expect(onError).toHaveBeenCalledWith({
      kind: "render",
      surfaceId: "",
      error: new GenerativeUIError(
        "invalid_arguments",
        "[generativeUI] importA2UICatalog: the catalog must have a string catalogId.",
      ),
    });
    expect(fake.count("mount")).toBe(0);
  });

  it("reports a renderer mount that throws to errorBoundary.onError", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const onError = vi.fn((_info: GenerativeUIErrorInfo) => {});
    const fake = createFakeRenderer(catalog, {
      mountError: new Error("no canvas"),
    });
    const { agent } = setup({
      generativeUI: { renderer: fake.renderer, errorBoundary: { onError } },
    });
    await replyWithText(agent, "Hello");

    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith({
        kind: "render",
        surfaceId: "s1",
        error: new Error("no canvas"),
      }),
    );
    expect(fake.count("mount")).toBe(1);
  });

  it("sends the renderer catalog and copilotkit_renderer in the envelope, with no markdown guide", async () => {
    const fake = createFakeRenderer();
    const { agent } = setup({
      generativeUI: { renderer: fake.renderer, transport: "markdown" },
    });

    await reply(agent, "hi", "r1", []);

    const envelope = readCopilotKitUIEnvelope(
      CapturingAgent.inputs[0]?.forwardedProps,
    );
    expect(envelope?.metadata.extensions.copilotkit_renderer).toBe("a2ui");
    expect(envelope?.metadata.extensions.copilotkit_transport).toBe("markdown");
    const [inline] = envelope?.["1.0"].inlineCatalogs ?? [];
    expect(inline?.catalogId).toBe(CATALOG_ID);
    expect(Object.keys(inline?.components ?? {})).toEqual(["Text", "Badge"]);
    expect(inline).not.toHaveProperty("instructions");
  });

  it("gives the renderer the flat theme values, and the dark values while a .dark ancestor is there", async () => {
    const fake = createFakeRenderer();
    const theme: GenerativeUITheme = {
      "--a2ui-color-accent": "red",
      "--a2ui-radius-md": "4px",
      dark: { "--a2ui-color-accent": "blue" },
    };
    const { agent } = setup({
      generativeUI: { renderer: fake.renderer, theme },
    });
    await replyWithText(agent, "Hello");
    await waitFor(() => expect(fake.count("mount")).toBe(1));
    expect(fake.latestProps("s1")?.theme).toEqual({
      "--a2ui-color-accent": "red",
      "--a2ui-radius-md": "4px",
    });
    // The surface root still carries the theme stylesheet.
    expect(rendererElement("s1")!.parentElement!.dataset.a2uiTheme).toMatch(
      /^t/,
    );

    act(() => document.documentElement.classList.add("dark"));

    await waitFor(() =>
      expect(fake.latestProps("s1")?.theme).toEqual({
        "--a2ui-color-accent": "blue",
        "--a2ui-radius-md": "4px",
      }),
    );
    expect(fake.count("mount")).toBe(1);

    act(() => document.documentElement.classList.remove("dark"));

    await waitFor(() =>
      expect(fake.latestProps("s1")?.theme).toEqual({
        "--a2ui-color-accent": "red",
        "--a2ui-radius-md": "4px",
      }),
    );
  });

  it("keeps the surface drawn through a StrictMode remount, and disposes it on unmount", async () => {
    const fake = createFakeRenderer();
    const { agent, unmount } = setup(
      { generativeUI: { renderer: fake.renderer } },
      { strict: true },
    );
    await replyWithText(agent, "Hello");

    await waitFor(() =>
      expect(rendererElement("s1")?.textContent).toBe("Hello"),
    );
    // Every mount but the live one was disposed.
    expect(fake.count("mount") - fake.count("dispose")).toBe(1);

    unmount();

    expect(fake.count("mount")).toBe(fake.count("dispose"));
  });

  it("draws nothing for a Standard UI activity: a renderer gets no Standard UI session", async () => {
    const fake = createFakeRenderer();
    const { agent } = setup({ generativeUI: { renderer: fake.renderer } });

    await reply(agent, "show", "r1", [
      standardUISnapshot({ surfaceId: "std", document: buttonDocument("Buy") }),
      snapshot("s1", "chat", [create("s1"), text("s1", "root", "Hello")]),
    ]);

    await waitFor(() => expect(fake.count("mount")).toBe(1));
    expect(fake.latestProps("s1")?.surfaceId).toBe("s1");
    expect(screen.queryByRole("button", { name: "Buy" })).toBeNull();
    expect(chatSurface("std")).toBeNull();
  });

  describe("the deprecated a2ui prop", () => {
    it("takes a renderer as its catalog, and its theme as the theme", async () => {
      const fake = createFakeRenderer();
      const { agent } = setup({
        a2ui: {
          catalog: fake.renderer,
          theme: { "--a2ui-color-accent": "green" },
        },
      });

      await replyWithText(agent, "Hello");

      await waitFor(() =>
        expect(rendererElement("s1")?.textContent).toBe("Hello"),
      );
      expect(fake.latestProps("s1")?.theme).toEqual({
        "--a2ui-color-accent": "green",
      });
      const envelope = readCopilotKitUIEnvelope(
        CapturingAgent.inputs[0]?.forwardedProps,
      );
      expect(envelope?.metadata.extensions.copilotkit_renderer).toBe("a2ui");
    });

    it("keeps the ui of generativeUI over a renderer catalog", async () => {
      const fake = createFakeRenderer();
      const ui = createGenerativeUI({
        id: "shop",
        components: { Box: { component: () => null } },
      });
      const { agent } = setup({
        generativeUI: { ui },
        a2ui: { catalog: fake.renderer },
      });

      await reply(agent, "hi", "r1", []);

      const envelope = readCopilotKitUIEnvelope(
        CapturingAgent.inputs[0]?.forwardedProps,
      );
      expect(envelope?.["1.0"].supportedCatalogIds).toEqual(["shop"]);
      expect(envelope?.metadata.extensions).not.toHaveProperty(
        "copilotkit_renderer",
      );
    });
  });

  it("makes ui and map a type error next to a renderer", () => {
    const { renderer } = createFakeRenderer();
    const ui = createGenerativeUI({
      id: "shop",
      components: { Box: { component: () => null } },
    });
    // @ts-expect-error A renderer draws the surfaces: no `ui`.
    const withUI: GenerativeUIConfig = { renderer, ui };
    // @ts-expect-error `map` is for a Standard UI component.
    const withMap: GenerativeUIConfig = {
      renderer,
      map: () => Promise.resolve(undefined),
    };
    const markdown: GenerativeUIConfig = {
      renderer,
      transport: "markdown",
      agentIds: ["default"],
      errorBoundary: {},
      theme: {},
    };
    expect([withUI, withMap, markdown]).toHaveLength(3);
  });
});
