import { fireEvent, render, screen, waitFor } from "@testing-library/vue";
import { describe, expect, it, vi } from "vitest";
import { defineComponent, nextTick, provide, shallowRef } from "vue";
import { z } from "zod";
import type { Message } from "@ag-ui/client";
import { GENERATIVE_UI_MARKDOWN_SCHEMA_CONTEXT_DESCRIPTION } from "@copilotkit/shared";
import { CopilotKitCoreVue } from "../../lib/vue-core";
import {
  runFinishedEvent,
  runStartedEvent,
  textChunkEvent,
} from "../../__tests__/utils/test-helpers";
import { createGenerativeUI } from "../catalog";
import { useGenerativeUIFunction } from "../hooks";
import { jsonRender } from "../index";
import MarkdownSurfaces from "../markdown/MarkdownSurfaces.vue";
import { GenerativeUIRuntimeKey } from "../runtime-context";
import type { GenerativeUIMarkdownConfig } from "../runtime-context";
import { useGenerativeUIRoot } from "../use-generative-ui-root";
import ModelField from "./fixtures/ModelField.vue";
import { CapturingAgent } from "./helpers/capturing-agent";
import { renderSurface } from "./helpers/render-surface";

/** The description of the context entry with the json-render guide. */
const JSON_RENDER_GUIDE_DESCRIPTION =
  "Generative UI markdown guide: how to write UI surfaces inside ```json-render code fences in a normal markdown reply.";

// The client side of the generative UI formats: the `format` option of the
// markdown transport, the `visible` extension in `SurfaceView`, and the
// `watch` actions that the root runs.

const Column = defineComponent({
  template: `<div><slot name="children" /></div>`,
});
const Text = defineComponent({
  props: { text: { type: String, required: true } },
  template: `<p>{{ text }}</p>`,
});

const countryChanged = vi.fn();

const ui = createGenerativeUI({
  id: "shop",
  functions: {
    countryChanged: { parameters: z.object({ country: z.string() }) },
  },
  components: {
    Column: { component: Column, slots: { children: "multiple" } },
    Text: { component: Text, props: z.object({ text: z.string() }) },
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

const CountryChanged = defineComponent({
  setup() {
    useGenerativeUIFunction(ui, "countryChanged", (args) =>
      countryChanged(args),
    );
    return () => null;
  },
});

/** A fence of `language` with one JSON item on each line. */
function fence(language: string, items: object[]) {
  const body = items.map((item) => JSON.stringify(item)).join("\n");
  return `\`\`\`${language}\n${body}\n\`\`\`\n`;
}

/**
 * Mounts the root that `<CopilotKitProvider :generativeUI>` runs, with the
 * markdown transport and `config`, and renders each assistant message with
 * `MarkdownSurfaces`.
 */
function renderRoot(config: Partial<GenerativeUIMarkdownConfig> = {}) {
  CapturingAgent.inputs = [];
  countryChanged.mockReset();
  const agent = new CapturingAgent();
  const copilotkit = new CopilotKitCoreVue({
    agents__unsafe_dev_only: { default: agent },
  });
  const messages = shallowRef<Message[]>([]);
  const Root = defineComponent({
    setup() {
      provide(
        GenerativeUIRuntimeKey,
        useGenerativeUIRoot(copilotkit, () => ({
          ...config,
          ui,
          transport: "markdown",
        })),
      );
      return {};
    },
    template: "<slot />",
  });
  const Host = defineComponent({
    components: { Root, CountryChanged, MarkdownSurfaces },
    setup: () => ({ messages }),
    template: `
      <Root>
        <CountryChanged />
        <div v-for="message in messages" :key="message.id">
          <MarkdownSurfaces :content="message.content ?? ''" :message-id="message.id" />
        </div>
      </Root>
    `,
  });
  render(Host);

  /**
   * Runs the agent once to the end, with `text` as one assistant message,
   * and renders the messages. Returns the input of the run.
   */
  const reply = async (messageId: string, text: string) => {
    const index = CapturingAgent.inputs.length;
    const pending = copilotkit.runAgent({ agent });
    await waitFor(() => expect(CapturingAgent.inputs).toHaveLength(index + 1));
    agent.emit(runStartedEvent());
    agent.emit(textChunkEvent(messageId, text));
    agent.emit(runFinishedEvent());
    await pending;
    messages.value = [...agent.messages];
    await nextTick();
    return CapturingAgent.inputs[index];
  };
  return { reply };
}

describe("generative UI formats", () => {
  it("renders the catalog components of a json-render fence and sends the json-render guide", async () => {
    const { reply } = renderRoot({ format: jsonRender() });

    const input = await reply(
      "m1",
      `Fill in your name.\n\n${fence("json-render", [
        { op: "add", path: "/root", value: "main" },
        {
          op: "add",
          path: "/elements/main",
          value: { type: "Column", children: ["name"] },
        },
        {
          op: "add",
          path: "/elements/name",
          value: { type: "ModelField", props: { label: "Name", value: "Ada" } },
        },
      ])}`,
    );

    const field = await screen.findByLabelText<HTMLInputElement>("Name");
    expect(field.value).toBe("Ada");
    // The json-render guide is the only entry: it has the components in
    // its own terms, so no A2UI schema goes with it.
    const descriptions = input.context.map((entry) => entry.description);
    expect(descriptions).toEqual([JSON_RENDER_GUIDE_DESCRIPTION]);
    expect(descriptions).not.toContain(
      GENERATIVE_UI_MARKDOWN_SCHEMA_CONTEXT_DESCRIPTION,
    );
    expect(input.context[0].value).toContain("```json-render");
  });

  it("hides a component while its visible path is false", async () => {
    const view = renderSurface(
      ui,
      [
        { id: "root", component: "Column", children: ["note"] },
        {
          id: "note",
          component: "Text",
          text: "Free shipping",
          metadata: {
            extensions: { copilotkit: { visible: { "@path": "/show" } } },
          },
        },
      ],
      { show: false },
    );
    await nextTick();
    expect(view.queryByText("Free shipping")).toBeNull();

    await view.update({
      version: "1.0",
      updateDataModel: { surfaceId: "surface", path: "/show", value: true },
    });
    expect(await view.findByText("Free shipping")).toBeInstanceOf(
      HTMLParagraphElement,
    );

    await view.update({
      version: "1.0",
      updateDataModel: { surfaceId: "surface", path: "/show", value: false },
    });
    await waitFor(() => expect(view.queryByText("Free shipping")).toBeNull());
    expect(view.reportError).not.toHaveBeenCalled();
  });

  it("runs a watch function call when the watched value changes, not on the first render", async () => {
    const { reply } = renderRoot();

    await reply(
      "m1",
      fence("a2ui", [
        {
          version: "1.0",
          createSurface: { surfaceId: "address", catalogId: "shop" },
        },
        {
          version: "1.0",
          updateComponents: {
            surfaceId: "address",
            components: [
              {
                id: "root",
                component: "ModelField",
                value: { "@path": "/country" },
                metadata: {
                  extensions: {
                    copilotkit: {
                      watch: {
                        "/country": {
                          functionCall: {
                            "@call": "countryChanged",
                            args: { country: { "@path": "/country" } },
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
          updateDataModel: {
            surfaceId: "address",
            path: "/country",
            value: "FR",
          },
        },
      ]),
    );
    const input = await screen.findByLabelText<HTMLInputElement>("model");
    expect(input.value).toBe("FR");
    expect(countryChanged).not.toHaveBeenCalled();

    await fireEvent.update(input, "DE");

    await waitFor(() => expect(countryChanged).toHaveBeenCalledTimes(1));
    expect(countryChanged).toHaveBeenCalledWith({ country: "DE" });
  });
});
