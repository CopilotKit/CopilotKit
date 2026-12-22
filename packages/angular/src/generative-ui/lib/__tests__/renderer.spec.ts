import { Component, signal } from "@angular/core";
import { TestBed } from "@angular/core/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CopilotKit, provideCopilotKit } from "@copilotkit/angular";
import {
  GENERATIVE_UI_MARKDOWN_GUIDELINES_DESCRIPTION,
  GENERATIVE_UI_MARKDOWN_SCHEMA_CONTEXT_DESCRIPTION,
} from "@copilotkit/shared";
import type {
  A2UIOperation,
  GenerativeUISurfaceContent,
} from "@copilotkit/shared";
import type {
  GenerativeUIRenderer,
  GenerativeUIRendererProps,
} from "@copilotkit/core/generative-ui";
import { GenerativeUIError } from "@copilotkit/shared/generative-ui";
import type {
  GenerativeUIErrorInfo,
  GenerativeUITheme,
} from "@copilotkit/shared/generative-ui";
import { CopilotGenerativeUIActivityRenderer } from "../chat";
import type { GenerativeUIConfig } from "../config";
import { CopilotGenerativeUI } from "../generative-ui";
import { CopilotGenerativeUIMarkdownSurfaces } from "../markdown-surfaces";
import { provideGenerativeUI } from "../provide";
import { CopilotGenerativeUISurface } from "../surface";
import {
  CapturingAgent,
  LICENSE_KEY,
  buttonSurface,
  catalogOf,
  envelopeOf,
  runOnce,
  setup as setupStandardUI,
  ui as shopUI,
} from "./generative-ui.helpers";

// `provideGenerativeUI({ renderer })`: an outside A2UI renderer draws the
// surfaces of the chat, of the targets and of the markdown fences, through
// the real root. The renderer here is a fake that records its calls.

const CATALOG_ID = "acme/catalog@1";
const COMMON = "common_types.json#/$defs/";

/** An A2UI 1.0 catalog with one component. */
const catalog = {
  catalogId: CATALOG_ID,
  components: {
    Badge: {
      type: "object",
      properties: {
        component: { const: "Badge" },
        label: { $ref: `${COMMON}DynamicString` },
      },
      required: ["component", "label"],
    },
  },
};

/** One call that the fake renderer got. */
type RendererCall =
  | { kind: "mount"; element: HTMLElement; props: GenerativeUIRendererProps }
  | { kind: "update"; props: GenerativeUIRendererProps }
  | { kind: "dispose" };

function createFakeRenderer(rendererCatalog: unknown = catalog) {
  const calls: RendererCall[] = [];
  /** The props of each mount and update, in order. */
  const drawn: GenerativeUIRendererProps[] = [];
  const renderer: GenerativeUIRenderer = {
    kind: "a2ui",
    catalog: rendererCatalog,
    mount(element, props) {
      calls.push({ kind: "mount", element, props });
      drawn.push(props);
      return {
        update: (next) => {
          calls.push({ kind: "update", props: next });
          drawn.push(next);
        },
        dispose: () => calls.push({ kind: "dispose" }),
      };
    },
  };
  /** The props of the latest mount or update. */
  const latestProps = () => {
    const last = drawn.at(-1);
    if (!last) throw new Error("The renderer was never mounted.");
    return last;
  };
  const mounts = () =>
    calls.filter(
      (call): call is Extract<RendererCall, { kind: "mount" }> =>
        call.kind === "mount",
    );
  return { renderer, calls, latestProps, mounts };
}

const createSurface = (surfaceId: string): A2UIOperation => ({
  version: "1.0",
  createSurface: { surfaceId, catalogId: CATALOG_ID },
});
const badgeRoot = (surfaceId: string, label: string): A2UIOperation => ({
  version: "1.0",
  updateComponents: {
    surfaceId,
    components: [{ id: "root", component: "Badge", label }],
  },
});

function surfaceContent(
  surfaceId: string,
  target: string,
  operations: A2UIOperation[],
): GenerativeUISurfaceContent {
  return {
    surfaceId,
    target,
    catalogId: CATALOG_ID,
    operations,
    status: "ready",
    rejected: [],
  };
}

type RendererConfigOptions = Pick<GenerativeUIConfig, "theme" | "onError"> & {
  transport?: "markdown";
};

/** The app with `provideGenerativeUI({ renderer, ...options })`. */
function setup(
  options: RendererConfigOptions = {},
  fake = createFakeRenderer(),
) {
  CapturingAgent.inputs = [];
  const agent = new CapturingAgent("default");
  agent.threadId = "t1";
  const { transport, ...rest } = options;
  TestBed.configureTestingModule({
    providers: [
      provideCopilotKit({
        licenseKey: LICENSE_KEY,
        agents: { default: agent },
      }),
      transport === "markdown"
        ? provideGenerativeUI({
            renderer: fake.renderer,
            transport,
            ...rest,
          })
        : provideGenerativeUI({ renderer: fake.renderer, ...rest }),
    ],
  });
  const copilotkit = TestBed.inject(CopilotKit);
  const root = TestBed.inject(CopilotGenerativeUI);
  return { ...fake, agent, core: copilotkit.core, root };
}

/** Renders a surface activity of `agent` in the chat, as the chat would. */
function renderActivity(
  agent: CapturingAgent,
  content: GenerativeUISurfaceContent,
) {
  const fixture = TestBed.createComponent(CopilotGenerativeUIActivityRenderer);
  fixture.componentRef.setInput("activityType", "generative-ui-surface");
  fixture.componentRef.setInput("content", content);
  fixture.componentRef.setInput("message", { id: "m1", role: "activity" });
  fixture.componentRef.setInput("agent", agent);
  const render = () => {
    fixture.detectChanges();
    fixture.detectChanges();
  };
  render();
  return {
    fixture,
    element: fixture.nativeElement as HTMLElement,
    /** Streams more operations of the same activity. */
    stream: (next: GenerativeUISurfaceContent) => {
      fixture.componentRef.setInput("content", next);
      render();
    },
  };
}

const twoOperations = [createSurface("s1"), badgeRoot("s1", "Hello")];

describe("provideGenerativeUI({ renderer })", () => {
  afterEach(() => {
    document.documentElement.classList.remove("dark");
    vi.restoreAllMocks();
  });

  it("mounts the renderer for a chat surface, in the themed surface root", () => {
    const { agent, mounts } = setup();

    const { element } = renderActivity(
      agent,
      surfaceContent("s1", "chat", twoOperations),
    );

    const [mount] = mounts();
    expect(mounts()).toHaveLength(1);
    expect(mount?.props.surfaceId).toBe("s1");
    expect(mount?.props.operations).toEqual([
      {
        version: "1.0",
        createSurface: { surfaceId: "s1", catalogId: CATALOG_ID },
      },
      {
        version: "1.0",
        updateComponents: {
          surfaceId: "s1",
          components: [{ id: "root", component: "Badge", label: "Hello" }],
        },
      },
    ]);
    const surfaceRoot = element.querySelector(
      '[data-generative-ui-chat-surface="s1"] .a2ui-surface',
    );
    expect(surfaceRoot?.contains(mount?.element ?? null)).toBe(true);
    expect(mount?.element.hasAttribute("data-generative-ui-renderer")).toBe(
      true,
    );
  });

  it("updates the renderer with every operation when more arrive", () => {
    const { agent, calls, latestProps } = setup();
    const { stream } = renderActivity(
      agent,
      surfaceContent("s1", "chat", twoOperations),
    );

    stream(
      surfaceContent("s1", "chat", [...twoOperations, badgeRoot("s1", "Bye")]),
    );

    expect(calls.map((call) => call.kind)).toEqual(["mount", "update"]);
    expect(latestProps().operations).toHaveLength(3);
    expect(latestProps().operations[2]).toEqual({
      version: "1.0",
      updateComponents: {
        surfaceId: "s1",
        components: [{ id: "root", component: "Badge", label: "Bye" }],
      },
    });
  });

  it("disposes the renderer when the surface view is destroyed", () => {
    const { agent, calls } = setup();
    const { fixture } = renderActivity(
      agent,
      surfaceContent("s1", "chat", twoOperations),
    );

    fixture.destroy();

    expect(calls.map((call) => call.kind)).toEqual(["mount", "dispose"]);
  });

  it("draws a surface of a named target with the renderer", () => {
    @Component({
      imports: [CopilotGenerativeUISurface],
      template: `
        <copilot-generative-ui-surface id="side">
          <em data-fallback>Nothing yet</em>
        </copilot-generative-ui-surface>
      `,
    })
    class Host {}
    const { root, mounts } = setup();
    const fixture = TestBed.createComponent(Host);
    fixture.detectChanges();

    root.manager.setActiveThread("t1");
    root.manager.ingest(
      "t1",
      "default",
      surfaceContent("s2", "side", [
        createSurface("s2"),
        badgeRoot("s2", "Hi"),
      ]),
    );
    fixture.detectChanges();
    fixture.detectChanges();

    const element = fixture.nativeElement as HTMLElement;
    const [mount] = mounts();
    expect(mount?.props.surfaceId).toBe("s2");
    expect(
      element
        .querySelector('[data-generative-ui-surface="side"]')
        ?.contains(mount?.element ?? null),
    ).toBe(true);
    expect(element.querySelector("[data-fallback]")).toBeNull();
  });

  it("draws a markdown fence with the renderer, also on a Standard UI runtime, and sends no Standard UI context", async () => {
    const { core, agent, mounts } = setup({ transport: "markdown" });
    // The runtime reports Standard UI as on: it would read the fences of a
    // Standard UI run itself, but a renderer run leaves them to the client.
    vi.spyOn(core, "generativeUIEnabled", "get").mockReturnValue(true);
    const body = twoOperations.map((op) => JSON.stringify(op)).join("\n");
    const content = `Here it is.\n\n\`\`\`a2ui\n${body}\n\`\`\`\n`;
    agent.addMessage({ id: "m1", role: "assistant", content });

    const input = await runOnce(core, agent);
    const fixture = TestBed.createComponent(
      CopilotGenerativeUIMarkdownSurfaces,
    );
    fixture.componentRef.setInput("content", content);
    fixture.componentRef.setInput("messageId", "m1");
    fixture.detectChanges();
    fixture.detectChanges();

    const [mount] = mounts();
    expect(mount?.props.surfaceId).toBe("s1");
    expect(mount?.props.operations).toHaveLength(2);
    expect(
      (fixture.nativeElement as HTMLElement)
        .querySelector('[data-a2ui-markdown-surface="s1"]')
        ?.contains(mount?.element ?? null),
    ).toBe(true);
    const descriptions = input.context.map((entry) => entry.description);
    expect(descriptions).not.toContain(
      GENERATIVE_UI_MARKDOWN_SCHEMA_CONTEXT_DESCRIPTION,
    );
    expect(descriptions).not.toContain(
      GENERATIVE_UI_MARKDOWN_GUIDELINES_DESCRIPTION,
    );
  });

  it("sends a renderer action to the agent as a user message, with the action in the envelope of its run", async () => {
    const { agent, latestProps } = setup();
    renderActivity(agent, surfaceContent("s1", "chat", twoOperations));

    latestProps().sendAction({
      name: "buy",
      sourceComponentId: "root",
      context: { sku: "a1" },
      userMessage: "Buy the red shoes",
    });
    await vi.waitFor(() => expect(CapturingAgent.inputs).toHaveLength(1));
    agent.start();
    agent.finish();

    const [input] = CapturingAgent.inputs;
    expect(input?.messages.at(-1)).toMatchObject({
      role: "user",
      content: "Buy the red shoes\n\nsku: a1",
    });
    expect(
      input && envelopeOf(input)?.metadata.extensions.copilotkit_action,
    ).toMatchObject({
      version: "1.0",
      action: {
        name: "buy",
        surfaceId: "s1",
        sourceComponentId: "root",
        userMessage: "Buy the red shoes",
        context: { sku: "a1" },
      },
    });
  });

  it("reports a renderer error to onError", () => {
    const onError = vi.fn<(info: GenerativeUIErrorInfo) => void>();
    const { agent, latestProps } = setup({ onError });
    renderActivity(agent, surfaceContent("s1", "chat", twoOperations));

    latestProps().reportError({
      code: "unknown_component",
      message: "No Chart in the catalog",
      componentId: "c1",
    });

    expect(onError).toHaveBeenCalledWith({
      kind: "render",
      surfaceId: "s1",
      componentId: "c1",
      error: new Error("unknown_component: No Chart in the catalog"),
    });
  });

  it("reports a renderer catalog that is not valid to onError, and draws no surface", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const onError = vi.fn<(info: GenerativeUIErrorInfo) => void>();
    const { agent, mounts } = setup(
      { onError },
      createFakeRenderer({ components: {} }),
    );
    renderActivity(agent, surfaceContent("s1", "chat", twoOperations));

    expect(onError).toHaveBeenCalledWith({
      kind: "render",
      surfaceId: "",
      error: new GenerativeUIError(
        "invalid_arguments",
        "[generativeUI] importA2UICatalog: the catalog must have a string catalogId.",
      ),
    });
    expect(mounts()).toEqual([]);
  });

  it("sends the renderer's catalog and the a2ui flag in the envelope", async () => {
    const { core, agent, root } = setup();

    const input = await runOnce(core, agent);

    expect(envelopeOf(input)?.metadata.extensions).toMatchObject({
      copilotkit_renderer: "a2ui",
    });
    expect(catalogOf(input)?.catalogId).toBe(CATALOG_ID);
    expect(Object.keys(catalogOf(input)?.components ?? {})).toEqual(["Badge"]);
    expect(root.ui.id).toBe(CATALOG_ID);
  });

  it("gives the renderer the flat theme, with the dark values in dark mode", async () => {
    const theme = signal<GenerativeUITheme>({
      "--a2ui-color-accent": "red",
      dark: { "--a2ui-color-accent": "black" },
    });
    const { agent, latestProps } = setup({ theme });
    const { fixture } = renderActivity(
      agent,
      surfaceContent("s1", "chat", twoOperations),
    );
    expect(latestProps().theme).toEqual({ "--a2ui-color-accent": "red" });

    document.documentElement.classList.add("dark");
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(latestProps().theme).toEqual({ "--a2ui-color-accent": "black" });
    });

    theme.set({ "--a2ui-color-accent": "blue" });
    fixture.detectChanges();
    expect(latestProps().theme).toEqual({ "--a2ui-color-accent": "blue" });
  });
});

describe("the deprecated a2ui option with a renderer", () => {
  /**
   * The app with `provideCopilotKit({ a2ui })` and `providers`. The a2ui
   * catalog is the fake renderer, unless `catalog` says otherwise.
   */
  function setupA2UI(
    providers: ReturnType<typeof provideGenerativeUI>[],
    fake = createFakeRenderer(),
    catalog: GenerativeUIRenderer | typeof shopUI = fake.renderer,
  ) {
    CapturingAgent.inputs = [];
    const agent = new CapturingAgent("default");
    TestBed.configureTestingModule({
      providers: [
        provideCopilotKit({
          licenseKey: LICENSE_KEY,
          agents: { default: agent },
          a2ui: {
            catalog,
            theme: { "--a2ui-color-panel": "#101010" },
          },
        }),
        ...providers,
      ],
    });
    return {
      ...fake,
      agent,
      core: TestBed.inject(CopilotKit).core,
      root: TestBed.inject(CopilotGenerativeUI),
    };
  }

  it("makes a2ui.catalog the renderer and a2ui.theme the theme", async () => {
    const { renderer, root, core, agent } = setupA2UI([]);

    expect(root.renderer).toBe(renderer);
    expect(root.theme()).toEqual({ "--a2ui-color-panel": "#101010" });
    const input = await runOnce(core, agent);
    expect(envelopeOf(input)?.metadata.extensions).toMatchObject({
      copilotkit_renderer: "a2ui",
    });
    expect(catalogOf(input)?.catalogId).toBe(CATALOG_ID);
  });

  it("keeps the ui of provideGenerativeUI over the renderer of a2ui", () => {
    const { root } = setupA2UI([provideGenerativeUI({ ui: shopUI })]);

    expect(root.renderer).toBeUndefined();
    expect(root.ui.id).toBe("shop");
  });

  it("keeps the renderer of provideGenerativeUI over the ui of a2ui", () => {
    const fake = createFakeRenderer();
    const { root } = setupA2UI(
      [provideGenerativeUI({ renderer: fake.renderer })],
      fake,
      shopUI,
    );

    expect(root.renderer).toBe(fake.renderer);
    expect(root.ui.id).toBe(CATALOG_ID);
  });
});

describe("without a renderer", () => {
  it("renders the Standard UI components and sends no a2ui flag", async () => {
    const { core, agent, root } = setupStandardUI();
    agent.threadId = "t1";

    const input = await runOnce(core, agent);
    expect(root.renderer).toBeUndefined();
    expect(
      envelopeOf(input)?.metadata.extensions.copilotkit_renderer,
    ).toBeUndefined();

    const { element } = renderActivity(agent, buttonSurface("s1"));
    expect(element.querySelector("button")?.textContent?.trim()).toBe(
      "Buy now",
    );
    expect(element.querySelector("[data-generative-ui-renderer]")).toBeNull();
  });
});
