// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpAgent } from "@ag-ui/client";
import { McpAppHost, sessionOptionsKey } from "../host";
import type { McpAppsRendererModule } from "../host";
import type { BindMcpAppOptions, McpAppSession } from "../session";
import type { MCPAppsActivityContent } from "../content-schema";
import type { ɵMcpFollowUpHost } from "../follow-up";

/**
 * A stand-in for the bridge: records each bind and lets the test drive the
 * session hooks. The real session has its own e2e tests.
 */
function fakeRenderer() {
  const binds: BindMcpAppOptions[] = [];
  const sessions: {
    teardown: ReturnType<typeof vi.fn>;
    syncContent: ReturnType<typeof vi.fn>;
    setDisplayMode: ReturnType<typeof vi.fn>;
  }[] = [];
  const renderer: McpAppsRendererModule = {
    bindMcpApp(options) {
      binds.push(options);
      const session = {
        sendToolInputPartial: vi.fn(),
        sendToolCancelled: vi.fn(),
        sendToolInput: vi.fn(),
        sendToolResult: vi.fn(),
        syncContent: vi.fn(),
        setDisplayMode: vi.fn(),
        getDisplayMode: () => "inline" as const,
        teardown: vi.fn(),
      } satisfies McpAppSession;
      sessions.push(session);
      return session;
    },
  };
  return { renderer, binds, sessions };
}

const content = (resourceUri = "ui://app"): MCPAppsActivityContent => ({
  resourceUri,
  serverHash: "hash",
  result: { content: [] },
});

const coreHost: ɵMcpFollowUpHost = {
  runAgent: async () => ({ result: undefined, newMessages: [] }),
};

async function bound(options: { scopeToWidget?: boolean } = {}) {
  const renderer = fakeRenderer();
  const app = new McpAppHost({
    host: coreHost,
    importRenderer: async () => renderer.renderer,
    iframeAttributes: { "data-testid": "mcp-app-iframe" },
    ...options,
  });
  const container = document.createElement("div");
  app.setContent(content());
  app.setAgent(new HttpAgent({ url: "http://localhost" }));
  app.setContainer(container);
  await vi.waitFor(() => expect(renderer.binds).toHaveLength(1));
  return { app, renderer, container, hooks: renderer.binds[0]!.hooks! };
}

describe("McpAppHost", () => {
  afterEach(() => vi.restoreAllMocks());

  it("recognizes replaced and revoked SDK callbacks on otherwise identical options", () => {
    const download = () => Promise.resolve({ isError: false });
    const key = sessionOptionsKey({ handlers: { ondownloadfile: download } });
    expect(sessionOptionsKey({ handlers: { ondownloadfile: download } })).toBe(
      key,
    );
    expect(
      sessionOptionsKey({
        handlers: { ondownloadfile: () => Promise.resolve({ isError: false }) },
      }),
    ).not.toBe(key);
    expect(sessionOptionsKey({ handlers: {} })).not.toBe(key);
  });

  it("creates the iframe in the container and binds a session to it", async () => {
    const { container, renderer } = await bound();
    const iframe = container.querySelector("iframe")!;
    expect(iframe.getAttribute("data-testid")).toBe("mcp-app-iframe");
    expect(renderer.binds[0]!.iframe).toBe(iframe);
    expect(renderer.sessions[0]!.syncContent).toHaveBeenCalledOnce();
  });

  it("stops loading and reads prefersBorder when the resource arrives", async () => {
    const { app, hooks } = await bound();
    expect(app.getState().loading).toBe(true);
    hooks.onResource!({
      uri: "ui://app",
      _meta: { ui: { prefersBorder: true } },
    });
    expect(app.getState()).toMatchObject({
      loading: false,
      prefersBorder: true,
    });
  });

  it("keeps a retiring view hidden until teardown, without removing its replacement", async () => {
    const { app, renderer, container, hooks } = await bound();
    const first = renderer.binds[0]!.iframe;
    let acknowledge!: () => void;
    const closing = new Promise<void>((resolve) => {
      acknowledge = resolve;
    });
    renderer.sessions[0]!.teardown.mockReturnValue(closing);
    app.setContent(content("ui://replacement"));
    expect(first.style.display).toBe("none");
    expect(first.hasAttribute("data-testid")).toBe(false);
    await vi.waitFor(() => expect(renderer.binds).toHaveLength(2));
    hooks.onRequestTeardown?.();
    expect(container.querySelectorAll("iframe")).toHaveLength(2);
    acknowledge();
    await closing;
    expect([...container.querySelectorAll("iframe")]).toEqual([
      renderer.binds[1]!.iframe,
    ]);
  });

  it("sizes the iframe, capping the height at 5000px", async () => {
    const { app, hooks, container } = await bound();
    hooks.onSizeChanged!({ width: 320, height: 9000.2 });
    const iframe = container.querySelector("iframe")!;
    expect(iframe.style.height).toBe("5000px");
    expect(iframe.style.minWidth).toBe("min(320px, 100%)");
    expect(app.getState().size).toEqual({ width: 320, height: 5000 });
  });

  it("ignores a size that is not a positive number", async () => {
    const { hooks, container } = await bound();
    hooks.onSizeChanged!({ height: -1 });
    expect(container.querySelector("iframe")!.style.height).toBe("100px");
  });

  it("fills the surface in fullscreen and restores the inline size on exit", async () => {
    const { app, hooks, container } = await bound();
    const iframe = container.querySelector("iframe")!;
    hooks.onSizeChanged!({ height: 300 });

    hooks.onDisplayModeChange!("fullscreen");
    expect(app.getState().displayMode).toBe("fullscreen");
    expect(iframe.style.height).toBe("100%");
    expect(document.body.style.overflow).toBe("hidden");

    // A size reported while fullscreen describes the fullscreen layout.
    hooks.onSizeChanged!({ height: 900 });
    expect(iframe.style.height).toBe("100%");

    hooks.onDisplayModeChange!("inline");
    expect(app.getState().displayMode).toBe("inline");
    expect(iframe.style.height).toBe("300px");
    expect(document.body.style.overflow).toBe("");
  });

  it("releases the fullscreen scroll lock on destroy", async () => {
    const { app, hooks } = await bound();
    hooks.onDisplayModeChange!("fullscreen");
    expect(document.body.style.overflow).toBe("hidden");
    app.destroy();
    expect(document.body.style.overflow).toBe("");
  });

  it("routes a host display-mode change through the session", async () => {
    const { app, renderer } = await bound();
    app.setDisplayMode("inline");
    expect(renderer.sessions[0]!.setDisplayMode).toHaveBeenCalledWith(
      "inline",
      undefined,
    );
  });

  it("shows and clears content errors", async () => {
    const { app, hooks } = await bound();
    hooks.onContentError!(new Error("bad content"));
    expect(app.getState().contentError).toBe("bad content");
    hooks.onContentError!(null);
    expect(app.getState().contentError).toBeNull();
  });

  it("feeds new tool results to the session without rebinding", async () => {
    const { app, renderer } = await bound();
    app.setContent({
      ...content(),
      result: { content: [{ type: "text", text: "x" }] },
    });
    expect(renderer.binds).toHaveLength(1);
    expect(renderer.sessions[0]!.syncContent).toHaveBeenCalledTimes(2);
  });

  it("binds again with a new iframe when the widget identity changes", async () => {
    const { app, renderer, container } = await bound();
    app.setContent(content("ui://other"));
    await vi.waitFor(() => expect(renderer.binds).toHaveLength(2));
    expect(renderer.sessions[0]!.teardown).toHaveBeenCalled();
    expect(container.querySelectorAll("iframe")).toHaveLength(1);
  });

  it("reports a missing agent", () => {
    const app = new McpAppHost({
      host: coreHost,
      importRenderer: async () => fakeRenderer().renderer,
    });
    app.setContent(content());
    app.setContainer(document.createElement("div"));
    expect(app.getState()).toMatchObject({
      loading: false,
      error: "No agent available to fetch resource",
    });
  });

  it("names the core entry point when the bridge cannot load", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const app = new McpAppHost({
      host: coreHost,
      importRenderer: () => Promise.reject(new Error("Cannot find module")),
    });
    app.setContent(content());
    app.setAgent(new HttpAgent({ url: "http://localhost" }));
    app.setContainer(document.createElement("div"));
    await vi.waitFor(() =>
      expect(app.getState().error).toContain("@copilotkit/core/mcp-apps"),
    );
  });

  it("scopes the session to the widget when asked", async () => {
    const { renderer } = await bound({ scopeToWidget: true });
    expect(renderer.binds[0]).toMatchObject({
      cancelFollowUpsOnTeardown: true,
      requireExactResourceUri: true,
      cancelRunningWaitOnTeardown: true,
    });
  });

  it("blanks a widget-scoped app when a follow-up fails", async () => {
    const { app, renderer, hooks, container } = await bound({
      scopeToWidget: true,
    });
    const iframe = container.querySelector("iframe")!;
    iframe.setAttribute("srcdoc", "<p>app</p>");
    hooks.onFollowUpError!(new Error("follow-up failed"));
    expect(app.getState().error).toBe("follow-up failed");
    expect(iframe.hasAttribute("srcdoc")).toBe(false);
    expect(renderer.sessions[0]!.teardown).toHaveBeenCalled();
  });

  it("removes the iframe and tears the session down on destroy", async () => {
    const { app, renderer, container } = await bound();
    app.destroy();
    expect(container.querySelector("iframe")).toBeNull();
    expect(renderer.sessions[0]!.teardown).toHaveBeenCalled();
  });
});
