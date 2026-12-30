import { fireEvent, render } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import Harness from "./register-frontend-tools-harness.svelte";
import type { CopilotKitCoreSvelte } from "../../lib/svelte-core";
import type { CopilotKitContextValue } from "../../providers/context";

function createMockContext() {
  const core = {
    agents: {},
    runtimeConnectionStatus: "disconnected",
    runtimeUrl: undefined,
    runtimeTransport: "auto" as const,
    headers: {},
    getAgent: vi.fn(),
    subscribeToAgentWithOptions: vi.fn(() => ({ unsubscribe: vi.fn() })),
    getTool: vi.fn(() => null),
    addTool: vi.fn(),
    removeTool: vi.fn(),
    addHookFrontendTool: vi.fn(),
    removeHookFrontendTool: vi.fn(),
    addHookRenderToolCall: vi.fn(),
    removeHookRenderToolCall: vi.fn(),
    addContext: vi.fn(),
    removeContext: vi.fn(),
  } as unknown as CopilotKitCoreSvelte;

  return {
    copilotkit: core,
    executingToolCallIds: new Set<string>(),
    agents: core.agents,
    runtimeConnectionStatus: core.runtimeConnectionStatus,
    runtimeUrl: core.runtimeUrl,
    runtimeTransport: core.runtimeTransport,
    headers: core.headers,
    threadEndpoints: undefined,
    intelligence: undefined,
    licenseStatus: undefined,
  } as CopilotKitContextValue;
}

describe("registerFrontendTools", () => {
  it("registers every listed tool on mount", () => {
    const context = createMockContext();
    const add = context.copilotkit.addHookFrontendTool as ReturnType<
      typeof vi.fn
    >;

    render(Harness, { props: { context } });

    expect(add).toHaveBeenCalledTimes(2);
    expect(add.mock.calls.map(([tool]) => tool.name)).toEqual([
      "alpha",
      "beta",
    ]);
  });

  it("registers and unregisters as the list changes", async () => {
    const context = createMockContext();
    const add = context.copilotkit.addHookFrontendTool as ReturnType<
      typeof vi.fn
    >;
    const remove = context.copilotkit.removeHookFrontendTool as ReturnType<
      typeof vi.fn
    >;
    const view = render(Harness, { props: { context } });

    await fireEvent.click(view.getByTestId("remove-alpha"));
    expect(remove).toHaveBeenCalledWith("alpha", undefined, expect.anything());

    await fireEvent.click(view.getByTestId("add-gamma"));
    expect(add.mock.calls.map(([tool]) => tool.name)).toContain("gamma");
  });

  it("deduplicates duplicate tool names, keeping the last entry", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const context = createMockContext();
    const view = render(Harness, { props: { context } });

    await fireEvent.click(view.getByTestId("duplicate"));

    expect(warn).toHaveBeenCalledWith(expect.stringContaining("alpha"));
    warn.mockRestore();
    view.unmount();
  });

  it("removes every tool on unmount", () => {
    const context = createMockContext();
    const remove = context.copilotkit.removeHookFrontendTool as ReturnType<
      typeof vi.fn
    >;
    const view = render(Harness, { props: { context } });

    view.unmount();

    expect(remove.mock.calls.map(([name]) => name).sort()).toEqual([
      "alpha",
      "beta",
    ]);
  });

  it("registers the render function alongside the tool", () => {
    const context = createMockContext();
    const addRenderer = context.copilotkit.addHookRenderToolCall as ReturnType<
      typeof vi.fn
    >;
    render(Harness, { props: { context } });

    expect(addRenderer).toHaveBeenCalledTimes(1);
    expect(addRenderer.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        name: "beta",
        render: expect.any(Function),
      }),
    );
  });

  it("throws if used outside CopilotKitProvider", () => {
    expect(() => {
      render(Harness, {
        props: { context: undefined as unknown as CopilotKitContextValue },
      });
    }).toThrow("registerFrontendTools must be used within CopilotKitProvider");
  });
});
