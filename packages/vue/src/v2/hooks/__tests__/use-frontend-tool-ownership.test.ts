import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { defineComponent, h, nextTick, reactive, ref } from "vue";
import { z } from "zod";
import { useFrontendTool } from "../use-frontend-tool";
import { mountWithProvider } from "../../__tests__/utils/mount";
import { StateCapturingAgent } from "../../__tests__/utils/agents";

const TOOL_NAME = "sharedName";

function createTool(description: string, agentId: string) {
  return reactive({
    name: TOOL_NAME,
    description,
    agentId,
    parameters: z.object({}),
    handler: async () => description,
  });
}

type SharedNameTool = ReturnType<typeof createTool>;

const registrations: [string, (tool: SharedNameTool) => void][] = [
  ["a reactive tool without deps", (tool) => useFrontendTool(tool)],
  [
    "a getter with the agent in deps",
    (tool) =>
      useFrontendTool(
        {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
          handler: tool.handler,
          get agentId() {
            return tool.agentId;
          },
        },
        [() => tool.agentId],
      ),
  ],
];

function mountTwoTools(
  register: (tool: SharedNameTool) => void,
  toolA: SharedNameTool,
  toolB: SharedNameTool,
) {
  const isMountedA = ref(true);
  const isMountedB = ref(true);
  const agents = {
    first: new StateCapturingAgent([], "first"),
    second: new StateCapturingAgent([], "second"),
  };

  const createUser = (tool: SharedNameTool) =>
    defineComponent({
      setup() {
        register(tool);
        return {};
      },
      template: `<div />`,
    });
  const Host = defineComponent({
    components: { UserA: createUser(toolA), UserB: createUser(toolB) },
    setup: () => ({ isMountedA, isMountedB }),
    template: `<UserA v-if="isMountedA" /><UserB v-if="isMountedB" />`,
  });
  const { getCore } = mountWithProvider(() => h(Host), {
    agents__unsafe_dev_only: agents,
  });

  const offeredTo = async (id: keyof typeof agents) => {
    await getCore().runAgent({ agent: agents[id] });
    return agents[id]
      .lastRunInput!.tools.filter((tool) => tool.name === TOOL_NAME)
      .map((tool) => tool.description);
  };

  return {
    offered: async () => ({
      first: await offeredTo("first"),
      second: await offeredTo("second"),
    }),
    unmountA: async () => {
      isMountedA.value = false;
      await nextTick();
    },
    unmountB: async () => {
      isMountedB.value = false;
      await nextTick();
    },
  };
}

describe.each(registrations)(
  "useFrontendTool ownership of a shared name with %s",
  (_label, register) => {
    beforeEach(() => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("keeps a tool that moved to another component's agent when that component unmounts", async () => {
      const toolA = createTool("A", "first");
      const tools = mountTwoTools(register, toolA, createTool("B", "second"));
      expect(await tools.offered()).toEqual({ first: ["A"], second: ["B"] });

      toolA.agentId = "second";
      await nextTick();
      await tools.unmountB();
      expect(await tools.offered()).toEqual({ first: [], second: ["A"] });

      await tools.unmountA();
      expect(await tools.offered()).toEqual({ first: [], second: [] });
    });

    it("keeps both tools when two components swap agents in one tick", async () => {
      const toolA = createTool("A", "first");
      const toolB = createTool("B", "second");
      const tools = mountTwoTools(register, toolA, toolB);

      toolA.agentId = "second";
      toolB.agentId = "first";
      await nextTick();
      expect(await tools.offered()).toEqual({ first: ["B"], second: ["A"] });

      await tools.unmountA();
      await tools.unmountB();
      expect(await tools.offered()).toEqual({ first: [], second: [] });
    });

    it("keeps the newer registration when an earlier one unmounts", async () => {
      const tools = mountTwoTools(
        register,
        createTool("A", "first"),
        createTool("B", "first"),
      );

      await tools.unmountA();
      expect(await tools.offered()).toEqual({ first: ["B"], second: [] });
    });

    it("keeps the newer registration when both components pass the same tool", async () => {
      const shared = createTool("shared", "first");
      const tools = mountTwoTools(register, shared, shared);

      await tools.unmountA();
      expect(await tools.offered()).toEqual({ first: ["shared"], second: [] });

      await tools.unmountB();
      expect(await tools.offered()).toEqual({ first: [], second: [] });
    });
  },
);
