import { TestBed } from "@angular/core/testing";
import { describe, expect, it, vi } from "vitest";
import { EventType } from "@ag-ui/client";
import type { TextMessageChunkEvent } from "@ag-ui/client";
import type { CopilotKit } from "@copilotkit/angular";
import type {
  A2UIComponentNode,
  GenerativeUISurfaceContent,
} from "@copilotkit/shared";
import { jsonRender } from "@copilotkit/shared/generative-ui";
import type { GenerativeUIDynamicBoolean } from "@copilotkit/shared/generative-ui";
import { createGenerativeUI } from "../catalog";
import { CopilotGenerativeUIMarkdownSurfaces } from "../markdown-surfaces";
import { CapturingAgent, setup } from "./generative-ui.helpers";
import { renderSurface, testComponents, updateDataModel } from "./render";

/** The description of the context entry with the json-render guide. */
const JSON_RENDER_GUIDE_DESCRIPTION =
  "Generative UI markdown guide: how to write UI surfaces inside ```json-render code fences in a normal markdown reply.";

// The formats of generative UI in Angular: a json-render fence renders the
// catalog components, `visible` shows and hides a component as the data
// changes, and `watch` runs its action when the data changes.

function textChunk(messageId: string, delta: string) {
  const event: TextMessageChunkEvent = {
    type: EventType.TEXT_MESSAGE_CHUNK,
    messageId,
    delta,
  };
  return event;
}

/** A json-render fence with one patch per line. */
function jsonRenderFence(patches: object[]) {
  const body = patches.map((patch) => JSON.stringify(patch)).join("\n");
  return `\`\`\`json-render\n${body}\n\`\`\`\n`;
}

/** Runs `agent` once, with `emit` between the run start and its end. */
async function run(
  core: CopilotKit["core"],
  agent: CapturingAgent,
  emit: () => void = () => {},
) {
  const index = CapturingAgent.inputs.length;
  const pending = core.runAgent({ agent });
  await vi.waitFor(() =>
    expect(CapturingAgent.inputs.length).toBeGreaterThan(index),
  );
  agent.start();
  emit();
  agent.finish();
  await pending;
  return CapturingAgent.inputs[index]!;
}

/** Renders the assistant message `messageId` of the markdown transport. */
function renderMessage(messageId: string, content: string) {
  const fixture = TestBed.createComponent(CopilotGenerativeUIMarkdownSurfaces);
  fixture.componentRef.setInput("content", content);
  fixture.componentRef.setInput("messageId", messageId);
  fixture.detectChanges();
  fixture.detectChanges();
  return fixture.nativeElement as HTMLElement;
}

/** A Label with `visible` in its CopilotKit extensions. */
function labelWithVisible(
  visible: GenerativeUIDynamicBoolean,
): A2UIComponentNode {
  return {
    id: "root",
    component: "Label",
    text: "Hello",
    metadata: { extensions: { copilotkit: { visible } } },
  };
}

const label = (container: HTMLElement) =>
  container.querySelector('[data-testid="label"]')?.textContent?.trim();

/** A surface whose root runs applyCoupon each time "/code" changes. */
function watchedSurface(surfaceId: string): GenerativeUISurfaceContent {
  return {
    surfaceId,
    target: "chat",
    catalogId: "shop",
    status: "ready",
    rejected: [],
    operations: [
      { version: "1.0", createSurface: { surfaceId, catalogId: "shop" } },
      {
        version: "1.0",
        updateComponents: {
          surfaceId,
          components: [
            {
              id: "root",
              component: "Button",
              label: "Apply",
              metadata: {
                extensions: {
                  copilotkit: {
                    watch: {
                      "/code": {
                        functionCall: {
                          "@call": "applyCoupon",
                          args: { code: { "@path": "/code" } },
                        },
                      },
                    },
                  },
                },
              },
            },
          ],
        },
      },
      {
        version: "1.0",
        updateDataModel: { surfaceId, path: "/", value: { code: "FIRST" } },
      },
    ],
  };
}

describe("markdown transport with the json-render format", () => {
  it("renders the catalog components of a json-render fence", async () => {
    const { core, agent } = setup({
      transport: "markdown",
      format: jsonRender(),
    });
    const content = `Here it is:\n\n${jsonRenderFence([
      { op: "add", path: "/root", value: "main" },
      {
        op: "add",
        path: "/elements/main",
        value: { type: "Button", props: { label: "Buy now" } },
      },
    ])}`;

    await run(core, agent, () => agent.emit(textChunk("m1", content)));
    const element = renderMessage("m1", content);

    const surfaces = element.querySelectorAll(
      "[data-generative-ui-chat-surface]",
    );
    expect(surfaces).toHaveLength(1);
    expect(surfaces[0]!.querySelector("button")?.textContent?.trim()).toBe(
      "Buy now",
    );
    expect(element.textContent).toContain("Here it is:");
    expect(element.textContent).not.toContain('"op"');
  });

  it("sends the prompt of the format as the only context entry", async () => {
    const { core, agent } = setup({
      transport: "markdown",
      format: jsonRender(),
    });

    const input = await run(core, agent);

    expect(input.context).toHaveLength(1);
    expect(input.context[0]!.description).toBe(JSON_RENDER_GUIDE_DESCRIPTION);
    expect(input.context[0]!.value).toContain(
      "Write each UI as a json-render spec.",
    );
  });
});

describe("the visible extension", () => {
  const ui = createGenerativeUI({ id: "shop", components: testComponents });

  it("hides and shows the component as the data at its path changes", () => {
    const view = renderSurface(ui, [labelWithVisible({ "@path": "/show" })], {
      show: false,
    });
    view.detectChanges();
    expect(label(view.container)).toBeUndefined();

    view.update(updateDataModel("/show", true));
    expect(label(view.container)).toBe("Hello");

    view.update(updateDataModel("/show", false));
    expect(label(view.container)).toBeUndefined();
  });

  it("shows the fallback and reports a props error when visible cannot be computed", () => {
    const view = renderSurface(ui, [
      labelWithVisible({ "@call": "formatNumber", args: { value: "many" } }),
    ]);
    view.detectChanges();

    expect(label(view.container)).toBeUndefined();
    expect(
      view.container.querySelector("[data-generative-ui-error]"),
    ).not.toBeNull();
    const error = view.reportError.mock.calls[0]![0];
    expect(error.kind).toBe("props");
    expect(error.error.message).toContain("visible: value must be a number");
  });
});

describe("the watch extension", () => {
  it("runs the function when the value changes, not for the first value", async () => {
    const { root, setHandler } = setup();
    const handler = vi.fn();
    setHandler(handler);

    root.manager.ingest("thread", "default", watchedSurface("s1"));
    await Promise.resolve();
    expect(handler).not.toHaveBeenCalled();

    const surface = root.manager.getSurface("thread", "s1")!;
    root.manager.setOwnedValue(surface.key, "/code", "SAVE10");

    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    expect(handler.mock.calls[0]![0]).toEqual({ code: "SAVE10" });
  });
});
