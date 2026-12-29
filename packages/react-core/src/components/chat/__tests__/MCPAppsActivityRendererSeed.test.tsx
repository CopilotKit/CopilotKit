/**
 * Adapter-level regression test for the external-activity seed.
 *
 * The session is self-driving: given a `messageId`, it subscribes to the agent's
 * message store, finds that activity, and pushes its tool input/result to the
 * widget itself. But the store is authoritative only for activities that live in
 * it. A host can render an activity from an EXTERNAL message list (e.g.
 * CopilotChatView's `messages` prop) that is absent from `agent.messages`; the
 * subscription then finds nothing, so the adapter must feed the widget itself.
 *
 * The bug this guards (MCPAppsActivityRenderer.tsx): the content-forwarding
 * effect runs once at mount, BEFORE the asynchronous `import()` of the bridge
 * has set `sessionRef.current`, so it no-ops. With unchanged props it never
 * re-runs. Without an explicit post-bind seed, an external activity would never
 * receive its initial tool input/result. The adapter seeds the widget via
 * `session.syncContent(contentRef.current)` immediately after binding.
 *
 * Unlike the sibling *.e2e.test.tsx files, this one mocks the bridge package so
 * it can observe the adapter's wiring directly: the jsdom sandbox iframe (data URL)
 * never initializes, so a real bridge could not confirm delivery here anyway.
 */
import type { BindMcpAppOptions } from "@copilotkit/core/mcp-apps";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { vi } from "vitest";
import React from "react";
import { CopilotKitProvider } from "../../../providers/CopilotKitProvider";
import { CopilotChatConfigurationProvider } from "../../../providers/CopilotChatConfigurationProvider";
import { MockStepwiseAgent } from "../../../__tests__/utils/test-helpers";
import {
  MCPAppsActivityRenderer,
  MCPAppsActivityType,
} from "../../../components/MCPAppsActivityRenderer";
import type { MCPAppsActivityContent } from "../../../components/MCPAppsActivityRenderer";

// Capture the bindMcpApp options and the returned session's calls. Hoisted so
// the vi.mock factory (which is itself hoisted above imports) can reference them.
const { bindMcpAppSpy, sessionSpy } = vi.hoisted(() => {
  const session = {
    sendToolInput: vi.fn(),
    sendToolResult: vi.fn(),
    syncContent: vi.fn(),
    teardown: vi.fn(),
    setDisplayMode: vi.fn(),
  };
  const bind = vi.fn((_opts: BindMcpAppOptions) => session);
  return { bindMcpAppSpy: bind, sessionSpy: session };
});

// Mock only the bridge entry. The adapter re-exports the activity surface from
// the separate `/activity` entry (kept real) and loads the bridge lazily via
// `import("@copilotkit/core/mcp-apps")` (intercepted here).
vi.mock("@copilotkit/core/mcp-apps", () => ({
  bindMcpApp: bindMcpAppSpy,
}));

const EXTERNAL_TOOL_INPUT = { city: "Paris", days: 3 };
const EXTERNAL_RESULT = {
  content: [{ type: "text", text: "Forecast: sunny" }],
  isError: false,
};

function externalActivityContent(): MCPAppsActivityContent {
  return {
    resourceUri: "ui://external-server/weather",
    serverHash: "external-hash",
    toolInput: EXTERNAL_TOOL_INPUT,
    result: EXTERNAL_RESULT,
  } as MCPAppsActivityContent;
}

/** The adapter inside the provider that supplies the host and the options. */
function adapterTree(
  content: MCPAppsActivityContent,
  agent: MockStepwiseAgent,
  mcpApps?: Record<string, unknown>,
  overrides?: { allowSameOriginFallback?: boolean; modelContext?: boolean },
) {
  const agentId = "external-agent";
  agent.agentId = agentId;
  return (
    <CopilotKitProvider
      agents__unsafe_dev_only={{ [agentId]: agent }}
      mcpApps={mcpApps}
    >
      <CopilotChatConfigurationProvider agentId={agentId} threadId="t1">
        <MCPAppsActivityRenderer
          activityType={MCPAppsActivityType}
          content={content}
          message={{ id: "external-activity-1" }}
          agent={agent}
          {...overrides}
        />
      </CopilotChatConfigurationProvider>
    </CopilotKitProvider>
  );
}

/** Render the adapter directly, inside the provider that supplies the host. */
function renderAdapter(
  content: MCPAppsActivityContent,
  agent: MockStepwiseAgent,
  mcpApps?: Record<string, unknown>,
) {
  return render(adapterTree(content, agent, mcpApps));
}

describe("MCPAppsActivityRenderer external-activity seed", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("retires the connected iframe before React removes its dialog", async () => {
    const { unmount } = renderAdapter(
      externalActivityContent(),
      new MockStepwiseAgent(),
    );
    await waitFor(() => expect(bindMcpAppSpy).toHaveBeenCalledOnce(), {
      interval: 2,
    });
    const { iframe } = bindMcpAppSpy.mock.calls[0]![0];
    const connected: boolean[] = [];
    sessionSpy.teardown.mockImplementationOnce(() => {
      connected.push(iframe.isConnected);
    });
    unmount();
    expect(connected).toEqual([true]);
    expect(iframe.isConnected).toBe(false);
  });

  it("merges component overrides without dropping the remaining provider options", async () => {
    const agent = new MockStepwiseAgent();
    const provider = {
      hostContext: { theme: "dark" },
      modelContext: true,
      allowSameOriginFallback: false,
    };
    const tree = (overrides: {
      modelContext?: boolean;
      allowSameOriginFallback?: boolean;
    }) => adapterTree(externalActivityContent(), agent, provider, overrides);
    const { rerender } = render(tree({ modelContext: false }));
    await waitFor(
      () =>
        expect(bindMcpAppSpy.mock.calls[0]?.[0].options).toEqual({
          ...provider,
          modelContext: false,
        }),
      { interval: 2 },
    );
    rerender(tree({ allowSameOriginFallback: true }));
    await waitFor(
      () =>
        expect(bindMcpAppSpy.mock.calls[1]?.[0].options).toEqual({
          ...provider,
          allowSameOriginFallback: true,
        }),
      { interval: 2 },
    );
  });

  it("reflects the host surface, focus and errors on the same mounted dialog", async () => {
    const { container, getByRole, getByText, queryByText } = renderAdapter(
      externalActivityContent(),
      new MockStepwiseAgent(),
    );
    await waitFor(() => expect(bindMcpAppSpy).toHaveBeenCalledOnce(), {
      interval: 2,
    });
    const { iframe, hooks } = bindMcpAppSpy.mock.calls[0]![0];
    const dialog = container.querySelector("dialog")!;
    expect(dialog.getAttribute("aria-label")).toBe(
      "Interactive MCP application",
    );
    expect(dialog.getAttribute("role")).toBe("group");
    // The native dialog's default maximum size can clip a large inline app.
    expect(dialog.style).toMatchObject({
      display: "block",
      position: "static",
      width: "100%",
      height: "auto",
      minHeight: "100px",
      maxWidth: "none",
      maxHeight: "none",
      overflow: "hidden",
      background: "transparent",
      color: "inherit",
    });
    expect(getByText("Loading...").style.padding).toBe("1rem");
    act(() => {
      hooks!.onResource!({
        uri: "ui://external-server/weather",
        _meta: { ui: { prefersBorder: true } },
      });
      hooks!.onSizeChanged!({ height: 220 });
      hooks!.onContentError!(new Error("invalid result"));
    });
    expect(queryByText("Loading...")).toBeNull();
    expect(getByText("Error: invalid result").style.color).toBe("red");
    expect(dialog.style.height).toBe("220px");
    expect(dialog.style.borderRadius).toBe("8px");
    expect(dialog.style.borderStyle).toBe("solid");
    expect(dialog.style.backgroundColor).toBe("rgb(249, 249, 249)");
    act(() => {
      hooks!.onContentError!(null);
      hooks!.onDisplayModeChange!("fullscreen");
    });
    expect(queryByText("Error: invalid result")).toBeNull();
    expect(dialog.getAttribute("aria-label")).toBe(
      "Interactive MCP application, fullscreen",
    );
    expect(getByRole("dialog")).toBe(dialog);
    const exit = dialog.querySelector("button")!;
    expect(document.activeElement).toBe(exit);
    expect(exit.getAttribute("aria-label")).toBe("Exit fullscreen");
    expect(exit.type).toBe("button");
    expect(exit.textContent).toBe("×");
    expect(exit.style).toMatchObject({
      position: "absolute",
      width: "32px",
      height: "32px",
      top: "8px",
      right: "8px",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      cursor: "pointer",
    });
    fireEvent.click(exit);
    expect(sessionSpy.setDisplayMode).toHaveBeenCalledExactlyOnceWith(
      "inline",
      undefined,
    );
    const cancel = new Event("cancel", { cancelable: true });
    fireEvent(dialog, cancel);
    expect(cancel.defaultPrevented).toBe(true);
    expect(sessionSpy.setDisplayMode).toHaveBeenCalledTimes(2);
    act(() => hooks!.onDisplayModeChange!("inline"));
    expect(dialog.querySelector("button")).toBeNull();
    expect(dialog.querySelector("iframe")).toBe(iframe);
  });

  it("passes the activity messageId to the bridge for self-subscription", async () => {
    const agent = new MockStepwiseAgent();
    renderAdapter(externalActivityContent(), agent);

    await waitFor(() => expect(bindMcpAppSpy).toHaveBeenCalledTimes(1));
    const opts = bindMcpAppSpy.mock.calls[0]![0];
    expect(opts.messageId).toBe("external-activity-1");
  });

  it("seeds the widget with the initial tool input/result right after binding, even when props never change", async () => {
    // The agent's store is empty: this activity comes from an external message
    // list, so the session's subscription would find nothing. Props are set once
    // and never updated after mount, so the content-forwarding effect only ever
    // fires at mount, before the async import resolves sessionRef.current.
    const agent = new MockStepwiseAgent();
    expect(agent.messages).toHaveLength(0);

    renderAdapter(externalActivityContent(), agent);

    // The sole delivery path under these conditions is the post-bind seed. If it
    // is removed, syncContent is never called (mount effect no-ops, then never
    // re-runs), and this assertion fails.
    await waitFor(() => expect(sessionSpy.syncContent).toHaveBeenCalled());
    expect(sessionSpy.syncContent).toHaveBeenCalledWith(
      expect.objectContaining({
        toolInput: EXTERNAL_TOOL_INPUT,
        result: EXTERNAL_RESULT,
      }),
    );
  });

  it("hands the host's mcpApps options to the bridge and rebinds on their content, not their identity", async () => {
    const agent = new MockStepwiseAgent();
    const content = externalActivityContent();
    const inlineOnly = () => ({
      hostContext: { availableDisplayModes: ["inline"] },
    });
    const { rerender } = renderAdapter(content, agent, inlineOnly());

    await waitFor(() => expect(bindMcpAppSpy).toHaveBeenCalledTimes(1));
    expect(bindMcpAppSpy.mock.calls[0]![0].options).toEqual(inlineOnly());

    // A parent re-render with the options written inline in JSX: a new object
    // with the same content must not rebind (that would reload the widget).
    rerender(adapterTree(content, agent, inlineOnly()));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(bindMcpAppSpy).toHaveBeenCalledTimes(1);

    // Different content does rebind, with the new options.
    rerender(
      adapterTree(content, agent, {
        hostContext: { availableDisplayModes: ["inline", "fullscreen"] },
      }),
    );
    await waitFor(() => expect(bindMcpAppSpy).toHaveBeenCalledTimes(2));
    const rebound = bindMcpAppSpy.mock.calls[1]![0];
    expect(rebound.options).toEqual({
      hostContext: { availableDisplayModes: ["inline", "fullscreen"] },
    });
    // The exit callback must target the replacement host.
    act(() => rebound.hooks!.onDisplayModeChange!("fullscreen"));
    fireEvent.click(rebound.iframe.closest("dialog")!.querySelector("button")!);
    expect(sessionSpy.setDisplayMode).toHaveBeenCalledExactlyOnceWith(
      "inline",
      undefined,
    );
  });
});
