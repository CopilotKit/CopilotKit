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

function mountToolOverProvider(
  register: (tool: SharedNameTool) => void,
  tool: SharedNameTool,
) {
  const isMounted = ref(true);
  const agents = {
    first: new StateCapturingAgent([], "first"),
    second: new StateCapturingAgent([], "second"),
  };

  const ToolUser = defineComponent({
    setup() {
      register(tool);
      return {};
    },
    template: `<div />`,
  });
  const Host = defineComponent({
    components: { ToolUser },
    setup: () => ({ isMounted }),
    template: `<ToolUser v-if="isMounted" />`,
  });
  const { wrapper, getCore } = mountWithProvider(() => h(Host), {
    agents__unsafe_dev_only: agents,
    frontendTools: [createTool("provider", "second")],
  });

  const offeredTo = async (id: keyof typeof agents) => {
    await getCore().runAgent({ agent: agents[id] });
    return agents[id]
      .lastRunInput!.tools.filter(({ name }) => name === TOOL_NAME)
      .map(({ description }) => description);
  };

  return {
    getCore,
    offered: async () => ({
      first: await offeredTo("first"),
      second: await offeredTo("second"),
    }),
    syncProvider: () =>
      wrapper.setProps({ frontendTools: [createTool("synced", "second")] }),
    unmountTool: async () => {
      isMounted.value = false;
      await nextTick();
    },
  };
}

describe.each(registrations)(
  "useFrontendTool over a provider tool with %s",
  (_label, register) => {
    beforeEach(() => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("keeps the provider's tool when a tool moves onto its agent and away again", async () => {
      const tool = createTool("hook", "first");
      const tools = mountToolOverProvider(register, tool);
      expect(await tools.offered()).toEqual({
        first: ["hook"],
        second: ["provider"],
      });

      tool.agentId = "second";
      await nextTick();
      expect(await tools.offered()).toEqual({ first: [], second: ["hook"] });

      tool.agentId = "first";
      await nextTick();
      expect(await tools.offered()).toEqual({
        first: ["hook"],
        second: ["provider"],
      });
    });

    it("keeps the provider's tool when it syncs before the component unmounts", async () => {
      const tools = mountToolOverProvider(
        register,
        createTool("hook", "second"),
      );
      await tools.syncProvider();
      expect(await tools.offered()).toEqual({ first: [], second: ["hook"] });

      await tools.unmountTool();
      expect(await tools.offered()).toEqual({ first: [], second: ["synced"] });
    });

    it("does not bring back a provider tool that was removed directly", async () => {
      const tools = mountToolOverProvider(
        register,
        createTool("hook", "first"),
      );
      tools.getCore().removeTool(TOOL_NAME, "second");

      await tools.unmountTool();
      expect(await tools.offered()).toEqual({ first: [], second: [] });
    });

    it("keeps a tool that replaced the hook's tool directly in core when the component unmounts", async () => {
      const tools = mountToolOverProvider(
        register,
        createTool("hook", "first"),
      );
      tools.getCore().removeTool(TOOL_NAME, "first");
      tools.getCore().addTool(createTool("direct", "first"));

      await tools.unmountTool();
      expect(await tools.offered()).toEqual({
        first: ["direct"],
        second: ["provider"],
      });
    });

    it("keeps a tool that replaced the hook's tool directly in core when the hook's tool moves away", async () => {
      const tool = createTool("hook", "first");
      const tools = mountToolOverProvider(register, tool);
      tools.getCore().removeTool(TOOL_NAME, "first");
      tools.getCore().addTool(createTool("direct", "first"));

      tool.agentId = "second";
      await nextTick();
      expect(await tools.offered()).toEqual({
        first: ["direct"],
        second: ["hook"],
      });

      await tools.unmountTool();
      expect(await tools.offered()).toEqual({
        first: ["direct"],
        second: ["provider"],
      });
    });
  },
);
