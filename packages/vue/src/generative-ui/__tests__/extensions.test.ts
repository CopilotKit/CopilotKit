import { fireEvent, render, screen, waitFor } from "@testing-library/vue";
import { describe, expect, it, vi } from "vitest";
import { defineComponent, nextTick, provide, shallowRef } from "vue";
import { z } from "zod";
import type { A2UIOperation } from "@copilotkit/shared";
import { CopilotKitCoreVue } from "../../lib/vue-core";
import { createGenerativeUI } from "../catalog";
import { useGenerativeUIFunction } from "../hooks";
import {
  GenerativeUIRuntimeKey,
  useGenerativeUIRuntime,
} from "../runtime-context";
import type {
  GenerativeUIMarkdownConfig,
  GenerativeUIRuntime,
} from "../runtime-context";
import { useGenerativeUIRoot } from "../use-generative-ui-root";
import GenerativeUISurface from "../GenerativeUISurface.vue";
import ModelField from "./fixtures/ModelField.vue";
import { CapturingAgent } from "./helpers/capturing-agent";
import { renderSurface } from "./helpers/render-surface";

// The CopilotKit extensions of a component in Vue: the `visible` extension
// in `SurfaceView`, and the `watch` actions that the root runs.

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

/**
 * Mounts the root that `<CopilotKitProvider :generativeUI>` runs, with the
 * markdown transport and `config`, and renders each assistant message with
 * `MarkdownSurfaces`. A `<GenerativeUISurface id="address">` shows the
 * surfaces that `showInline` puts into the manager.
 */
function renderRoot(config: Partial<GenerativeUIMarkdownConfig> = {}) {
  CapturingAgent.inputs = [];
  countryChanged.mockReset();
  const agent = new CapturingAgent();
  const copilotkit = new CopilotKitCoreVue({
    agents__unsafe_dev_only: { default: agent },
  });
  const runtime = shallowRef<GenerativeUIRuntime | null>(null);
  const Probe = defineComponent({
    setup() {
      const current = useGenerativeUIRuntime();
      runtime.value = current.value;
      return () => null;
    },
  });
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
    components: {
      Root,
      CountryChanged,
      GenerativeUISurface,
      Probe,
    },
    template: `
      <Root>
        <Probe />
        <CountryChanged />
        <GenerativeUISurface id="address" />
      </Root>
    `,
  });
  render(Host);

  /** Shows `operations` as surface `surfaceId` in the `address` mount. */
  const showInline = async (surfaceId: string, operations: A2UIOperation[]) => {
    const manager = runtime.value?.manager;
    manager?.setActiveThread(agent.threadId);
    manager?.ingest(agent.threadId, "default", {
      surfaceId,
      target: "address",
      catalogId: "shop",
      operations,
      status: "ready",
      rejected: [],
    });
    await nextTick();
  };
  return { showInline };
}

describe("the visible and watch extensions", () => {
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
    const { showInline } = renderRoot();

    await showInline("address", [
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
    ]);
    const input = await screen.findByLabelText<HTMLInputElement>("model");
    expect(input.value).toBe("FR");
    expect(countryChanged).not.toHaveBeenCalled();

    await fireEvent.update(input, "DE");

    await waitFor(() => expect(countryChanged).toHaveBeenCalledTimes(1));
    expect(countryChanged).toHaveBeenCalledWith({ country: "DE" });
  });
});
