import { render } from "@testing-library/vue";
import { describe, expect, it } from "vitest";
import { defineComponent, provide } from "vue";
import { z } from "zod";
import { CopilotKitCoreVue } from "../../lib/vue-core";
import { createGenerativeUI } from "../catalog";
import GenerativeUISurface from "../GenerativeUISurface.vue";
import { useGenerativeUIFunction } from "../hooks";
import { GenerativeUIRuntimeKey } from "../runtime-context";
import type { GenerativeUIMarkdownConfig } from "../runtime-context";
import { useGenerativeUIRoot } from "../use-generative-ui-root";
import { CapturingAgent, runOnce } from "./helpers/capturing-agent";

// The run-input cases of React's markdown-transport.test.tsx. They run the
// root composable that `<CopilotKitProvider :generativeUI>` runs, as
// Angular's "markdown transport context" cases do. The rendering cases are
// in `markdown-transport.chat.e2e.test.ts`, at the `CopilotChat` boundary.

const Noop = defineComponent({ render: () => null });

const ui = createGenerativeUI({
  id: "shop",
  functions: {
    addToCart: { parameters: z.object({ sku: z.string() }) },
  },
  components: {
    Button: { component: Noop, props: z.object({ label: z.string() }) },
    Column: { component: Noop, slots: { children: "multiple" } },
    Text: { component: Noop, props: z.object({ text: z.string() }) },
  },
});

const TARGET_DESCRIPTION = "Next to the product list.";

const AddToCart = defineComponent({
  setup() {
    useGenerativeUIFunction(ui, "addToCart", () => undefined);
    return () => null;
  },
});

function setup(config: Partial<GenerativeUIMarkdownConfig> = {}) {
  CapturingAgent.inputs = [];
  const agent = new CapturingAgent();
  const other = new CapturingAgent();
  const copilotkit = new CopilotKitCoreVue({
    agents__unsafe_dev_only: { default: agent, other },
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
    components: { Root, AddToCart, GenerativeUISurface },
    setup: () => ({ TARGET_DESCRIPTION }),
    template: `
      <Root>
        <AddToCart />
        <section data-testid="inline">
          <GenerativeUISurface id="recommendations" :description="TARGET_DESCRIPTION">
            <span>No recommendations yet</span>
          </GenerativeUISurface>
        </section>
      </Root>
    `,
  });
  render(Host);
  return { agent, other, copilotkit };
}

describe("markdown transport", () => {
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
});
