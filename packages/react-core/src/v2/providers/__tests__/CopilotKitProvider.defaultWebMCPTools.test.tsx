import { render } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CopilotKitProvider, useCopilotKit } from "../CopilotKitProvider";
import { useFrontendTool } from "../../hooks/use-frontend-tool";
import type { CopilotKitCoreReact } from "../../lib/react-core";

/**
 * The `defaultWebMCPTools` prop. The registration rules themselves are tested
 * in `packages/core/src/core/__tests__/run-handler-webmcp.test.ts`; these
 * assert that the prop reaches the core on mount and on every change, and that
 * a hook tool without `webmcp` reaches `document.modelContext` only when the
 * prop is on.
 */
let registered: Map<string, unknown>;
// Every registration ever made, including ones that were later removed.
let registerCalls: string[];

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  registered = new Map();
  registerCalls = [];
  (document as Document & { modelContext?: unknown }).modelContext = {
    registerTool: vi.fn(
      async (tool: { name: string }, options: { signal: AbortSignal }) => {
        registerCalls.push(tool.name);
        registered.set(tool.name, tool);
        options.signal.addEventListener("abort", () => {
          registered.delete(tool.name);
        });
      },
    ),
  };
});

afterEach(() => {
  delete (document as Document & { modelContext?: unknown }).modelContext;
  vi.restoreAllMocks();
});

function Tool() {
  useFrontendTool({
    name: "searchOrders",
    description: "Search the user's orders",
    handler: async () => "[]",
  });
  return null;
}

let core: CopilotKitCoreReact | undefined;

function Collector() {
  core = useCopilotKit().copilotkit;
  return null;
}

function tree(defaultWebMCPTools?: boolean) {
  return (
    <CopilotKitProvider defaultWebMCPTools={defaultWebMCPTools}>
      <Tool />
      <Collector />
    </CopilotKitProvider>
  );
}

function renderProvider(defaultWebMCPTools?: boolean) {
  const ui = render(tree(defaultWebMCPTools));
  return {
    getCore: () => core!,
    rerender: (value?: boolean) => ui.rerender(tree(value)),
  };
}

describe("CopilotKitProvider defaultWebMCPTools", () => {
  it("only exposes opted-in tools by default", () => {
    const { getCore } = renderProvider();

    expect(getCore().defaultWebMCPTools).toBe(false);
    // Never registered, not registered and then removed.
    expect(registerCalls).not.toContain("searchOrders");
  });

  it("exposes tools without a webmcp flag when set to true", () => {
    const { getCore } = renderProvider(true);

    expect(getCore().defaultWebMCPTools).toBe(true);
    expect(registered.has("searchOrders")).toBe(true);
  });

  it("only exposes opted-in tools when set to false", () => {
    const { getCore } = renderProvider(false);

    expect(getCore().defaultWebMCPTools).toBe(false);
    expect(registerCalls).not.toContain("searchOrders");
  });

  it("follows later prop changes", () => {
    const { getCore, rerender } = renderProvider(false);

    rerender(true);
    expect(getCore().defaultWebMCPTools).toBe(true);
    expect(registered.has("searchOrders")).toBe(true);

    rerender(false);
    expect(registered.has("searchOrders")).toBe(false);
  });
});

const providerTools = [
  {
    name: "providerTool",
    description: "Passed to the provider",
    handler: async () => "ok",
  },
];

describe("CopilotKitProvider WebMCP lifecycle", () => {
  it("registers provider tools only after the provider commits", () => {
    let calledDuringRender: string[] | undefined;
    function RenderProbe() {
      calledDuringRender ??= [...registerCalls];
      return null;
    }

    render(
      <CopilotKitProvider frontendTools={providerTools} defaultWebMCPTools>
        <RenderProbe />
      </CopilotKitProvider>,
    );

    expect(calledDuringRender).toEqual([]);
    expect(registered.has("providerTool")).toBe(true);
  });

  it("removes every registration when the provider unmounts", () => {
    const ui = render(
      <CopilotKitProvider frontendTools={providerTools} defaultWebMCPTools>
        <Tool />
      </CopilotKitProvider>,
    );
    expect([...registered.keys()].sort()).toEqual([
      "providerTool",
      "searchOrders",
    ]);

    ui.unmount();

    expect(registered.size).toBe(0);
  });

  it("keeps the tools registered under StrictMode", () => {
    render(
      <React.StrictMode>
        <CopilotKitProvider frontendTools={providerTools} defaultWebMCPTools>
          <Tool />
        </CopilotKitProvider>
      </React.StrictMode>,
    );

    expect([...registered.keys()].sort()).toEqual([
      "providerTool",
      "searchOrders",
    ]);
  });
});
