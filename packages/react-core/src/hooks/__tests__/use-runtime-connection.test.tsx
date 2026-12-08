import React from "react";
import { act, render, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CopilotKitCoreRuntimeConnectionStatus } from "@copilotkit/core";
import { CopilotKitProvider } from "../../providers/CopilotKitProvider";
import { useAgent } from "../use-agent";
import { useRuntimeConnection } from "../use-runtime-connection";

const RUNTIME_URL = "http://localhost:3000/api";

/** A runtime that is up and has no agent named "default". */
const INFO_WITHOUT_DEFAULT_AGENT = {
  version: "1.0.0",
  agents: { travel: { description: "Books travel", capabilities: {} } },
};

function infoResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

class ErrorBoundary extends React.Component<
  { children: React.ReactNode; onError: (error: Error) => void },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: Error) {
    this.props.onError(error);
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

describe("useRuntimeConnection", () => {
  const originalFetch = global.fetch;
  let fetchMock: ReturnType<typeof vi.fn>;
  /** Answers the pending `/info` request. */
  let answerInfo: (answer: Response | Error) => void;

  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve, reject) => {
          answerInfo = (answer) =>
            answer instanceof Error ? reject(answer) : resolve(answer);
        }),
    );
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    global.fetch = originalFetch;
  });

  function withRuntime({ children }: { children: React.ReactNode }) {
    return (
      <CopilotKitProvider runtimeUrl={RUNTIME_URL}>
        {children}
      </CopilotKitProvider>
    );
  }

  it("is not ready while /info is pending, then ready once the runtime answers", async () => {
    const { result } = renderHook(() => useRuntimeConnection(), {
      wrapper: withRuntime,
    });

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(result.current.status).toBe(
      CopilotKitCoreRuntimeConnectionStatus.Connecting,
    );
    expect(result.current.isReady).toBe(false);

    await act(async () => {
      answerInfo(infoResponse(INFO_WITHOUT_DEFAULT_AGENT));
    });

    await waitFor(() => expect(result.current.isReady).toBe(true));
    expect(result.current.status).toBe(
      CopilotKitCoreRuntimeConnectionStatus.Connected,
    );
  });

  it("reports readiness for a runtime with no default agent, where useAgent() throws", async () => {
    const errors: Error[] = [];
    function Readiness() {
      const { isReady } = useRuntimeConnection();
      return <div data-testid="readiness">{String(isReady)}</div>;
    }
    function NeedsDefaultAgent() {
      useAgent();
      return null;
    }
    const { getByTestId } = render(
      <CopilotKitProvider runtimeUrl={RUNTIME_URL}>
        <Readiness />
        <ErrorBoundary onError={(error) => errors.push(error)}>
          <NeedsDefaultAgent />
        </ErrorBoundary>
      </CopilotKitProvider>,
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    await act(async () => {
      answerInfo(infoResponse(INFO_WITHOUT_DEFAULT_AGENT));
    });

    await waitFor(() =>
      expect(getByTestId("readiness").textContent).toBe("true"),
    );
    expect(errors.map((error) => error.message)).toEqual([
      expect.stringContaining("Agent 'default' not found after runtime sync"),
    ]);
  });

  it("is not ready after /info fails, and reconnect() connects again", async () => {
    // Every request fails: the auto transport tries a second route first.
    fetchMock.mockImplementation(async () => {
      throw new TypeError("Failed to fetch");
    });
    const { result } = renderHook(() => useRuntimeConnection(), {
      wrapper: withRuntime,
    });
    await waitFor(() =>
      expect(result.current.status).toBe(
        CopilotKitCoreRuntimeConnectionStatus.Error,
      ),
    );
    expect(result.current.isReady).toBe(false);
    const callsWhileDown = fetchMock.mock.calls.length;

    fetchMock.mockImplementation(async () =>
      infoResponse(INFO_WITHOUT_DEFAULT_AGENT),
    );
    await act(async () => {
      await result.current.reconnect();
    });

    expect(fetchMock.mock.calls.length).toBeGreaterThan(callsWhileDown);
    expect(result.current.status).toBe(
      CopilotKitCoreRuntimeConnectionStatus.Connected,
    );
    expect(result.current.isReady).toBe(true);
  });

  it("is ready without a runtime url: there is no runtime to wait for", () => {
    const { result } = renderHook(() => useRuntimeConnection(), {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <CopilotKitProvider>{children}</CopilotKitProvider>
      ),
    });

    expect(result.current.status).toBe(
      CopilotKitCoreRuntimeConnectionStatus.Disconnected,
    );
    expect(result.current.isReady).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps the same reconnect function between renders", async () => {
    const { result, rerender } = renderHook(() => useRuntimeConnection(), {
      wrapper: withRuntime,
    });
    const first = result.current.reconnect;
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await act(async () => {
      answerInfo(infoResponse(INFO_WITHOUT_DEFAULT_AGENT));
    });
    await waitFor(() => expect(result.current.isReady).toBe(true));
    rerender();

    expect(result.current.reconnect).toBe(first);
  });

  it("throws outside a CopilotKitProvider", () => {
    expect(() => renderHook(() => useRuntimeConnection())).toThrow(
      "useCopilotKit must be used within CopilotKitProvider",
    );
  });
});
