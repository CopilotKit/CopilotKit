import { describe, it, expect } from "vitest";
import { defineComponent, h, nextTick, reactive, ref } from "vue";
import type { Ref } from "vue";
import { z } from "zod";
import { useFrontendTool } from "../use-frontend-tool";
import { mountWithProvider } from "../../__tests__/utils/mount";
import { StateCapturingAgent } from "../../__tests__/utils/agents";

const TOOL_NAME = "scopedTool";

const toolDefinition = {
  name: TOOL_NAME,
  description: "A tool scoped to one agent",
  parameters: z.object({}),
  handler: async () => "ok",
  render: () => null,
};

type AgentIdRef = Ref<string | undefined>;

const registrations: [string, (agentId: AgentIdRef) => void][] = [
  [
    "a reactive tool without deps",
    (agentId) => useFrontendTool(reactive({ ...toolDefinition, agentId })),
  ],
  [
    "a getter with the agent in deps",
    (agentId) =>
      useFrontendTool(
        {
          ...toolDefinition,
          get agentId() {
            return agentId.value;
          },
        },
        [agentId],
      ),
  ],
];

function mountScopedTool(
  register: (agentId: AgentIdRef) => void,
  initialAgentId: string | undefined,
) {
  const agentId = ref(initialAgentId);
  const isMounted = ref(true);
  const agents = {
    first: new StateCapturingAgent([], "first"),
    second: new StateCapturingAgent([], "second"),
  };

  const ToolUser = defineComponent({
    setup() {
      register(agentId);
      return {};
    },
    template: `<div />`,
  });
  const Host = defineComponent({
    components: { ToolUser },
    setup: () => ({ isMounted }),
    template: `<ToolUser v-if="isMounted" />`,
  });
  const { getCore } = mountWithProvider(() => h(Host), {
    agents__unsafe_dev_only: agents,
  });

  const offeredCount = async (id: keyof typeof agents) => {
    await getCore().runAgent({ agent: agents[id] });
    return agents[id].lastRunInput!.tools.filter(
      (tool) => tool.name === TOOL_NAME,
    ).length;
  };

  return {
    offered: async () => ({
      first: await offeredCount("first"),
      second: await offeredCount("second"),
    }),
    rendererAgentIds: () =>
      getCore()
        .renderToolCalls.filter((renderer) => renderer.name === TOOL_NAME)
        .map((renderer) => renderer.agentId),
    switchAgent: async (id: string | undefined) => {
      agentId.value = id;
      await nextTick();
    },
    unmountTool: async () => {
      isMounted.value = false;
      await nextTick();
    },
  };
}

describe.each(registrations)(
  "useFrontendTool agentId change with %s",
  (_label, register) => {
    it("moves the tool and registers its renderer for the new agent", async () => {
      const tool = mountScopedTool(register, "first");
      expect(await tool.offered()).toEqual({ first: 1, second: 0 });

      await tool.switchAgent("second");

      expect(await tool.offered()).toEqual({ first: 0, second: 1 });
      expect(tool.rendererAgentIds()).toEqual(["first", "second"]);
    });

    it("removes the tool on unmount after the agent changed", async () => {
      const tool = mountScopedTool(register, "first");

      await tool.switchAgent("second");
      await tool.unmountTool();

      expect(await tool.offered()).toEqual({ first: 0, second: 0 });
    });

    it("follows a change from no agent to an agent and back", async () => {
      const tool = mountScopedTool(register, undefined);
      expect(await tool.offered()).toEqual({ first: 1, second: 1 });

      await tool.switchAgent("first");
      expect(await tool.offered()).toEqual({ first: 1, second: 0 });

      await tool.switchAgent(undefined);
      expect(await tool.offered()).toEqual({ first: 1, second: 1 });

      await tool.unmountTool();
      expect(await tool.offered()).toEqual({ first: 0, second: 0 });
    });

    it("offers the tool once after several changes in a row", async () => {
      const tool = mountScopedTool(register, "first");

      await tool.switchAgent("second");
      await tool.switchAgent("first");
      await tool.switchAgent("second");
      expect(await tool.offered()).toEqual({ first: 0, second: 1 });

      await tool.unmountTool();
      expect(await tool.offered()).toEqual({ first: 0, second: 0 });
    });
  },
);
