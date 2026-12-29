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
  await vi.waitFor(() => expect(renderer.binds).toHaveLength(1), {
    interval: 1,
  });
  return { app, renderer, container, hooks: renderer.binds[0]!.hooks! };
}

describe("McpAppHost", () => {
  afterEach(() => vi.restoreAllMocks());

  it("distinguishes replacing from revoking SDK callbacks on otherwise identical options", () => {
    const download = () => Promise.resolve({ isError: false });
    const key = sessionOptionsKey({ handlers: { ondownloadfile: download } });
    expect(sessionOptionsKey({ handlers: { ondownloadfile: download } })).toBe(
      key,
    );
    expect(
      sessionOptionsKey({
        handlers: { ondownloadfile: () => Promise.resolve({ isError: false }) },
      }),
    ).toBe(key);
    expect(sessionOptionsKey({ handlers: {} })).not.toBe(key);
  });

  it("creates the iframe in the container and binds a session to it", async () => {
    const { container, renderer } = await bound();
    const iframe = container.querySelector("iframe")!;
    expect(iframe.getAttribute("data-testid")).toBe("mcp-app-iframe");
    expect(renderer.binds[0]!.iframe).toBe(iframe);
    expect(renderer.sessions[0]!.syncContent).toHaveBeenCalledOnce();
  });

  it("publishes resource changes until unsubscribed and retires a view on request", async () => {
    const { app, renderer, hooks, container } = await bound();
    const changed = vi.fn();
    const unsubscribe = app.subscribe(changed);
    const iframe = renderer.binds[0]!.iframe;
    expect(iframe.style.cssText).toContain("width: 100%");
    expect(iframe.style.backgroundColor).toBe("transparent");
    expect(iframe.style.display).toBe("block");
    expect(app.getState().loading).toBe(true);
    hooks.onInitialized!();
    expect(iframe.getAttribute("data-mcp-app-initialized")).toBe("true");
    hooks.onResource!({ uri: "ui://app" });
    expect(app.getState().prefersBorder).toBe(false);
    expect(changed).toHaveBeenCalledOnce();
    unsubscribe();
    hooks.onRequestTeardown!();
    expect(changed).toHaveBeenCalledOnce();
    expect(container.children.length).toBe(0);
    expect(app.getState()).toMatchObject({
      loading: false,
      displayMode: "inline",
      error: null,
    });
    expect(renderer.sessions[0]!.teardown).toHaveBeenCalledOnce();
  });

  it("rebinds for a new message, agent or container and ignores stale callbacks", async () => {
    const { app, renderer, hooks, container } = await bound();
    const old = renderer.binds[0]!.iframe;
    app.setMessageId("next");
    await vi.waitFor(() => expect(renderer.binds[1]?.messageId).toBe("next"), {
      interval: 1,
    });
    const next = new HttpAgent({ url: "http://localhost/new" });
    app.setAgent(next);
    await vi.waitFor(() => expect(renderer.binds[2]?.getAgent()).toBe(next), {
      interval: 1,
    });
    const other = document.createElement("div");
    app.setContainer(other);
    const updated = { ...content(), toolInput: { id: 7 } };
    app.setContent(updated);
    await vi.waitFor(() => expect(renderer.binds).toHaveLength(4), {
      interval: 1,
    });
    expect(renderer.binds[3]!.getContent()).toEqual(updated);
    expect(renderer.sessions[3]!.syncContent).toHaveBeenCalledExactlyOnceWith(
      updated,
    );
    expect(container.children.length).toBe(0);
    expect(other.children.length).toBe(1);
    const state = app.getState();
    hooks.onInitialized!();
    hooks.onResource!({
      uri: "ui://app",
      _meta: { ui: { prefersBorder: true } },
    });
    hooks.onContentError!(new Error("stale"));
    hooks.onError!(new Error("stale"));
    hooks.onDisplayModeChange!("fullscreen");
    hooks.onSizeChanged!({ height: 400 });
    hooks.onRequestTeardown!();
    expect(app.getState()).toBe(state);
    expect(old.hasAttribute("data-mcp-app-initialized")).toBe(false);
    expect(other.children.length).toBe(1);
    app.destroy();
    app.setContainer(other);
    await vi.waitFor(() => expect(renderer.binds).toHaveLength(5), {
      interval: 1,
    });
    app.setContainer(null);
    expect(other.children.length).toBe(0);
  });

  it("ignores invalid dimensions and restores the last finite inline size", async () => {
    const { app, hooks, renderer } = await bound();
    const iframe = renderer.binds[0]!.iframe;
    hooks.onDisplayModeChange!("fullscreen");
    expect(iframe.style.minWidth).toBe("100%");
    hooks.onDisplayModeChange!("inline");
    expect(iframe.style.minWidth).toBe("");
    expect(iframe.style.height).toBe("100px");
    hooks.onSizeChanged!({ width: 240, height: 80.2 });
    for (const height of [0, -1, NaN, Infinity]) {
      hooks.onSizeChanged!({ width: Infinity, height });
      expect(app.getState().size).toEqual({});
    }
    hooks.onDisplayModeChange!("fullscreen");
    hooks.onDisplayModeChange!("inline");
    expect(iframe.style.minWidth).toBe("min(240px, 100%)");
    expect(iframe.style.height).toBe("81px");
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

  it("keeps a live browsing context until the view acknowledges framework unmount", async () => {
    const { app, renderer, container } = await bound();
    document.body.append(container);
    const iframe = renderer.binds[0]!.iframe;
    let acknowledge!: () => void;
    const closing = new Promise<void>((resolve) => {
      acknowledge = resolve;
    });
    renderer.sessions[0]!.teardown.mockReturnValue(closing);
    const move = vi.fn((node: Node, before: Node | null) =>
      document.body.insertBefore(node, before),
    );
    const original = Object.getOwnPropertyDescriptor(
      document.body,
      "moveBefore",
    );
    Object.defineProperty(document.body, "moveBefore", {
      value: move,
      configurable: true,
    });
    try {
      app.destroy();
      container.remove();
      expect(move).toHaveBeenCalledExactlyOnceWith(iframe, null);
      expect(iframe.isConnected).toBe(true);
      expect(iframe.style.display).toBe("none");
      acknowledge();
      await closing;
      expect(iframe.isConnected).toBe(false);
    } finally {
      acknowledge();
      container.remove();
      if (original)
        Object.defineProperty(document.body, "moveBefore", original);
      else Reflect.deleteProperty(document.body, "moveBefore");
    }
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

  it("hides a failed view and lets it respond before clearing its source", async () => {
    const { renderer, hooks, container } = await bound({ scopeToWidget: true });
    const iframe = container.querySelector("iframe")!;
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    renderer.sessions[0]!.teardown.mockReturnValue(promise);
    iframe.srcdoc = "<p>widget</p>";
    hooks.onFollowUpError!(new Error("failed"));
    expect(iframe.style.display).toBe("none");
    expect(iframe.srcdoc).toBe("<p>widget</p>");
    resolve();
    await promise;
    expect(iframe.hasAttribute("srcdoc")).toBe(false);
    expect(iframe.parentNode).toBeNull();
  });

  it("blanks a widget-scoped app when a follow-up fails", async () => {
    const { app, renderer, hooks, container } = await bound({
      scopeToWidget: true,
    });
    const iframe = container.querySelector("iframe")!;
    hooks.onInitialized!();
    iframe.setAttribute("src", "about:blank");
    iframe.setAttribute("srcdoc", "<p>app</p>");
    hooks.onFollowUpError!(new Error("follow-up failed"));
    expect(app.getState().error).toBe("follow-up failed");
    expect(iframe.hasAttribute("src")).toBe(false);
    expect(iframe.hasAttribute("data-mcp-app-initialized")).toBe(false);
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
