import React from "react";
import { act, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CopilotKitProvider } from "../providers/CopilotKitProvider";
import { useCopilotKit } from "../context";
import type { UseCopilotKitResult } from "../context";

const RUNTIME_URL = "http://localhost:59999/api";

function infoResponse(agents: Record<string, unknown>) {
  return {
    status: 200,
    ok: true,
    json: async () => ({ version: "1.0.0", agents }),
  };
}

describe("useCopilotKit runtime status", () => {
  const originalFetch = global.fetch;
  let resolveInfo: (value: unknown) => void;
  let results: UseCopilotKitResult[];

  beforeEach(() => {
    results = [];
    const infoPromise = new Promise((resolve) => {
      resolveInfo = resolve;
    });
    global.fetch = vi.fn((url: RequestInfo | URL) => {
      if (String(url).includes("/info")) return infoPromise;
      return new Promise(() => {});
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    global.fetch = originalFetch;
  });

  function Probe() {
    results.push(useCopilotKit());
    return null;
  }

  const latest = () => results[results.length - 1]!;

  it("is ready with no runtime url", () => {
    render(
      <CopilotKitProvider>
        <Probe />
      </CopilotKitProvider>,
    );

    expect(latest().runtimeStatus).toBe("disconnected");
    expect(latest().isRuntimeReady).toBe(true);
  });

  it("goes from connecting to connected when /info answers, with no agent on the runtime", async () => {
    render(
      <CopilotKitProvider runtimeUrl={RUNTIME_URL}>
        <Probe />
      </CopilotKitProvider>,
    );

    await waitFor(() => expect(latest().runtimeStatus).toBe("connecting"));
    expect(latest().isRuntimeReady).toBe(false);

    // The runtime is up and has no agent at all: the case in which
    // `useAgent()` throws. This hook names no agent, so it reports ready.
    await act(async () => {
      resolveInfo(infoResponse({}));
    });

    await waitFor(() => expect(latest().runtimeStatus).toBe("connected"));
    expect(latest().isRuntimeReady).toBe(true);
    expect(latest().copilotkit.getAgent("default")).toBeUndefined();
  });

  it("is not ready after the connection failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // The runtime is down: every request fails, on both transports.
    global.fetch = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    render(
      <CopilotKitProvider runtimeUrl={RUNTIME_URL}>
        <Probe />
      </CopilotKitProvider>,
    );

    await waitFor(() => expect(latest().runtimeStatus).toBe("error"));
    expect(latest().isRuntimeReady).toBe(false);
  });

  it("keeps the context fields and returns the same object until the status changes", async () => {
    const { rerender } = render(
      <CopilotKitProvider runtimeUrl={RUNTIME_URL}>
        <Probe />
      </CopilotKitProvider>,
    );
    await waitFor(() => expect(latest().runtimeStatus).toBe("connecting"));
    const whileConnecting = latest();
    expect(whileConnecting.executingToolCallIds.size).toBe(0);

    rerender(
      <CopilotKitProvider runtimeUrl={RUNTIME_URL}>
        <Probe />
      </CopilotKitProvider>,
    );
    expect(latest()).toBe(whileConnecting);

    await act(async () => {
      resolveInfo(infoResponse({}));
    });
    await waitFor(() => expect(latest().runtimeStatus).toBe("connected"));
    expect(latest()).not.toBe(whileConnecting);
    expect(latest().copilotkit).toBe(whileConnecting.copilotkit);
  });
});
