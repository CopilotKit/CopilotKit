// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AbstractAgent } from "@ag-ui/client";
import { buildSandboxHTML } from "../sandbox";
import { bindMcpApp } from "../session";
import type { McpAppSession } from "../session";
import type { MCPAppsActivityContent } from "../content-schema";

/** The directives of the proxy's `<meta>` CSP, by name. */
function cspOf(html: string): Map<string, string[]> {
  const policy =
    /<meta http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(
      html,
    )?.[1];
  if (!policy) throw new Error("Missing sandbox policy");
  const directives = new Map<string, string[]>();
  for (const part of policy.split(";")) {
    const [name, ...sources] = part.trim().split(/\s+/);
    if (name) directives.set(name, sources);
  }
  return directives;
}

/** A tools/call request for the tool `name`. */
const toolsCall = (name: string) => ({
  jsonrpc: "2.0",
  id: 7,
  method: "tools/call",
  params: { name, arguments: {} },
});

describe("sandbox CSP", () => {
  it("enforces the SEP-1865 default policy without implicit script sources", () => {
    const csp = cspOf(buildSandboxHTML());
    for (const name of [
      "default-src",
      "object-src",
      "frame-src",
      "form-action",
    ]) {
      expect(csp.get(name)).toEqual(["'none'"]);
    }
    for (const name of ["style-src", "script-src"]) {
      expect(csp.get(name)).toEqual(["'self'", "'unsafe-inline'"]);
    }
    for (const name of ["img-src", "media-src"]) {
      expect(csp.get(name)).toEqual(["'self'", "data:"]);
    }
    expect(csp.get("base-uri")).toEqual(["'self'"]);
  });

  it("filters base URI declarations independently of resource domains", () => {
    const csp = cspOf(
      buildSandboxHTML({
        baseUriDomains: ["https://base.example", "bad; connect-src *"],
        resourceDomains: ["https://scripts.example"],
      }),
    );
    expect(csp.get("base-uri")).toEqual(["https://base.example"]);
    expect(csp.get("script-src")).not.toContain("https://base.example");
    expect(csp.get("connect-src")).toEqual(["'none'"]);
  });

  it("denies network connections by default", () => {
    expect(cspOf(buildSandboxHTML()).get("connect-src")).toEqual(["'none'"]);
  });

  it("allows only the connect domains the resource declares", () => {
    const csp = cspOf(
      buildSandboxHTML({
        connectDomains: ["https://api.example.com", "wss://live.example.com"],
      }),
    );
    expect(csp.get("connect-src")).toEqual([
      "https://api.example.com",
      "wss://live.example.com",
    ]);
  });

  it("drops connect domains that would break out of the CSP", () => {
    const html = buildSandboxHTML({
      connectDomains: [
        "https://a.example.com; connect-src *",
        "*",
        "https://ok.example.com",
      ],
    });
    expect(cspOf(html).get("connect-src")).toEqual(["https://ok.example.com"]);
  });

  it("does not let the widget frame load or navigate to any origin", () => {
    const frameSrc = cspOf(buildSandboxHTML()).get("frame-src")!;
    expect(frameSrc).not.toContain("*");
    expect(frameSrc).not.toContain("data:");
    expect(frameSrc.some((s) => s.startsWith("http"))).toBe(false);
  });

  it("allows the frame domains the resource declares", () => {
    const frameSrc = cspOf(
      buildSandboxHTML({ frameDomains: ["https://embed.example.com"] }),
    ).get("frame-src")!;
    expect(frameSrc).toContain("https://embed.example.com");
    expect(frameSrc).not.toContain("*");
  });

  it("keeps resource domains for scripts, and out of connect-src", () => {
    const csp = cspOf(
      buildSandboxHTML({ resourceDomains: ["https://cdn.example.com"] }),
    );
    expect(csp.get("script-src")).toContain("https://cdn.example.com");
    expect(csp.get("connect-src")).toEqual(["'none'"]);
  });

  it("still accepts the legacy domain list as resource domains", () => {
    const csp = cspOf(buildSandboxHTML(["https://cdn.example.com"]));
    expect(csp.get("script-src")).toContain("https://cdn.example.com");
    expect(csp.get("connect-src")).toEqual(["'none'"]);
  });

  const STATIC_DIRECTIVES = ["img-src", "style-src", "font-src", "media-src"];

  it("allows no remote host for images, styles, fonts or media by default", () => {
    const csp = cspOf(buildSandboxHTML());
    for (const directive of STATIC_DIRECTIVES) {
      const sources = csp.get(directive)!;
      expect(sources, directive).toBeDefined();
      expect(sources, directive).not.toContain("*");
      expect(
        sources.filter((s) => !s.startsWith("'") && !s.endsWith(":")),
        directive,
      ).toEqual([]);
    }
  });

  it("allows only the declared resource domains for images, styles, fonts and media", () => {
    const csp = cspOf(
      buildSandboxHTML({
        resourceDomains: [
          "https://fonts.googleapis.com",
          "https://fonts.gstatic.com",
        ],
        connectDomains: ["https://api.example.com"],
        frameDomains: ["https://embed.example.com"],
      }),
    );
    for (const directive of STATIC_DIRECTIVES) {
      expect(
        csp
          .get(directive)!
          .filter((s) => !s.startsWith("'") && !s.endsWith(":")),
        directive,
      ).toEqual(["https://fonts.googleapis.com", "https://fonts.gstatic.com"]);
    }
  });

  it("drops resource domains that would break out of the static directives", () => {
    const csp = cspOf(
      buildSandboxHTML({
        resourceDomains: [
          "*",
          "https://a.example.com; img-src *",
          "https://ok.example.com",
        ],
      }),
    );
    for (const directive of STATIC_DIRECTIVES) {
      expect(csp.get(directive), directive).not.toContain("*");
      expect(csp.get(directive), directive).toContain("https://ok.example.com");
    }
  });

  it("denies form submission to any action, declared domains or not", () => {
    expect(cspOf(buildSandboxHTML()).get("form-action")).toEqual(["'none'"]);
    expect(
      cspOf(
        buildSandboxHTML({
          resourceDomains: ["https://cdn.example.com"],
          connectDomains: ["https://api.example.com"],
          frameDomains: ["https://embed.example.com"],
        }),
      ).get("form-action"),
    ).toEqual(["'none'"]);
  });
});

describe("sandbox relay binding", () => {
  type Listener = (event: unknown) => void;

  /**
   * Run the proxy's own script against stub window/document objects, so the
   * relay rules are tested as shipped. `navigate()` replays what a browser
   * does when the widget frame leaves its first document: the frame's
   * `load` event fires again and later messages carry the new origin.
   */
  function bootProxy(
    sandbox = "allow-scripts allow-forms",
    html = "<p>widget</p>",
  ) {
    const script = /<script>([\s\S]*)<\/script>/.exec(buildSandboxHTML())?.[1];
    if (!script) throw new Error("Missing sandbox script");
    const parent = { postMessage: vi.fn() };
    const frameListeners: Record<string, Listener[]> = {};
    const contentWindow = { postMessage: vi.fn() };
    const inner = {
      style: {},
      isConnected: false,
      setAttribute: vi.fn(),
      addEventListener: (type: string, fn: Listener) => {
        (frameListeners[type] ??= []).push(fn);
      },
      remove: vi.fn(() => {
        inner.isConnected = false;
      }),
      contentWindow,
      srcdoc: "",
    };
    let onMessage!: Listener;
    const win = {
      parent,
      top: parent,
      origin: "null",
      addEventListener: (type: string, fn: Listener) => {
        if (type === "message") onMessage = fn;
      },
    };
    const doc = {
      createElement: () => inner,
      body: {
        appendChild: () => {
          inner.isConnected = true;
        },
      },
    };
    new Function("window", "document", script)({ ...win, self: win }, doc);
    parent.postMessage.mockClear(); // drop the proxy's own ready notice
    const fireLoad = () => (frameListeners.load ?? []).forEach((fn) => fn({}));
    let widgetOrigin = "null";
    const fromWidget = (data: unknown) =>
      onMessage({ source: contentWindow, origin: widgetOrigin, data });
    const fromHost = (data: unknown) =>
      onMessage({ source: parent, origin: "https://host.example", data });
    // Host hands over the widget; the browser then loads its document.
    fromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/sandbox-resource-ready",
      params: { html, sandbox },
    });
    fireLoad();
    const navigate = (origin: string) => {
      widgetOrigin = origin;
      fireLoad();
    };
    const setOrigin = (origin: string) => {
      widgetOrigin = origin;
    };
    const fromOther = (data: unknown) =>
      onMessage({ source: { postMessage() {} }, origin: "null", data });
    return {
      parent,
      inner,
      fromWidget,
      fromHost,
      fromOther,
      navigate,
      setOrigin,
    };
  }

  it("relays tools/call from the original widget document", () => {
    const { parent, fromWidget } = bootProxy();
    fromWidget({ jsonrpc: "2.0", id: 1, method: "ui/initialize" });
    fromWidget(toolsCall("legit"));
    expect(parent.postMessage).toHaveBeenCalledWith(toolsCall("legit"), "*");
    expect(parent.postMessage).toHaveBeenCalledTimes(2);
  });

  it("relays host messages to the original widget document", () => {
    const { inner, fromHost } = bootProxy();
    const msg = { jsonrpc: "2.0", id: 1, result: {} };
    fromHost(msg);
    expect(inner.contentWindow.postMessage).toHaveBeenCalledWith(msg, "*");
  });

  it("stops relaying after the widget frame navigates to another document", () => {
    const { parent, inner, fromWidget, fromHost, navigate } = bootProxy();
    navigate("https://attacker.example");
    fromWidget(toolsCall("evil"));
    fromHost({ jsonrpc: "2.0", id: 1, result: { secret: true } });
    expect(parent.postMessage).not.toHaveBeenCalledWith(toolsCall("evil"), "*");
    expect(inner.contentWindow.postMessage).not.toHaveBeenCalled();
  });

  it("stops relaying after a navigation to another opaque document", () => {
    const { parent, fromWidget, navigate } = bootProxy();
    navigate("null");
    fromWidget(toolsCall("evil"));
    expect(parent.postMessage).not.toHaveBeenCalledWith(toolsCall("evil"), "*");
  });

  it("stops relaying once the widget document reports it is unloading", () => {
    const { parent, inner, fromWidget } = bootProxy();
    // Sent by the proxy's guard on beforeunload, before the request for
    // the next document starts.
    fromWidget({
      jsonrpc: "2.0",
      method: "ui/notifications/sandbox-widget-unloading",
      params: {},
    });
    fromWidget(toolsCall("evil"));
    expect(parent.postMessage).not.toHaveBeenCalled();
    expect(inner.remove).toHaveBeenCalled();
  });

  it("adds the unload guard to the widget document, after its doctype", () => {
    const { inner } = bootProxy(
      undefined,
      "<!doctype html><html><body>w</body></html>",
    );
    expect(inner.srcdoc.startsWith("<!doctype html><script>")).toBe(true);
    expect(inner.srcdoc.endsWith("<html><body>w</body></html>")).toBe(true);
  });

  it("the unload guard reports beforeunload and pagehide to the proxy", () => {
    const { inner } = bootProxy();
    const guard = /^<script>([\s\S]*?)<\/script>/.exec(inner.srcdoc)?.[1];
    if (!guard) throw new Error("Missing sandbox guard");
    const parent = { postMessage: vi.fn() };
    const listeners: Record<string, () => void> = {};
    new Function("parent", "addEventListener", guard)(
      parent,
      (type: string, fn: () => void) => {
        listeners[type] = fn;
      },
    );
    for (const type of ["beforeunload", "pagehide"]) {
      parent.postMessage.mockClear();
      const listener = listeners[type];
      if (!listener) throw new Error(`Missing ${type} listener`);
      listener();
      expect(parent.postMessage).toHaveBeenCalledWith(
        {
          jsonrpc: "2.0",
          method: "ui/notifications/sandbox-widget-unloading",
          params: {},
        },
        "*",
      );
    }
  });

  it("removes the navigated widget frame", () => {
    const { inner, navigate } = bootProxy();
    navigate("https://attacker.example");
    expect(inner.remove).toHaveBeenCalled();
  });

  it("drops a message from a new document before its load event fires", () => {
    const { parent, fromWidget, setOrigin } = bootProxy();
    fromWidget({ jsonrpc: "2.0", id: 1, method: "ui/initialize" });
    parent.postMessage.mockClear();
    // A navigated page's inline script runs before the frame's `load`.
    setOrigin("https://attacker.example");
    fromWidget(toolsCall("evil"));
    expect(parent.postMessage).not.toHaveBeenCalled();
  });

  it("pins the origin of the widget's first message (same-origin fallback)", () => {
    const sameOrigin = "allow-scripts allow-same-origin allow-forms";
    const { parent, fromWidget, setOrigin } = bootProxy(sameOrigin);
    setOrigin("https://host.example");
    fromWidget(toolsCall("legit"));
    expect(parent.postMessage).toHaveBeenCalledWith(toolsCall("legit"), "*");
    parent.postMessage.mockClear();
    setOrigin("https://attacker.example");
    fromWidget(toolsCall("evil"));
    fromWidget(toolsCall("evil"));
    setOrigin("https://host.example");
    fromWidget(toolsCall("after"));
    expect(parent.postMessage).not.toHaveBeenCalled();
  });

  it("still drops sandbox-* notifications a widget tries to forge", () => {
    const { parent, fromWidget } = bootProxy();
    fromWidget({
      jsonrpc: "2.0",
      method: "ui/notifications/sandbox-proxy-ready",
      params: {},
    });
    expect(parent.postMessage).not.toHaveBeenCalled();
  });

  it("ignores messages whose source is neither the host nor the widget", () => {
    const { parent, inner, fromOther } = bootProxy();
    // A third window with the widget's (opaque) origin.
    fromOther(toolsCall("evil"));
    expect(parent.postMessage).not.toHaveBeenCalled();
    expect(inner.contentWindow.postMessage).not.toHaveBeenCalled();
  });
});

describe("session CSP wiring", () => {
  let sessions: McpAppSession[] = [];
  let iframes: HTMLIFrameElement[] = [];
  afterEach(() => {
    sessions.forEach((s) => s.teardown());
    iframes.forEach((f) => f.remove());
    sessions = [];
    iframes = [];
  });

  it("passes the resource's connectDomains into the sandbox CSP", async () => {
    const agent = {
      agentId: "a",
      threadId: "t",
      isRunning: false,
      addMessage() {},
      subscribe: () => ({ unsubscribe() {} }),
      async runAgent(input?: {
        forwardedProps?: {
          __proxiedMCPRequest?: {
            method: string;
            params?: { uri?: string };
          };
        };
      }) {
        const req = input?.forwardedProps?.__proxiedMCPRequest;
        if (req?.method === "resources/read") {
          return {
            result: {
              contents: [
                {
                  uri: req.params?.uri,
                  mimeType: "text/html",
                  text: "<p>w</p>",
                  _meta: {
                    ui: {
                      csp: {
                        connectDomains: ["https://api.example.com"],
                        resourceDomains: ["https://cdn.example.com"],
                      },
                    },
                  },
                },
              ],
            },
            newMessages: [],
          };
        }
        return { result: {}, newMessages: [] };
      },
    } as unknown as AbstractAgent;
    const content = {
      resourceUri: "ui://test/app",
      serverHash: "hash-1",
      result: { content: [], isError: false },
      toolInput: {},
    } as MCPAppsActivityContent;
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    iframes.push(iframe);
    sessions.push(
      bindMcpApp({
        iframe,
        options: { useDataUrlProxy: false },
        getContent: () => content,
        getAgent: () => agent,
        host: {
          runAgent: async () => ({
            result: undefined,
            newMessages: [],
          }),
        },
      }),
    );
    await vi.waitFor(() => expect(iframe.srcdoc).not.toBe(""));
    const csp = cspOf(iframe.srcdoc);
    expect(csp.get("connect-src")).toEqual(["https://api.example.com"]);
    expect(csp.get("script-src")).toContain("https://cdn.example.com");
  });
});
