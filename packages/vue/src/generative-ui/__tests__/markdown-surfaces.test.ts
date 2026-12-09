import { render, screen, waitFor, within } from "@testing-library/vue";
import { describe, expect, it } from "vitest";
import { defineComponent, nextTick, shallowRef } from "vue";
import { z } from "zod";
import type { Message } from "@ag-ui/client";
import type { A2UIOperation } from "@copilotkit/shared";
import { createGenerativeUI } from "../catalog";
import GenerativeUISurface from "../GenerativeUISurface.vue";
import MarkdownSurfaces from "../markdown/MarkdownSurfaces.vue";
import {
  createRuntimeProvider,
  createTestRuntime,
} from "./helpers/render-surface";

// The rendering cases go through `MarkdownSurfaces` with a stub runtime,
// as Angular's markdown-surfaces.spec.ts does. The runtime makes the
// surface of each UI fence. The tests put those surfaces into the manager,
// as the Standard UI session does, under the id the runtime gives them:
// the message id for the first fence, then `<messageId>-<n>`.

const Button = defineComponent({
  props: { label: { type: String, required: true } },
  template: `<button>{{ label }}</button>`,
});

const ui = createGenerativeUI({
  id: "shop",
  components: {
    Button: { component: Button, props: z.object({ label: z.string() }) },
  },
});

const T = "thread-1";

const create = (surfaceId: string): A2UIOperation => ({
  version: "1.0",
  createSurface: { surfaceId, catalogId: "shop" },
});
const buttonRoot = (surfaceId: string, label: string): A2UIOperation => ({
  version: "1.0",
  updateComponents: {
    surfaceId,
    components: [{ id: "root", component: "Button", label }],
  },
});

/** A UI fence. The renderer reads only its position, not its body. */
const FENCE = "```a2ui\n{}\n```\n";

const assistant = (id: string, content: string): Message => ({
  id,
  role: "assistant",
  content,
});

const chatSurfaces = (root: ParentNode = document) =>
  root.querySelectorAll<HTMLElement>("[data-generative-ui-chat-surface]");
const messageElement = (id: string) =>
  document.querySelector<HTMLElement>(`[data-message-id="${id}"]`)!;
const buttonText = (surface: Element) =>
  surface.querySelector("button")?.textContent?.trim();

/**
 * Renders the assistant messages of one thread with a stub runtime, each
 * with `MarkdownSurfaces` in a `[data-message-id]` element. A
 * `<GenerativeUISurface id="recommendations">` with a fallback is mounted
 * next to them.
 */
function renderMessages(messages: Message[]) {
  const { runtime } = createTestRuntime(ui);
  runtime.transport = "markdown";
  runtime.manager.setActiveThread(T);
  const current = shallowRef(messages);
  const Provider = createRuntimeProvider(runtime);
  const Host = defineComponent({
    components: { Provider, MarkdownSurfaces, GenerativeUISurface },
    setup: () => ({ current }),
    template: `
      <Provider>
        <section data-testid="inline">
          <GenerativeUISurface id="recommendations">
            <span>No recommendations yet</span>
          </GenerativeUISurface>
        </section>
        <div v-for="message in current" :key="message.id" :data-message-id="message.id">
          <MarkdownSurfaces :content="message.content ?? ''" :message-id="message.id" />
        </div>
      </Provider>
    `,
  });
  render(Host);
  /** The runtime made surface `surfaceId` with `operations`. */
  const showSurface = (
    surfaceId: string,
    operations: A2UIOperation[],
    target = "chat",
  ) => {
    runtime.manager.ingest(T, "default", {
      surfaceId,
      target,
      catalogId: "shop",
      operations,
      status: "ready",
      rejected: [],
    });
    return nextTick();
  };
  /** The button surface `surfaceId`, labelled `label`. */
  const showButton = (surfaceId: string, label: string, target = "chat") =>
    showSurface(
      surfaceId,
      [create(surfaceId), buttonRoot(surfaceId, label)],
      target,
    );
  return { showSurface, showButton };
}

describe("MarkdownSurfaces", () => {
  it("renders the surface of a fence in the message and the prose around it as markdown", async () => {
    const { showButton } = renderMessages([
      assistant("m1", `Here is **the offer**:\n\n${FENCE}\nOutro paragraph.`),
    ]);
    await showButton("m1", "Buy");
    const element = messageElement("m1");

    expect(chatSurfaces(element)).toHaveLength(1);
    expect(chatSurfaces(element)[0].dataset.generativeUiChatSurface).toBe("m1");
    expect(buttonText(chatSurfaces(element)[0])).toBe("Buy");
    await waitFor(() =>
      expect(element.querySelector("strong")?.textContent).toBe("the offer"),
    );
    expect(element.textContent).toContain("Outro paragraph.");
    expect(element.textContent).not.toContain("a2ui");
  });

  it("shows nothing for a fence until its surface has a root component", async () => {
    const { showSurface } = renderMessages([
      assistant("m1", `Hi\n\`\`\`a2ui\n{"half`),
    ]);
    await showSurface("m1", [create("m1")]);
    expect(chatSurfaces(messageElement("m1"))).toHaveLength(0);
    await waitFor(() =>
      expect(messageElement("m1").textContent).toContain("Hi"),
    );

    await showSurface("m1", [create("m1"), buttonRoot("m1", "Buy")]);

    expect(chatSurfaces(messageElement("m1"))).toHaveLength(1);
    expect(buttonText(chatSurfaces(messageElement("m1"))[0])).toBe("Buy");
  });

  it("renders each fence of a message from its own surface, in order", async () => {
    const { showButton } = renderMessages([
      assistant("m1", `${FENCE}Between.\n${FENCE}`),
    ]);
    await showButton("m1", "First");
    await showButton("m1-1", "Second");
    const surfaces = chatSurfaces(messageElement("m1"));

    expect([...surfaces].map(buttonText)).toEqual(["First", "Second"]);
    await waitFor(() =>
      expect(messageElement("m1").textContent).toContain("Between."),
    );
  });

  it("renders the fence of a later reply from the surface of that reply, under it", async () => {
    const { showButton } = renderMessages([
      assistant("m1", FENCE),
      assistant("m2", `Another one.\n${FENCE}`),
    ]);
    await showButton("m1", "Buy");
    await showButton("m2", "Buy now");
    const first = messageElement("m1");
    const second = messageElement("m2");

    expect(chatSurfaces(first)).toHaveLength(1);
    expect(chatSurfaces(second)).toHaveLength(1);
    expect(buttonText(chatSurfaces(first)[0])).toBe("Buy");
    expect(buttonText(chatSurfaces(second)[0])).toBe("Buy now");
    await waitFor(() => expect(second.textContent).toContain("Another one."));
  });

  it("renders the surface of a fence for a named target inside <GenerativeUISurface id> and not in the chat", async () => {
    const { showButton } = renderMessages([
      assistant("m1", `Look right.\n\n${FENCE}`),
    ]);
    await showButton("m1", "Try this", "recommendations");

    const inline = screen.getByTestId("inline");
    expect(within(inline).getByRole("button").textContent).toBe("Try this");
    expect(within(inline).queryByText("No recommendations yet")).toBeNull();
    expect(chatSurfaces()).toHaveLength(0);
    await waitFor(() =>
      expect(messageElement("m1").textContent).toContain("Look right."),
    );
  });
});

describe("MarkdownSurfaces (Vue-specific semantics)", () => {
  it("draws the markdown surface without the box of the tool card, with the fade marker", async () => {
    const { showButton } = renderMessages([assistant("m1", FENCE)]);
    await showButton("m1", "Buy");

    const surface = chatSurfaces(messageElement("m1"))[0];
    expect(surface.dataset.a2uiMarkdownSurface).toBe("m1");
    expect(surface.classList.contains("cpk:border")).toBe(false);
    expect(document.getElementById("a2ui-markdown-fade")).not.toBeNull();
  });
});
