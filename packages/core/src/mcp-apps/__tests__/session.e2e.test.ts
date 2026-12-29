// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryTransport } from "@modelcontextprotocol/client";
import { App } from "@modelcontextprotocol/ext-apps";
import type { AbstractAgent } from "@ag-ui/client";
import { bindMcpApp } from "../session";
import {
  HOST_GESTURE_WINDOW_MS,
  ɵresetFullscreenGate,
} from "../fullscreen-gate";
import type { McpAppSession } from "../session";
import type { MCPAppsActivityContent } from "../content-schema";

// ---------------------------------------------------------------------------
// Minimal agent mock: only what bindMcpApp + the request queue touch.
// ---------------------------------------------------------------------------
function makeAgent(
  overrides?: Partial<Record<string, unknown>>,
  resourceUi?: Record<string, unknown>,
) {
  const addMessageCalls: Array<{ id: string; role: string; content: string }> =
    [];
  const runAgentCalls: Array<any> = [];
  const agent = {
    agentId: "test-agent",
    threadId: "thread-1",
    isRunning: false,
    addMessageCalls,
    runAgentCalls,
    addMessage(msg: { id: string; role: string; content: string }) {
      addMessageCalls.push(msg);
    },
    subscribe() {
      return { unsubscribe() {} };
    },
    async runAgent(input?: any) {
      runAgentCalls.push(input);
      const req = input?.forwardedProps?.__proxiedMCPRequest;
      if (req?.method === "resources/read") {
        return {
          result: {
            contents: [
              {
                uri: req.params?.uri,
                mimeType: "text/html",
                text: "<html><body>Widget</body></html>",
                _meta: { ui: resourceUi },
              },
            ],
          },
          newMessages: [],
        };
      }
      if (req?.method === "tools/call") {
        return {
          result: {
            content: [{ type: "text", text: "tool ok" }],
            isError: false,
          },
          newMessages: [],
        };
      }
      return { result: {}, newMessages: [] };
    },
    ...overrides,
  };
  return agent as unknown as AbstractAgent & {
    addMessageCalls: typeof addMessageCalls;
    runAgentCalls: typeof runAgentCalls;
  };
}

function makeContent(
  over?: Partial<MCPAppsActivityContent>,
): MCPAppsActivityContent {
  return {
    resourceUri: "ui://test/app",
    serverHash: "hash-123",
    result: { content: [], isError: false },
    toolInput: {},
    ...over,
  } as MCPAppsActivityContent;
}

/**
 * A message-store snapshot holding the activity the self-subscription tests bind
 * to (`messageId: "act-1"`).
 */
const storeWith = (content: unknown) => [
  { id: "act-1", role: "activity", activityType: "mcp-apps", content },
];

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

/** Dispatch a JSON-RPC message from the iframe (source = its contentWindow). */
function fromIframe(iframe: HTMLIFrameElement, data: unknown) {
  window.dispatchEvent(
    new MessageEvent("message", {
      data,
      source: iframe.contentWindow,
      origin: "",
    }),
  );
}

/** Capture messages the host posts back to the iframe. */
function captureOutgoing(iframe: HTMLIFrameElement) {
  const captured: any[] = [];
  const cw = iframe.contentWindow as Window;
  const orig = cw.postMessage.bind(cw);
  cw.postMessage = ((message: unknown, ...args: unknown[]) => {
    captured.push(message);
    return (orig as any)(message, ...args);
  }) as typeof cw.postMessage;
  return captured;
}

/** The sandbox-resource-ready notification the host sent to the proxy. */
const resourceReady = (captured: any[]) =>
  captured.find((m) => m?.method === "ui/notifications/sandbox-resource-ready");

let sessions: McpAppSession[] = [];
let iframes: HTMLIFrameElement[] = [];

function mount() {
  const iframe = document.createElement("iframe");
  document.body.appendChild(iframe);
  iframes.push(iframe);
  return iframe;
}

/**
 * Bind + wait for setup (resource fetch + connect) + simulate the sandbox proxy
 * ready handshake, mirroring the react-core MCP e2e harness.
 */
async function bindAndConnect(
  iframe: HTMLIFrameElement,
  agent: AbstractAgent,
  content = makeContent(),
  hooks?: Parameters<typeof bindMcpApp>[0]["hooks"],
  options?: Parameters<typeof bindMcpApp>[0]["options"],
) {
  const session = bindMcpApp({
    iframe,
    getContent: () => content,
    getAgent: () => agent,
    host: { runAgent: async () => ({ result: undefined, newMessages: [] }) },
    hooks,
    options,
  });
  sessions.push(session);
  await tick(60); // let fetchResource + bridge.connect settle
  const captured = captureOutgoing(iframe);
  // Same shape the real proxy sends (sandbox.ts); the bridge rejects a
  // notification without params.
  fromIframe(iframe, {
    jsonrpc: "2.0",
    method: "ui/notifications/sandbox-proxy-ready",
    params: {},
  });
  await tick(30);
  return { session, captured };
}

afterEach(() => {
  sessions.forEach((s) => s.teardown());
  sessions = [];
  iframes.forEach((f) => f.remove());
  iframes = [];
  vi.restoreAllMocks();
});

describe("bindMcpApp", () => {
  it("fetches the resource through the agent and loads the sandbox", async () => {
    const agent = makeAgent();
    const iframe = mount();
    await bindAndConnect(iframe, agent);

    const readCall = agent.runAgentCalls.find(
      (c) =>
        c?.forwardedProps?.__proxiedMCPRequest?.method === "resources/read",
    );
    expect(readCall).toBeDefined();
    expect(iframe.getAttribute("data-testid")).toBe("mcp-app-iframe");
    expect(iframe.src).toContain("sandbox-proxy-ready");
  });

  it("allows only an unfinished widget to read during an active turn", async () => {
    const content = makeContent();
    const read = vi.fn(async () => ({
      result: {
        contents: [{ uri: content.resourceUri, text: "<p>streaming</p>" }],
      },
      newMessages: [],
    }));
    const active = makeAgent({ isRunning: true, ɵrunMcpResourceRead: read });
    const ordinary = vi.spyOn(active, "runAgent");
    const pending = {
      resourceUri: content.resourceUri,
      serverHash: content.serverHash,
      toolState: "partial",
    } as const;
    const onResource = vi.fn();
    const bind = (
      agent: AbstractAgent,
      value: typeof pending | MCPAppsActivityContent,
    ) => {
      const session = bindMcpApp({
        iframe: mount(),
        getContent: () => value,
        getAgent: () => agent,
        host: {
          runAgent: async () => ({ result: undefined, newMessages: [] }),
        },
        hooks: { onResource },
      });
      sessions.push(session);
    };
    bind(active, content);
    bind(active, pending);
    const legacy = makeAgent({ isRunning: true });
    bind(legacy, pending);
    await vi.waitFor(
      () =>
        expect(onResource).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ text: "<p>streaming</p>" }),
        ),
      { interval: 2 },
    );
    expect(read).toHaveBeenCalledExactlyOnceWith({
      forwardedProps: {
        __proxiedMCPRequest: {
          method: "resources/read",
          params: { uri: content.resourceUri },
          serverHash: content.serverHash,
        },
      },
    });
    expect(ordinary).not.toHaveBeenCalled();
    expect(legacy.runAgentCalls).toEqual([]);
  });

  it("uses the isolated resource path when the agent provides one", async () => {
    const agent = makeAgent();
    const ordinaryRun = vi.spyOn(agent, "runAgent");
    const read = vi.fn(async (input: Parameters<typeof agent.runAgent>[0]) => ({
      result: {
        contents: [
          {
            uri: input?.forwardedProps?.__proxiedMCPRequest?.params?.uri,
            mimeType: "text/html",
            text: "<html>isolated</html>",
          },
        ],
      },
      newMessages: [],
    }));
    (
      agent as typeof agent & { ɵrunMcpResourceRead: typeof read }
    ).ɵrunMcpResourceRead = read;
    await bindAndConnect(mount(), agent);
    expect(read).toHaveBeenCalledOnce();
    expect(
      read.mock.calls[0]?.[0]?.forwardedProps?.__proxiedMCPRequest?.method,
    ).toBe("resources/read");
    expect(ordinaryRun).not.toHaveBeenCalled();
  });

  it("proxies tools/call through the agent and returns the result to the iframe", async () => {
    const agent = makeAgent();
    const iframe = mount();
    const { captured } = await bindAndConnect(iframe, agent);

    const id = "call-1";
    fromIframe(iframe, {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "do_thing", arguments: { a: 1 } },
    });
    await tick(40);

    const toolCall = agent.runAgentCalls.find(
      (c) => c?.forwardedProps?.__proxiedMCPRequest?.method === "tools/call",
    );
    expect(toolCall).toBeDefined();
    const response = captured.find((m) => m && m.id === id && "result" in m);
    expect(response?.result?.content?.[0]?.text).toBe("tool ok");
  });

  it("opens https links and blocks javascript: links (ui/open-link)", async () => {
    const agent = makeAgent();
    const iframe = mount();
    const { captured } = await bindAndConnect(iframe, agent);
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    fromIframe(iframe, {
      jsonrpc: "2.0",
      id: "ok",
      method: "ui/open-link",
      params: { url: "https://example.com" },
    });
    await tick(20);
    expect(openSpy).toHaveBeenCalledWith(
      "https://example.com",
      "_blank",
      "noopener,noreferrer",
    );

    openSpy.mockClear();
    fromIframe(iframe, {
      jsonrpc: "2.0",
      id: "bad",
      // eslint-disable-next-line no-script-url
      method: "ui/open-link",
      params: { url: "javascript:alert(1)" },
    });
    await tick(20);
    expect(openSpy).not.toHaveBeenCalled();
    const badResp = captured.find((m) => m && m.id === "bad" && "result" in m);
    expect(badResp?.result).toMatchObject({ isError: true });
  });

  it("connects an official SDK App and handles its tool, size and chat requests", async () => {
    const agent = makeAgent();
    const iframe = mount();
    const onSizeChanged = vi.fn();
    const { session } = await bindAndConnect(iframe, agent, makeContent(), {
      onSizeChanged,
    });

    // Relay the SDK's actual messages through the host iframe boundary in jsdom.
    const [view, relay] = InMemoryTransport.createLinkedPair();
    relay.onmessage = (message) => fromIframe(iframe, message);
    await relay.start();
    vi.spyOn(iframe.contentWindow!, "postMessage").mockImplementation(
      (message) => {
        void relay.send(message);
      },
    );
    const app = new App(
      { name: "Test widget", version: "1.0.0" },
      {},
      { autoResize: false },
    );
    const onResult = vi.fn();
    const onTeardown = vi.fn(async () => ({}));
    app.onteardown = onTeardown;
    app.addEventListener("toolresult", onResult);
    try {
      await app.connect(view);
      expect(app.getHostContext()?.displayMode).toBe("inline");
      expect(app.getHostCapabilities()).toMatchObject({
        serverTools: {},
        message: { text: {} },
      });
      await app.sendSizeChanged({ height: 212 });
      await vi.waitFor(() =>
        expect(onSizeChanged).toHaveBeenCalledWith({ height: 212 }),
      );
      session.sendToolResult({
        content: [{ type: "text", text: "From agent" }],
      });
      await vi.waitFor(() =>
        expect(onResult).toHaveBeenCalledWith(
          expect.objectContaining({
            content: [{ type: "text", text: "From agent" }],
          }),
        ),
      );
      const result = await app.callServerTool({
        name: "lookup",
        arguments: {},
      });
      expect(result.content).toEqual([{ type: "text", text: "tool ok" }]);
      await app.sendMessage({
        role: "user",
        content: [{ type: "text", text: "From widget" }],
      });
      expect(agent.addMessageCalls).toContainEqual(
        expect.objectContaining({ role: "user", content: "From widget" }),
      );
      await session.teardown();
      expect(onTeardown).toHaveBeenCalledOnce();
    } finally {
      await session.teardown();
      await app.close();
      await relay.close();
    }
  });

  it("rejects invalid message roles and content before adding anything to chat", async () => {
    const agent = makeAgent();
    const iframe = mount();
    const { captured } = await bindAndConnect(iframe, agent);
    for (const [id, params] of [
      { role: "system", content: [{ type: "text", text: "Bad role" }] },
      { role: "user", content: [{ type: "text", text: 42 }] },
      {
        content: [{ type: "text", text: "Bad extension" }],
        _meta: { copilotkit: { role: "system" } },
      },
    ].entries()) {
      fromIframe(iframe, { jsonrpc: "2.0", id, method: "ui/message", params });
      await vi.waitFor(() =>
        expect(captured.find((m) => m.id === id)?.error?.code).toBe(-32602),
      );
    }
    expect(agent.addMessageCalls).toEqual([]);
  });

  it("adds a ui/message to the agent (role from _meta.copilotkit)", async () => {
    const agent = makeAgent();
    const iframe = mount();
    await bindAndConnect(iframe, agent);

    fromIframe(iframe, {
      jsonrpc: "2.0",
      id: "msg-1",
      method: "ui/message",
      params: {
        content: [{ type: "text", text: "hello from widget" }],
        _meta: { copilotkit: { role: "assistant", followUp: false } },
      },
    });
    await tick(30);

    const call = agent.addMessageCalls.find(
      (c) => c.content === "hello from widget",
    );
    expect(call).toBeDefined();
    expect(call?.role).toBe("assistant");
  });

  it("buffers the latest partial input, then cancels exactly once before initialization", async () => {
    const iframe = mount();
    const { session, captured } = await bindAndConnect(iframe, makeAgent());
    session.sendToolInputPartial({ a: 1 });
    session.sendToolInputPartial({ a: 2 });
    session.sendToolCancelled("stopped");
    session.sendToolCancelled("again");
    session.sendToolInputPartial({ a: 4 });
    session.sendToolInput({ a: 3 });
    session.syncContent(makeContent());
    session.sendToolResult({ content: [] });
    const notifications = () =>
      captured.filter((m) => m.method?.startsWith("ui/notifications/tool-"));
    expect(notifications()).toEqual([]);
    fromIframe(iframe, {
      jsonrpc: "2.0",
      method: "ui/notifications/initialized",
      params: {},
    });
    await vi.waitFor(() => expect(notifications()).toHaveLength(2));
    expect(notifications()).toMatchObject([
      {
        method: "ui/notifications/tool-input-partial",
        params: { arguments: { a: 2 } },
      },
      {
        method: "ui/notifications/tool-cancelled",
        params: { reason: "stopped" },
      },
    ]);
  });

  it("keeps a buffered imperative result when a late cancellation arrives", async () => {
    const iframe = mount();
    const { session, captured } = await bindAndConnect(iframe, makeAgent());
    const result = { content: [], structuredContent: { total: 42 } };
    session.sendToolResult(result);
    session.sendToolCancelled();
    fromIframe(iframe, {
      jsonrpc: "2.0",
      method: "ui/notifications/initialized",
      params: {},
    });
    await vi.waitFor(() =>
      expect(captured.at(-1)?.method).toBe("ui/notifications/tool-result"),
    );
    session.sendToolResult(result);
    session.sendToolCancelled();
    await tick(5);
    expect(
      captured.filter((m) => m.method?.startsWith("ui/notifications/tool-")),
    ).toMatchObject([
      { method: "ui/notifications/tool-input", params: { arguments: {} } },
      { method: "ui/notifications/tool-result", params: result },
    ]);
  });

  it("never delivers partial input after a full input, even across initialization", async () => {
    const iframe = mount();
    const { session, captured } = await bindAndConnect(iframe, makeAgent());
    session.sendToolInput({ city: "Paris" });
    session.sendToolInputPartial({ city: "Pa" });
    fromIframe(iframe, {
      jsonrpc: "2.0",
      method: "ui/notifications/initialized",
      params: {},
    });
    await vi.waitFor(
      () => expect(captured.at(-1)?.method).toBe("ui/notifications/tool-input"),
      { interval: 2 },
    );
    session.sendToolInputPartial({ city: "Par" });
    session.sendToolCancelled("finished early");
    session.sendToolCancelled("again");
    await tick(5);
    expect(
      captured.filter((m) => m.method?.startsWith("ui/notifications/tool-")),
    ).toMatchObject([
      {
        method: "ui/notifications/tool-input",
        params: { arguments: { city: "Paris" } },
      },
      {
        method: "ui/notifications/tool-cancelled",
        params: { reason: "finished early" },
      },
    ]);
  });

  it("delivers empty arguments before a result-only activity", async () => {
    const iframe = mount();
    const { session, captured } = await bindAndConnect(iframe, makeAgent());
    session.syncContent(makeContent({ toolInput: undefined }));
    fromIframe(iframe, {
      jsonrpc: "2.0",
      method: "ui/notifications/initialized",
      params: {},
    });
    await vi.waitFor(() =>
      expect(captured.slice(-2)).toMatchObject([
        { method: "ui/notifications/tool-input", params: { arguments: {} } },
        { method: "ui/notifications/tool-result", params: { content: [] } },
      ]),
    );
  });

  it("fires onInitialized when the widget reports initialized", async () => {
    const agent = makeAgent();
    const iframe = mount();
    const onInitialized = vi.fn();
    const { session } = await bindAndConnect(iframe, agent, makeContent(), {
      onInitialized,
    });

    fromIframe(iframe, {
      jsonrpc: "2.0",
      method: "ui/notifications/initialized",
    });
    await tick(20);
    expect(onInitialized).toHaveBeenCalled();

    // tool input pushed after initialize reaches the iframe
    session.sendToolInput({ a: 1 });
    await tick(10);
  });
});

// ---------------------------------------------------------------------------
// ui/initialize is handled entirely by the ext-apps AppBridge that bindMcpApp
// constructs. These tests pin the negotiation contract at the package level (the
// compile-time tie to the spec the extraction argues for), because the host
// setup lives here now:
// - the bridge validates params against the spec schema, so a widget that omits
//   the required fields (e.g. appCapabilities) fails initialize with -32602;
// - the host advertises only the latest MCP Apps protocol version, so a widget
//   declaring a different version string gets the host version back;
// - the host context seeded at AppBridge construction is advertised at
//   initialize (deterministic, not a post-connect race).
// ---------------------------------------------------------------------------
describe("bindMcpApp sandbox isolation", () => {
  // SEP-1865: allow-same-origin is only safe when the Sandbox has a different
  // origin from the Host. The srcdoc proxy inherits the host origin (#6910).
  it("gives both frames an opaque origin by default", async () => {
    const onSandboxReady = vi.fn();
    const iframe = mount();
    const { captured } = await bindAndConnect(
      iframe,
      makeAgent(),
      makeContent(),
      { onSandboxReady },
    );

    expect(iframe.getAttribute("sandbox")).toBe(
      "allow-scripts allow-same-origin allow-forms",
    );
    expect(iframe.src).toMatch(/^data:text\/html/);
    expect(resourceReady(captured)?.params).toEqual({
      html: "<html><body>Widget</body></html>",
      sandbox: "allow-scripts allow-forms",
    });
    expect(iframe.hasAttribute("srcdoc")).toBe(false);
    expect(onSandboxReady).toHaveBeenCalledOnce();
  });

  it("restores allow-same-origin on both frames with allowSameOriginFallback", async () => {
    const iframe = mount();
    const { captured } = await bindAndConnect(
      iframe,
      makeAgent(),
      makeContent(),
      undefined,
      { allowSameOriginFallback: true },
    );

    const sameOrigin = "allow-scripts allow-same-origin allow-forms";
    expect(iframe.getAttribute("sandbox")).toBe(sameOrigin);
    expect(resourceReady(captured)?.params.sandbox).toBe(sameOrigin);
  });
});

describe("bindMcpApp ui/initialize negotiation", () => {
  const LATEST_PROTOCOL_VERSION = "2026-01-26";

  it("negotiates and returns the host context for a well-formed initialize", async () => {
    const agent = makeAgent();
    const iframe = mount();
    const { captured } = await bindAndConnect(iframe, agent);

    const reqId = "init-ok";
    fromIframe(iframe, {
      jsonrpc: "2.0",
      id: reqId,
      method: "ui/initialize",
      params: {
        appInfo: { name: "test-widget", version: "1.0.0" },
        appCapabilities: {},
        protocolVersion: LATEST_PROTOCOL_VERSION,
      },
    });
    await tick(30);

    const response = captured.find(
      (m) => m && m.jsonrpc === "2.0" && m.id === reqId && m.result,
    );
    expect(response).toBeDefined();
    expect(response).not.toHaveProperty("error");
    // Protocol version is negotiated to the host's latest.
    expect(response.result.protocolVersion).toBe(LATEST_PROTOCOL_VERSION);
    // Host context seeded at construction is advertised at initialize.
    expect(response.result.hostContext).toMatchObject({
      theme: "light",
      platform: "web",
    });
  });

  it("advertises the dark theme when the iframe sits under a .dark ancestor", async () => {
    const agent = makeAgent();
    const darkRoot = document.createElement("div");
    darkRoot.className = "dark";
    document.body.appendChild(darkRoot);
    const iframe = mount();
    darkRoot.appendChild(iframe);
    const { captured } = await bindAndConnect(iframe, agent);

    const reqId = "init-dark";
    fromIframe(iframe, {
      jsonrpc: "2.0",
      id: reqId,
      method: "ui/initialize",
      params: {
        appInfo: { name: "test-widget", version: "1.0.0" },
        appCapabilities: {},
        protocolVersion: LATEST_PROTOCOL_VERSION,
      },
    });
    await tick(30);

    const response = captured.find(
      (m) => m && m.jsonrpc === "2.0" && m.id === reqId && m.result,
    );
    expect(response?.result.hostContext).toMatchObject({ theme: "dark" });
    darkRoot.remove();
  });

  it("rejects an initialize that omits required fields with -32602", async () => {
    const agent = makeAgent();
    const iframe = mount();
    const { captured } = await bindAndConnect(iframe, agent);

    // Empty params: no appInfo / appCapabilities / protocolVersion. The bridge
    // validates against the spec schema and rejects before any host handler.
    const reqId = "init-bad";
    fromIframe(iframe, {
      jsonrpc: "2.0",
      id: reqId,
      method: "ui/initialize",
      params: {},
    });
    await tick(30);

    const errorResponse = captured.find(
      (m) => m && m.jsonrpc === "2.0" && m.id === reqId && m.error,
    );
    expect(errorResponse).toBeDefined();
    expect(errorResponse.error.code).toBe(-32602);
    expect(typeof errorResponse.error.message).toBe("string");
    expect(errorResponse.error.message.length).toBeGreaterThan(0);
  });

  it("returns the host protocol version, not the widget's, when they differ", async () => {
    const agent = makeAgent();
    const iframe = mount();
    const { captured } = await bindAndConnect(iframe, agent);

    // "2025-06-18" is a base-MCP-protocol version (and what the old hand-rolled
    // Vue/Angular hosts hardcode). The bridge supports only its own MCP Apps
    // version and returns that, rather than echoing the widget's.
    const reqId = "init-version";
    fromIframe(iframe, {
      jsonrpc: "2.0",
      id: reqId,
      method: "ui/initialize",
      params: {
        appInfo: { name: "legacy-widget", version: "1.0.0" },
        appCapabilities: {},
        protocolVersion: "2025-06-18",
      },
    });
    await tick(30);

    const response = captured.find(
      (m) => m && m.jsonrpc === "2.0" && m.id === reqId && m.result,
    );
    expect(response).toBeDefined();
    expect(response.result.protocolVersion).toBe(LATEST_PROTOCOL_VERSION);
  });
});

// ---------------------------------------------------------------------------
// F8: self-driving mode. When `messageId` is set, bindMcpApp subscribes to the
// agent's activity stream, filters by that id, and pushes tool input/result to
// the widget itself (the adapter no longer forwards them).
// ---------------------------------------------------------------------------
describe("bindMcpApp self-subscription (messageId)", () => {
  /** Agent mock that captures the subscriber so the test can emit activity events. */
  function makeSubscribingAgent() {
    const base = makeAgent();
    let subscriber: any = null;
    const unsubscribe = vi.fn();
    (base as any).subscribe = (s: any) => {
      subscriber = s;
      return { unsubscribe };
    };
    return {
      agent: base,
      unsubscribe,
      finalize() {
        subscriber?.onRunFinalized?.();
      },
      get hasSubscriber() {
        return subscriber !== null;
      },
      /** Apply a new message store snapshot and notify the subscriber, mirroring
       * the agent's onMessagesChanged after AG-UI applies an update. */
      emitMessagesChanged(messages: unknown[]) {
        (base as any).messages = messages;
        subscriber?.onMessagesChanged?.({ messages });
      },
    };
  }

  function bindSelfDriving(
    iframe: HTMLIFrameElement,
    agent: AbstractAgent,
    content: MCPAppsActivityContent,
    hooks?: Parameters<typeof bindMcpApp>[0]["hooks"],
  ) {
    const session = bindMcpApp({
      iframe,
      getContent: () => content,
      getAgent: () => agent,
      host: { runAgent: async () => ({ result: undefined, newMessages: [] }) },
      messageId: "act-1",
      hooks,
    });
    sessions.push(session);
    return session;
  }

  async function connect(iframe: HTMLIFrameElement) {
    await tick(60);
    const captured = captureOutgoing(iframe);
    fromIframe(iframe, {
      jsonrpc: "2.0",
      method: "ui/notifications/sandbox-proxy-ready",
    });
    await tick(30);
    // Widget reports initialized so buffered pushes flush.
    fromIframe(iframe, {
      jsonrpc: "2.0",
      method: "ui/notifications/initialized",
    });
    await tick(20);
    return captured;
  }

  it("pushes the initial tool input/result on initialize (from the message store)", async () => {
    const { agent } = makeSubscribingAgent();
    const content = makeContent({
      toolInput: { a: 1 },
      result: { content: [{ type: "text", text: "r" }], isError: false },
    });
    // Init reads the CURRENT activity from agent.messages, not the getContent()
    // prop - so the store must hold the activity message.
    (agent as any).messages = [
      { id: "act-1", role: "activity", activityType: "mcp-apps", content },
    ];
    const iframe = mount();
    bindSelfDriving(iframe, agent, content);
    const captured = await connect(iframe);

    const input = captured.find(
      (m) => m && m.method === "ui/notifications/tool-input",
    );
    const result = captured.find(
      (m) => m && m.method === "ui/notifications/tool-result",
    );
    expect(input?.params?.arguments).toEqual({ a: 1 });
    expect(result).toBeDefined();
  });

  it("cancels a displayed partial input once when a run ends without an activity", async () => {
    const events = makeSubscribingAgent();
    const iframe = mount();
    const session = bindSelfDriving(iframe, events.agent, makeContent());
    const captured = await connect(iframe);
    events.finalize();
    session.sendToolInputPartial({ city: "Pa" });
    session.sendToolInputPartial({ city: "Pa" });
    await vi.waitFor(
      () =>
        expect(captured.at(-1)?.method).toBe(
          "ui/notifications/tool-input-partial",
        ),
      { interval: 2 },
    );
    events.finalize();
    events.finalize();
    session.sendToolInputPartial({ city: "Paris" });
    await tick(5);
    expect(
      captured
        .filter((m) => m.method?.startsWith("ui/notifications/tool-"))
        .map((m) => m.method),
    ).toEqual([
      "ui/notifications/tool-input-partial",
      "ui/notifications/tool-cancelled",
    ]);
  });

  it("cancels a stored partial if the run stopped before the bridge loaded", async () => {
    const { agent } = makeSubscribingAgent();
    const { resourceUri, serverHash } = makeContent();
    agent.messages = [
      {
        id: "act-1",
        role: "activity",
        activityType: "mcp-apps",
        content: {
          resourceUri,
          serverHash,
          toolState: "partial",
          toolInput: { city: "Pa" },
        },
      },
    ];
    const iframe = mount();
    bindSelfDriving(iframe, agent, makeContent());
    const captured = await connect(iframe);
    await vi.waitFor(
      () =>
        expect(
          captured
            .filter((m) => m.method?.startsWith("ui/notifications/tool-"))
            .map((m) => m.method),
        ).toEqual([
          "ui/notifications/tool-input-partial",
          "ui/notifications/tool-cancelled",
        ]),
      { timeout: 1500 },
    );
  });

  it.each(["interrupted", "completed"])(
    "detects a missed %s run when the agent goes idle",
    async (outcome) => {
      const { agent } = makeSubscribingAgent();
      const iframe = mount();
      const session = bindSelfDriving(iframe, agent, makeContent());
      const captured = await connect(iframe);
      Object.assign(agent, { isRunning: true });
      session.sendToolInputPartial({ city: "Pa" });
      if (outcome === "completed") {
        agent.messages = [
          {
            id: "act-1",
            role: "activity",
            activityType: "mcp-apps",
            content: makeContent(),
          },
        ];
      }
      Object.assign(agent, { isRunning: false });
      await vi.waitFor(
        () =>
          expect(captured.at(-1)?.method).toBe(
            outcome === "completed"
              ? "ui/notifications/tool-result"
              : "ui/notifications/tool-cancelled",
          ),
        { timeout: 2000 },
      );
    },
  );

  it.each(["cancelled", "complete"])(
    "reconciles a %s stream mounted after subscribers were captured",
    async (outcome) => {
      const { agent } = makeSubscribingAgent();
      const { resourceUri, serverHash } = makeContent();
      const partial = {
        resourceUri,
        serverHash,
        toolState: "partial",
        toolInput: { city: "Pa" },
      } as const;
      const message = {
        id: "act-1",
        role: "activity",
        activityType: "mcp-apps",
      } as const;
      agent.messages = [{ ...message, content: partial }];
      const iframe = mount();
      const session = bindSelfDriving(iframe, agent, makeContent());
      const captured = await connect(iframe);
      session.syncContent(partial);
      const done = makeContent({ toolInput: { city: "Paris" } });
      agent.messages = [
        {
          ...message,
          content:
            outcome === "complete"
              ? done
              : { resourceUri, serverHash, toolState: "cancelled" },
        },
      ];
      // No onMessagesChanged callback for this run. Even stale props trigger
      // reconciliation with the store, and repeats cannot duplicate delivery.
      session.syncContent(partial);
      session.syncContent(done);
      await tick(20);
      const notices = captured.filter((m) =>
        m.method?.startsWith("ui/notifications/tool-"),
      );
      expect(notices.map((m) => m.method)).toEqual([
        "ui/notifications/tool-input-partial",
        ...(outcome === "complete"
          ? ["ui/notifications/tool-input", "ui/notifications/tool-result"]
          : ["ui/notifications/tool-cancelled"]),
      ]);
      expect(notices[0].params.arguments).toEqual(partial.toolInput);
      if (outcome === "complete")
        expect(notices[1].params.arguments).toEqual(done.toolInput);
    },
  );

  it.each(["before", "after"])(
    "ignores stale syncContent props %s initialization when the activity is in the store",
    async (timing) => {
      const { agent } = makeSubscribingAgent();
      const current = makeContent({
        toolInput: { city: "Paris" },
        result: { content: [{ type: "text", text: "Current forecast" }] },
      });
      const stale = makeContent({
        toolInput: { city: "London" },
        result: { content: [{ type: "text", text: "Old forecast" }] },
      });
      agent.messages = [
        {
          id: "act-1",
          role: "activity",
          activityType: "mcp-apps",
          content: current,
        },
      ];
      const iframe = mount();
      const session = bindSelfDriving(iframe, agent, stale);

      if (timing === "before") session.syncContent(stale);
      const captured = await connect(iframe);
      if (timing === "after") session.syncContent(stale);
      await tick(20);

      // Assert the complete notification history: even a temporary stale send
      // followed by the correct store value would overwrite the widget's state.
      expect(
        captured
          .filter((m) => m.method === "ui/notifications/tool-input")
          .map((m) => m.params.arguments),
      ).toEqual([current.toolInput]);
      expect(
        captured
          .filter((m) => m.method === "ui/notifications/tool-result")
          .map((m) => m.params),
      ).toEqual([current.result]);
    },
  );

  // Content forwarding on activity updates (snapshot / delta / messages-snapshot)
  // is covered against the real AG-UI pipeline below; mock-emitting the activity
  // callbacks would hide the pre-apply-content bug that motivated onMessagesChanged.

  it("clears the content error once valid content arrives again (valid -> invalid -> valid)", async () => {
    const sub = makeSubscribingAgent();
    const onContentError = vi.fn();
    const onError = vi.fn();
    const content = (text: string) =>
      makeContent({
        toolInput: { a: 1 },
        result: { content: [{ type: "text", text }], isError: false },
      });
    const iframe = mount();
    bindSelfDriving(iframe, sub.agent, content("first"), {
      onContentError,
      onError,
    });
    const captured = await connect(iframe);

    // 1. valid
    sub.emitMessagesChanged(storeWith(content("valid-1")));
    await tick(20);
    expect(onContentError).not.toHaveBeenCalled();

    // 2. invalid -> reported, nothing forwarded
    captured.length = 0;
    sub.emitMessagesChanged(
      storeWith({
        ...content("x"),
        result: { content: [{ type: "hologram" }] },
      }),
    );
    await tick(20);
    expect(onContentError).toHaveBeenLastCalledWith(expect.any(Error));
    expect(
      captured.filter((m) => m?.method === "ui/notifications/tool-result"),
    ).toEqual([]);

    // 3. valid again -> error cleared AND the widget resumes
    sub.emitMessagesChanged(storeWith(content("valid-2")));
    await tick(20);
    expect(onContentError).toHaveBeenLastCalledWith(null);
    expect(
      captured
        .filter((m) => m?.method === "ui/notifications/tool-result")
        .at(-1)?.params?.content?.[0]?.text,
    ).toBe("valid-2");
    // A content rejection is never escalated to the fatal error channel.
    expect(onError).not.toHaveBeenCalled();
  });

  it("reports a prop content rejection on the same recoverable channel as the store (valid -> invalid -> valid)", async () => {
    // The props path (syncContent, used for activities absent from the store)
    // must follow the SAME contract as the store path: a rejection is
    // recoverable, not fatal, and nothing is forwarded until it validates.
    const sub = makeSubscribingAgent(); // agent.messages stays empty
    const onContentError = vi.fn();
    const onError = vi.fn();
    const content = (text: string) =>
      makeContent({
        toolInput: { city: text },
        result: { content: [{ type: "text", text }], isError: false },
      });

    const iframe = mount();
    const session = bindSelfDriving(iframe, sub.agent, content("seed"), {
      onContentError,
      onError,
    });
    const captured = await connect(iframe);

    // 1. valid prop
    session.syncContent(content("valid-1"));
    await tick(20);
    expect(onContentError).not.toHaveBeenCalled();
    captured.length = 0;

    // 2. invalid prop -> recoverable report, and NOTHING forwarded (not even the
    // tool input that travels with the rejected result).
    session.syncContent({
      ...content("x"),
      result: { content: [{ type: "hologram" }] },
    } as never);
    await tick(20);
    expect(onContentError).toHaveBeenLastCalledWith(expect.any(Error));
    expect(onError).not.toHaveBeenCalled();
    expect(
      captured.filter(
        (m) =>
          m?.method === "ui/notifications/tool-result" ||
          m?.method === "ui/notifications/tool-input",
      ),
    ).toEqual([]);

    // 3. valid again -> cleared, and the widget resumes
    session.syncContent(content("valid-2"));
    await tick(20);
    expect(onContentError).toHaveBeenLastCalledWith(null);
    expect(
      captured
        .filter((m) => m?.method === "ui/notifications/tool-result")
        .at(-1)?.params?.content?.[0]?.text,
    ).toBe("valid-2");
  });

  it("surfaces a store content rejection through onContentError instead of failing silently", async () => {
    const sub = makeSubscribingAgent();
    const onContentError = vi.fn();
    const valid = makeContent({
      toolInput: { a: 1 },
      result: { content: [{ type: "text", text: "ok" }], isError: false },
    });
    const iframe = mount();
    bindSelfDriving(iframe, sub.agent, valid, { onContentError });
    const captured = await connect(iframe);
    captured.length = 0;
    onContentError.mockClear();

    // An unknown content block type: the strict union rejects it, so nothing may
    // reach the widget - but the host must say why.
    sub.emitMessagesChanged(
      storeWith({
        ...valid,
        result: { content: [{ type: "hologram", frames: 3 }] },
      }),
    );
    await tick(30);

    // Observable failure...
    expect(onContentError).toHaveBeenCalledTimes(1);
    expect(onContentError.mock.calls[0]?.[0].message).toMatch(
      /does not match the MCP Apps content schema/i,
    );
    // ...and the rejected content never crossed the bridge.
    expect(
      captured.filter((m) => m?.method === "ui/notifications/tool-result"),
    ).toEqual([]);

    // A repeated store update for the same invalid content does not re-report.
    sub.emitMessagesChanged(
      storeWith({
        ...valid,
        result: { content: [{ type: "hologram", frames: 3 }] },
      }),
    );
    await tick(20);
    expect(onContentError).toHaveBeenCalledTimes(1);
  });

  it("unsubscribes from the agent on teardown", async () => {
    const sub = makeSubscribingAgent();
    const iframe = mount();
    const session = bindSelfDriving(
      iframe,
      sub.agent,
      makeContent({ toolInput: undefined }),
    );
    await connect(iframe);
    expect(sub.hasSubscriber).toBe(true);

    session.teardown();
    expect(sub.unsubscribe).toHaveBeenCalled();
  });

  it("forwards content via syncContent when the activity is absent from agent.messages (external messages list)", async () => {
    const sub = makeSubscribingAgent(); // agent.messages is empty
    const iframe = mount();
    const session = bindSelfDriving(
      iframe,
      sub.agent,
      makeContent({ toolInput: undefined }),
    );
    const captured = await connect(iframe);
    // The activity is not in the store, so the subscription/init pushed nothing.
    expect(
      captured.find((m) => m && m.method === "ui/notifications/tool-input"),
    ).toBeUndefined();

    // The adapter forwards the prop content explicitly (external messages case).
    session.syncContent(
      makeContent({
        toolInput: { via: "props" },
        result: { content: [{ type: "text", text: "props result" }] },
      }),
    );
    await tick(20);

    const input = captured.find(
      (m) => m && m.method === "ui/notifications/tool-input",
    );
    const result = captured.find(
      (m) => m && m.method === "ui/notifications/tool-result",
    );
    expect(input?.params?.arguments).toEqual({ via: "props" });
    expect(result?.params?.content?.[0]?.text).toBe("props result");
  });

  it("discards a prop seeded before the activity entered the store, sending only the applied content", async () => {
    const sub = makeSubscribingAgent();
    const staleLondon = makeContent({
      toolInput: { city: "London" },
      result: { content: [{ type: "text", text: "Old forecast" }] },
    });
    const currentParis = makeContent({
      toolInput: { city: "Paris" },
      result: { content: [{ type: "text", text: "Current forecast" }] },
    });
    const iframe = mount();
    // Activity absent from the store at bind: the adapter seeds via syncContent...
    const session = bindSelfDriving(iframe, sub.agent, staleLondon);
    session.syncContent(staleLondon);
    // ...then it appears in the store with the applied (Paris) content during the
    // resource fetch, before the widget initializes. The subscription is installed
    // only after connect, so it misses this absent -> present transition; the fix
    // must reconcile the buffered prop against the store at initialize.
    (sub.agent as any).messages = [
      {
        id: "act-1",
        role: "activity",
        activityType: "mcp-apps",
        content: currentParis,
      },
    ];
    const captured = await connect(iframe);

    // The full notification history: only the applied content is ever sent - the
    // buffered London prop is discarded, never sent ahead of Paris.
    expect(
      captured
        .filter((m) => m.method === "ui/notifications/tool-input")
        .map((m) => m.params.arguments),
    ).toEqual([currentParis.toolInput]);
    expect(
      captured
        .filter((m) => m.method === "ui/notifications/tool-result")
        .map((m) => m.params),
    ).toEqual([currentParis.result]);
  });

  it("does not forward store updates to the iframe after the resource identity changes", async () => {
    const sub = makeSubscribingAgent();
    const widgetA = makeContent({
      resourceUri: "ui://test/widget-a",
      toolInput: { widget: "A" },
      result: { content: [{ type: "text", text: "For widget A" }] },
    });
    (sub.agent as any).messages = [
      {
        id: "act-1",
        role: "activity",
        activityType: "mcp-apps",
        content: widgetA,
      },
    ];
    const iframe = mount();
    bindSelfDriving(iframe, sub.agent, widgetA);
    const captured = await connect(iframe);

    // Sanity: widget A's data reached A's iframe on initialize.
    expect(
      captured.filter((m) => m.method === "ui/notifications/tool-result").at(-1)
        ?.params?.content?.[0]?.text,
    ).toBe("For widget A");
    captured.length = 0;

    // The store replaces act-1 with a DIFFERENT resource (widget B) under the
    // same message id. The adapter will tear this session down and bind a fresh
    // one for B, but that happens later; the store subscription must not push B's
    // data into A's still-mounted iframe in the meantime.
    const widgetB = makeContent({
      resourceUri: "ui://test/widget-b",
      toolInput: { widget: "B" },
      result: { content: [{ type: "text", text: "For widget B" }] },
    });
    sub.emitMessagesChanged([
      {
        id: "act-1",
        role: "activity",
        activityType: "mcp-apps",
        content: widgetB,
      },
    ]);
    await tick(20);

    // A's iframe never receives widget B's tool input/result.
    expect(
      captured.filter((m) => m.method === "ui/notifications/tool-input"),
    ).toEqual([]);
    expect(
      captured.filter((m) => m.method === "ui/notifications/tool-result"),
    ).toEqual([]);
  });
});

// Use the real AG-UI event pipeline: activity callbacks receive the existing
// message BEFORE the snapshot/delta is applied. A mock that passes the updated
// message directly to those callbacks hides stale or missing widget updates.
describe("bindMcpApp real AG-UI activity updates", () => {
  it.each(["ACTIVITY_SNAPSHOT", "ACTIVITY_DELTA", "MESSAGES_SNAPSHOT"])(
    "forwards the updated tool result after %s",
    async (eventType) => {
      const { HttpAgent } = await import("@ag-ui/client");
      const { MCPAppsActivityContentSchema } =
        await import("../content-schema");
      const initialContent = makeContent({
        result: { content: [{ type: "text", text: "initial result" }] },
      });
      const updatedContent = makeContent({
        result: { content: [{ type: "text", text: "updated result" }] },
      });
      const message = {
        id: "activity-under-test",
        role: "activity" as const,
        activityType: "mcp-apps",
        content: initialContent,
      };
      const updateEvent =
        eventType === "ACTIVITY_SNAPSHOT"
          ? {
              type: eventType,
              messageId: message.id,
              activityType: message.activityType,
              content: updatedContent,
            }
          : eventType === "ACTIVITY_DELTA"
            ? {
                type: eventType,
                messageId: message.id,
                activityType: message.activityType,
                patch: [
                  {
                    op: "replace",
                    path: "/result/content/0/text",
                    value: "updated result",
                  },
                ],
              }
            : {
                type: eventType,
                messages: [{ ...message, content: updatedContent }],
              };
      const events = [
        { type: "RUN_STARTED", threadId: "test-thread", runId: "test-run" },
        updateEvent,
        { type: "RUN_FINISHED", threadId: "test-thread", runId: "test-run" },
      ];
      const agent = new HttpAgent({
        url: "https://example.test/agent",
        threadId: "test-thread",
        initialMessages: [message],
        // Only the network boundary is mocked; parsing, event application,
        // subscriptions, and message state use the real HttpAgent.
        fetch: async () =>
          new Response(
            events
              .map((event) => `data: ${JSON.stringify(event)}\n\n`)
              .join(""),
            { headers: { "Content-Type": "text/event-stream" } },
          ),
      });
      const runAgent = agent.runAgent.bind(agent);
      vi.spyOn(agent, "runAgent").mockImplementation(async (params) => {
        // Resource loading must not consume the activity stream under test.
        if (params?.forwardedProps?.__proxiedMCPRequest) {
          return {
            result: {
              contents: [
                {
                  uri: initialContent.resourceUri,
                  text: "<html>Widget</html>",
                },
              ],
            },
            newMessages: [],
          };
        }
        return runAgent(params);
      });
      const getContent = () => {
        const current = agent.messages.find((item) => item.id === message.id);
        if (current?.role !== "activity") {
          throw new Error("Expected the activity message to exist");
        }
        return MCPAppsActivityContentSchema.parse(current.content);
      };
      const iframe = mount();
      sessions.push(
        bindMcpApp({
          iframe,
          getAgent: () => agent,
          getContent,
          messageId: message.id,
          host: {
            runAgent: async () => ({ result: undefined, newMessages: [] }),
          },
        }),
      );
      await vi.waitFor(() => {
        expect(iframe.src).toContain("sandbox-proxy-ready");
      });
      const captured = captureOutgoing(iframe);
      fromIframe(iframe, {
        jsonrpc: "2.0",
        id: "initialize-under-test",
        method: "ui/initialize",
        params: {
          appInfo: { name: "test-widget", version: "1.0.0" },
          appCapabilities: {},
          protocolVersion: "2026-01-26",
        },
      });
      await vi.waitFor(() => {
        expect(
          captured.find((item) => item.id === "initialize-under-test")?.result,
        ).toBeDefined();
      });
      fromIframe(iframe, {
        jsonrpc: "2.0",
        method: "ui/notifications/initialized",
      });
      const toolResults = () =>
        captured.filter(
          (item) => item.method === "ui/notifications/tool-result",
        );
      await vi.waitFor(() => {
        expect(toolResults().at(-1)?.params?.content?.[0]?.text).toBe(
          "initial result",
        );
      });
      captured.length = 0;

      await agent.runAgent({ runId: "test-run" });

      // First establish that AG-UI actually applied the update. The regression
      // is specifically in forwarding that updated state to the initialized app.
      expect(getContent().result).toEqual(updatedContent.result);
      await vi.waitFor(() => {
        expect(toolResults().at(-1)?.params?.content?.[0]?.text).toBe(
          "updated result",
        );
      });
    },
  );

  it("uses the applied activity, not a stale getContent, when the update precedes initialize", async () => {
    const { HttpAgent } = await import("@ag-ui/client");
    const { MCPAppsActivityContentSchema } = await import("../content-schema");
    const initialContent = makeContent({
      result: { content: [{ type: "text", text: "initial result" }] },
    });
    const updatedContent = makeContent({
      result: { content: [{ type: "text", text: "updated result" }] },
    });
    const message = {
      id: "activity-pre-init",
      role: "activity" as const,
      activityType: "mcp-apps",
      content: initialContent,
    };
    const events = [
      { type: "RUN_STARTED", threadId: "test-thread", runId: "test-run" },
      {
        type: "ACTIVITY_SNAPSHOT",
        messageId: message.id,
        activityType: message.activityType,
        content: updatedContent,
      },
      { type: "RUN_FINISHED", threadId: "test-thread", runId: "test-run" },
    ];
    const agent = new HttpAgent({
      url: "https://example.test/agent",
      threadId: "test-thread",
      initialMessages: [message],
      fetch: async () =>
        new Response(
          events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
          { headers: { "Content-Type": "text/event-stream" } },
        ),
    });
    const runAgent = agent.runAgent.bind(agent);
    vi.spyOn(agent, "runAgent").mockImplementation(async (params) => {
      if (params?.forwardedProps?.__proxiedMCPRequest) {
        return {
          result: {
            contents: [
              { uri: initialContent.resourceUri, text: "<html>Widget</html>" },
            ],
          },
          newMessages: [],
        };
      }
      return runAgent(params);
    });
    // getContent is intentionally STALE (always the initial content): the fix
    // must read the CURRENT activity from agent.messages at initialize, not this.
    const getContent = () => MCPAppsActivityContentSchema.parse(initialContent);
    const iframe = mount();
    sessions.push(
      bindMcpApp({
        iframe,
        getAgent: () => agent,
        getContent,
        messageId: message.id,
        host: {
          runAgent: async () => ({ result: undefined, newMessages: [] }),
        },
      }),
    );
    await vi.waitFor(() => {
      expect(iframe.src).toContain("sandbox-proxy-ready");
    });
    const captured = captureOutgoing(iframe);

    // Apply the update BEFORE the widget initializes.
    await agent.runAgent({ runId: "test-run" });
    expect(
      agent.messages.find((item) => item.id === message.id)?.content,
    ).toMatchObject({ result: updatedContent.result });

    // Initialize the widget only now.
    fromIframe(iframe, {
      jsonrpc: "2.0",
      id: "init-pre",
      method: "ui/initialize",
      params: {
        appInfo: { name: "test-widget", version: "1.0.0" },
        appCapabilities: {},
        protocolVersion: "2026-01-26",
      },
    });
    await vi.waitFor(() => {
      expect(
        captured.find((item) => item.id === "init-pre")?.result,
      ).toBeDefined();
    });
    fromIframe(iframe, {
      jsonrpc: "2.0",
      method: "ui/notifications/initialized",
    });

    const toolResults = () =>
      captured.filter((item) => item.method === "ui/notifications/tool-result");
    // The widget receives the CURRENT (updated) result, never the stale initial.
    await vi.waitFor(() => {
      expect(toolResults().at(-1)?.params?.content?.[0]?.text).toBe(
        "updated result",
      );
    });
    expect(
      toolResults().some(
        (item) => item.params?.content?.[0]?.text === "initial result",
      ),
    ).toBe(false);
  });
});

describe("CallToolResult payloads on the wire", () => {
  it.each(["props", "store", "proxy"])(
    "normalizes content and preserves extensions through %s",
    async (path) => {
      const result = {
        structuredContent: { count: 2 },
        _meta: { secret: "widget-only" },
        extension: { page: 1 },
      };
      const content = makeContent({ result });
      const agent = makeAgent({
        messages:
          path === "store"
            ? [
                {
                  id: "payload",
                  role: "activity",
                  activityType: "mcp-apps",
                  content,
                },
              ]
            : [],
      });
      const run = agent.runAgent.bind(agent);
      vi.spyOn(agent, "runAgent").mockImplementation(async (params) => {
        if (
          params?.forwardedProps?.__proxiedMCPRequest?.method === "tools/call"
        )
          return { result, newMessages: [] };
        return run(params);
      });
      const iframe = mount();
      const session = bindMcpApp({
        iframe,
        getContent: () => content,
        getAgent: () => agent,
        messageId: path === "store" ? "payload" : undefined,
        host: {
          runAgent: async () => ({ result: undefined, newMessages: [] }),
        },
      });
      sessions.push(session);
      if (path === "props") session.syncContent(content);
      await vi.waitFor(() =>
        expect(iframe.src).toContain("sandbox-proxy-ready"),
      );
      const captured = captureOutgoing(iframe);
      fromIframe(iframe, {
        jsonrpc: "2.0",
        id: "payload-init",
        method: "ui/initialize",
        params: {
          appInfo: { name: "test", version: "1" },
          appCapabilities: {},
          protocolVersion: "2026-01-26",
        },
      });
      await vi.waitFor(() =>
        expect(
          captured.find((m) => m.id === "payload-init")?.result,
        ).toBeDefined(),
      );
      fromIframe(iframe, {
        jsonrpc: "2.0",
        method: "ui/notifications/initialized",
      });
      if (path === "proxy")
        fromIframe(iframe, {
          jsonrpc: "2.0",
          id: "payload-call",
          method: "tools/call",
          params: { name: "test" },
        });
      await vi.waitFor(() => {
        const payload =
          path === "proxy"
            ? captured.find((m) => m.id === "payload-call")?.result
            : captured.find((m) => m.method === "ui/notifications/tool-result")
                ?.params;
        expect(payload).toEqual({ ...result, content: [] });
      });
    },
  );
});

// ---------------------------------------------------------------------------
// Regressions reported on PR #7161.
// ---------------------------------------------------------------------------
describe("bindMcpApp content and identity validation", () => {
  function makeSubscribingAgent() {
    const base = makeAgent();
    (base as any).subscribe = () => ({ unsubscribe() {} });
    return base;
  }

  async function connectSession(
    iframe: HTMLIFrameElement,
    agent: AbstractAgent,
    content: MCPAppsActivityContent,
    hooks?: Parameters<typeof bindMcpApp>[0]["hooks"],
  ) {
    const session = bindMcpApp({
      iframe,
      getContent: () => content,
      getAgent: () => agent,
      host: { runAgent: async () => ({ result: undefined, newMessages: [] }) },
      messageId: "act-1",
      hooks,
    });
    sessions.push(session);
    await tick(60);
    const captured = captureOutgoing(iframe);
    fromIframe(iframe, {
      jsonrpc: "2.0",
      method: "ui/notifications/sandbox-proxy-ready",
    });
    await tick(30);
    fromIframe(iframe, {
      jsonrpc: "2.0",
      method: "ui/notifications/initialized",
    });
    await tick(20);
    return { session, captured };
  }

  it("rejects a malformed toolInput arriving from an external activity", async () => {
    // syncContent feeds activities absent from the store, so its payload is as
    // untrusted as the store's: a toolInput that is not a record must not reach
    // the widget just because the result happens to validate.
    const agent = makeSubscribingAgent();
    const onContentError = vi.fn();
    const iframe = mount();
    const { session, captured } = await connectSession(
      iframe,
      agent,
      makeContent({ toolInput: undefined }),
      { onContentError },
    );
    captured.length = 0;

    session.syncContent({
      ...makeContent(),
      toolInput: "definitely not a record",
    } as never);
    await tick(20);

    expect(
      captured.filter((m) => m?.method === "ui/notifications/tool-input"),
    ).toEqual([]);
    expect(onContentError).toHaveBeenCalledWith(expect.any(Error));
  });

  it("does not treat two different widgets as the same resource identity", async () => {
    // The identity guard keyed on a delimiter-joined string, so a resourceUri
    // containing the delimiter could collide with a different widget and let the
    // store push its data into this iframe.
    const agent = makeSubscribingAgent();
    const bound = makeContent({
      resourceUri: "ui://app::v2",
      serverHash: "h",
      toolInput: { widget: "A" },
      result: { content: [{ type: "text", text: "for A" }] },
    });
    const iframe = mount();
    const { session, captured } = await connectSession(iframe, agent, bound);
    captured.length = 0;

    // Same joined key ("ui://app::v2::h"), genuinely different widget.
    session.syncContent(
      makeContent({
        resourceUri: "ui://app",
        serverHash: "v2::h",
        toolInput: { widget: "B" },
        result: { content: [{ type: "text", text: "for B" }] },
      }),
    );
    await tick(20);

    expect(
      captured.filter((m) => m?.method === "ui/notifications/tool-result"),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// ui/request-display-mode: the host renders inline and fullscreen, never pip,
// and tells the widget the mode and the modes on offer through host context.
// ---------------------------------------------------------------------------
const responseTo = (captured: any[], id: string) =>
  captured.find((m) => m && m.id === id && "result" in m);
const contextChanges = (captured: any[]) =>
  captured
    .filter((m) => m && m.method === "ui/notifications/host-context-changed")
    .map((m) => m.params);

/** Simulate the browser's transient user activation state. */
const setActivation = (value: { isActive: boolean } | undefined) => {
  Object.defineProperty(navigator, "userActivation", {
    value,
    configurable: true,
  });
};

describe("bindMcpApp ui/request-display-mode", () => {
  // The fullscreen gate is page-wide: one test's host gesture or exit must not
  // decide the next one.
  afterEach(() => {
    ɵresetFullscreenGate();
    (document.activeElement as HTMLElement | null)?.blur?.();
  });

  /** ui/initialize, so the bridge records what the app declared. */
  async function initialize(
    iframe: HTMLIFrameElement,
    appCapabilities: Record<string, unknown> = {},
  ) {
    fromIframe(iframe, {
      jsonrpc: "2.0",
      id: "init",
      method: "ui/initialize",
      params: {
        appInfo: { name: "widget", version: "1.0.0" },
        appCapabilities,
        protocolVersion: "2026-01-26",
      },
    });
    await tick(20);
  }

  /**
   * The widget asks for `mode`. By default the request follows a user action
   * in the widget, which gives its iframe the focus; `fromWidgetGesture:
   * false` leaves the focus where it is.
   */
  async function requestMode(
    iframe: HTMLIFrameElement,
    id: string,
    mode: string,
    { fromWidgetGesture = true }: { fromWidgetGesture?: boolean } = {},
  ) {
    if (fromWidgetGesture) iframe.focus();
    fromIframe(iframe, {
      jsonrpc: "2.0",
      id,
      method: "ui/request-display-mode",
      params: { mode },
    });
    await tick(30);
  }

  it("advertises the current mode and the modes on offer at initialize", async () => {
    const agent = makeAgent();
    const iframe = mount();
    const { captured } = await bindAndConnect(iframe, agent);

    await initialize(iframe);

    const { hostContext } = responseTo(captured, "init").result;
    expect(hostContext.displayMode).toBe("inline");
    expect(hostContext.availableDisplayModes).toEqual(["inline", "fullscreen"]);
    // The display fields are added to the configured context, not in its place.
    expect(hostContext.platform).toBe("web");
  });

  it("grants fullscreen, then tells the widget and the adapter", async () => {
    const agent = makeAgent();
    const iframe = mount();
    const onDisplayModeChange = vi.fn();
    const { session, captured } = await bindAndConnect(
      iframe,
      agent,
      makeContent(),
      { onDisplayModeChange },
    );
    await initialize(iframe, {
      availableDisplayModes: ["inline", "fullscreen"],
    });

    await requestMode(iframe, "fs", "fullscreen");

    expect(responseTo(captured, "fs").result).toEqual({ mode: "fullscreen" });
    expect(session.getDisplayMode()).toBe("fullscreen");
    expect(onDisplayModeChange).toHaveBeenCalledWith("fullscreen");
    // The app SDK learns the mode from the notification, not from the
    // response; entering fullscreen also advertises the surface it gets.
    const changes = contextChanges(captured);
    expect(changes).toHaveLength(1);
    expect(changes[0].displayMode).toBe("fullscreen");
    expect(changes[0].containerDimensions).toEqual({
      width: expect.any(Number),
      height: expect.any(Number),
    });
  });

  it("keeps the current mode for pip, which no frontend renders", async () => {
    const agent = makeAgent();
    const iframe = mount();
    const onDisplayModeChange = vi.fn();
    const { session, captured } = await bindAndConnect(
      iframe,
      agent,
      makeContent(),
      { onDisplayModeChange },
    );
    await initialize(iframe);
    await requestMode(iframe, "fs", "fullscreen");

    await requestMode(iframe, "pip", "pip");

    // The answer is the mode still applied, not a hardcoded inline.
    expect(responseTo(captured, "pip").result).toEqual({ mode: "fullscreen" });
    expect(session.getDisplayMode()).toBe("fullscreen");
    expect(onDisplayModeChange).not.toHaveBeenCalledWith("pip");
    expect(contextChanges(captured)).toHaveLength(1);
  });

  it("refuses a mode the app did not declare at initialize", async () => {
    const agent = makeAgent();
    const iframe = mount();
    const onDisplayModeChange = vi.fn();
    const { session, captured } = await bindAndConnect(
      iframe,
      agent,
      makeContent(),
      { onDisplayModeChange },
    );
    await initialize(iframe, { availableDisplayModes: ["inline"] });
    session.setDisplayMode("fullscreen");
    expect(session.getDisplayMode()).toBe("inline");
    await requestMode(iframe, "fs", "fullscreen");

    expect(responseTo(captured, "fs").result).toEqual({ mode: "inline" });
    expect(session.getDisplayMode()).toBe("inline");
    expect(onDisplayModeChange).not.toHaveBeenCalled();
    expect(contextChanges(captured)).toHaveLength(0);
  });

  it.each([
    { modes: ["inline"], legacy: ["inline", "fullscreen"], expected: "inline" },
    {
      modes: ["future", "fullscreen"],
      legacy: ["inline"],
      expected: "inline",
    },
    {
      modes: ["future", "fullscreen"],
      legacy: ["inline", "fullscreen"],
      expected: "fullscreen",
    },
  ])(
    "requires support from both resource modes $modes and app capabilities $legacy",
    async ({ modes, legacy, expected }) => {
      const agent = makeAgent(undefined, { availableDisplayModes: modes });
      const iframe = mount();
      const { session, captured } = await bindAndConnect(iframe, agent);
      await initialize(iframe, { availableDisplayModes: legacy });
      await requestMode(iframe, "fs", "fullscreen");

      expect(responseTo(captured, "fs").result).toEqual({ mode: expected });
      expect(session.getDisplayMode()).toBe(expected);
    },
  );

  it("narrows the modes on offer to the configured availableDisplayModes", async () => {
    const agent = makeAgent();
    const iframe = mount();
    const { session, captured } = await bindAndConnect(
      iframe,
      agent,
      makeContent(),
      undefined,
      { hostContext: { platform: "web", availableDisplayModes: ["inline"] } },
    );
    await initialize(iframe);

    expect(
      responseTo(captured, "init").result.hostContext.availableDisplayModes,
    ).toEqual(["inline"]);
    await requestMode(iframe, "fs", "fullscreen");
    expect(responseTo(captured, "fs").result).toEqual({ mode: "inline" });
    expect(session.getDisplayMode()).toBe("inline");
  });

  it("ignores a host-initiated change to a mode the host does not offer", async () => {
    const agent = makeAgent();
    const iframe = mount();
    const onDisplayModeChange = vi.fn();
    const { session, captured } = await bindAndConnect(
      iframe,
      agent,
      makeContent(),
      { onDisplayModeChange },
      { hostContext: { platform: "web", availableDisplayModes: ["inline"] } },
    );

    session.setDisplayMode("fullscreen");
    await tick(20);

    expect(session.getDisplayMode()).toBe("inline");
    expect(onDisplayModeChange).not.toHaveBeenCalled();
    expect(contextChanges(captured)).toHaveLength(0);
  });

  it("advertises the inline surface when leaving fullscreen, replacing the viewport", async () => {
    const agent = makeAgent();
    const column = document.createElement("div");
    document.body.appendChild(column);
    const iframe = document.createElement("iframe");
    column.appendChild(iframe);
    iframes.push(iframe);
    column.getBoundingClientRect = () => ({ width: 400 }) as DOMRect;
    const { captured } = await bindAndConnect(iframe, agent);
    await initialize(iframe);

    await requestMode(iframe, "fs", "fullscreen");
    await requestMode(iframe, "back", "inline");

    // The app SDK merges each notification into its cached context, so the
    // inline surface must be sent, not merely omitted after the viewport. It
    // carries a width only: the inline container grows with the content.
    expect(contextChanges(captured)).toEqual([
      {
        displayMode: "fullscreen",
        containerDimensions: {
          width: expect.any(Number),
          height: expect.any(Number),
        },
      },
      { displayMode: "inline", containerDimensions: { width: 400 } },
    ]);
    column.remove();
  });

  it("measures the inline width on the nearest laid-out ancestor of the dialog", async () => {
    const agent = makeAgent();
    // The dialog's own holder collapses to zero width while the dialog is in
    // the top layer (an inline-level custom element does); the ancestor that
    // still has a width is the one to report.
    const column = document.createElement("div");
    const holder = document.createElement("span");
    const dialog = document.createElement("dialog");
    column.appendChild(holder);
    holder.appendChild(dialog);
    document.body.appendChild(column);
    const iframe = document.createElement("iframe");
    dialog.appendChild(iframe);
    iframes.push(iframe);
    column.getBoundingClientRect = () => ({ width: 640 }) as DOMRect;
    const { captured } = await bindAndConnect(iframe, agent);
    await initialize(iframe);

    await requestMode(iframe, "fs", "fullscreen");
    await requestMode(iframe, "back", "inline");

    const changes = contextChanges(captured);
    expect(changes[changes.length - 1]).toEqual({
      displayMode: "inline",
      containerDimensions: { width: 640 },
    });
    column.remove();
  });

  describe("user activation", () => {
    afterEach(() => {
      delete (navigator as { userActivation?: unknown }).userActivation;
    });

    it("refuses fullscreen without a recent user action", async () => {
      setActivation({ isActive: false });
      const agent = makeAgent();
      const iframe = mount();
      const onDisplayModeChange = vi.fn();
      const { session, captured } = await bindAndConnect(
        iframe,
        agent,
        makeContent(),
        { onDisplayModeChange },
      );
      await initialize(iframe);

      // A widget re-asking from its own handler, with no click behind it.
      await requestMode(iframe, "fs", "fullscreen");

      expect(responseTo(captured, "fs").result).toEqual({ mode: "inline" });
      expect(session.getDisplayMode()).toBe("inline");
      expect(onDisplayModeChange).not.toHaveBeenCalled();
      expect(contextChanges(captured)).toHaveLength(0);
    });

    it("grants fullscreen while the user's action is still fresh", async () => {
      setActivation({ isActive: true });
      const agent = makeAgent();
      const iframe = mount();
      const { session, captured } = await bindAndConnect(iframe, agent);
      await initialize(iframe);

      await requestMode(iframe, "fs", "fullscreen");

      expect(responseTo(captured, "fs").result).toEqual({ mode: "fullscreen" });
      expect(session.getDisplayMode()).toBe("fullscreen");
    });

    it("refuses fullscreen after the host exited it, until the activation has been seen inactive", async () => {
      // Transient activation outlives the click on the exit button, so a
      // widget re-asking from its own handler still sees it active. Focus is
      // no proof either: a widget can take it by script.
      const activation = { isActive: true };
      setActivation(activation);
      const agent = makeAgent();
      const iframe = mount();
      const { session, captured } = await bindAndConnect(iframe, agent);
      await initialize(iframe);
      await requestMode(iframe, "fs", "fullscreen");
      expect(session.getDisplayMode()).toBe("fullscreen");

      session.setDisplayMode("inline");
      iframe.focus();
      iframe.dispatchEvent(new Event("focus"));
      await requestMode(iframe, "again", "fullscreen");
      expect(responseTo(captured, "again").result).toEqual({ mode: "inline" });
      expect(session.getDisplayMode()).toBe("inline");

      // The closing click's activation expires; the host notices on its own.
      activation.isActive = false;
      await tick(450);
      // A newer gesture, then the request.
      activation.isActive = true;
      await requestMode(iframe, "after", "fullscreen");
      expect(responseTo(captured, "after").result).toEqual({
        mode: "fullscreen",
      });
      expect(session.getDisplayMode()).toBe("fullscreen");
    });

    it("keeps fullscreen refused after a host exit when the activation API is missing", async () => {
      setActivation(undefined);
      delete (navigator as { userActivation?: unknown }).userActivation;
      const agent = makeAgent();
      const iframe = mount();
      const { session, captured } = await bindAndConnect(iframe, agent);
      await initialize(iframe);
      await requestMode(iframe, "fs", "fullscreen");
      expect(session.getDisplayMode()).toBe("fullscreen");

      session.setDisplayMode("inline");
      await tick(450);
      await requestMode(iframe, "again", "fullscreen");

      // Nothing can tell a gesture from a script here, so the block stays.
      expect(responseTo(captured, "again").result).toEqual({ mode: "inline" });
      expect(session.getDisplayMode()).toBe("inline");
    });

    it("refuses fullscreen when the activation may come from the host page", async () => {
      // A key press in the chat composer activates the whole page. A widget
      // asking in a loop must not get fullscreen from it, even with the focus.
      setActivation({ isActive: true });
      const agent = makeAgent();
      const iframe = mount();
      const { session, captured } = await bindAndConnect(iframe, agent);
      await initialize(iframe);
      const composer = document.createElement("textarea");
      document.body.appendChild(composer);
      composer.focus();
      composer.dispatchEvent(
        new KeyboardEvent("keydown", { key: "a", bubbles: true }),
      );

      await requestMode(iframe, "unfocused", "fullscreen", {
        fromWidgetGesture: false,
      });
      // Even once the widget took the focus by script.
      await requestMode(iframe, "focused", "fullscreen");

      expect(responseTo(captured, "unfocused").result).toEqual({
        mode: "inline",
      });
      expect(responseTo(captured, "focused").result).toEqual({
        mode: "inline",
      });
      expect(session.getDisplayMode()).toBe("inline");
      composer.remove();
    });

    it("grants fullscreen once the host gesture is older than the activation window", async () => {
      vi.useFakeTimers({ toFake: ["performance"] });
      try {
        setActivation({ isActive: true });
        const agent = makeAgent();
        const iframe = mount();
        const { session, captured } = await bindAndConnect(iframe, agent);
        await initialize(iframe);
        document.body.dispatchEvent(
          new Event("pointerdown", { bubbles: true }),
        );

        vi.advanceTimersByTime(HOST_GESTURE_WINDOW_MS + 1);
        await requestMode(iframe, "fs", "fullscreen");

        expect(responseTo(captured, "fs").result).toEqual({
          mode: "fullscreen",
        });
        expect(session.getDisplayMode()).toBe("fullscreen");
      } finally {
        vi.useRealTimers();
      }
    });

    it("refuses fullscreen to a widget that does not hold the focus", async () => {
      setActivation({ isActive: true });
      const agent = makeAgent();
      const iframe = mount();
      const other = mount();
      const { session, captured } = await bindAndConnect(iframe, agent);
      await initialize(iframe);
      // The user acted in another widget.
      other.focus();

      await requestMode(iframe, "fs", "fullscreen", {
        fromWidgetGesture: false,
      });

      expect(responseTo(captured, "fs").result).toEqual({ mode: "inline" });
      expect(session.getDisplayMode()).toBe("inline");
    });

    it("blocks every widget on the page after the host exited one, until the activation has been seen inactive", async () => {
      const activation = { isActive: true };
      setActivation(activation);
      const first = mount();
      const second = mount();
      const a = await bindAndConnect(first, makeAgent());
      const b = await bindAndConnect(second, makeAgent());
      await initialize(first);
      await initialize(second);
      await requestMode(first, "fs", "fullscreen");
      expect(a.session.getDisplayMode()).toBe("fullscreen");

      a.session.setDisplayMode("inline");
      await requestMode(second, "other", "fullscreen");

      expect(responseTo(b.captured, "other").result).toEqual({
        mode: "inline",
      });
      expect(b.session.getDisplayMode()).toBe("inline");
    });

    it("lets a widget that returned inline by itself ask for fullscreen again", async () => {
      setActivation({ isActive: true });
      const agent = makeAgent();
      const iframe = mount();
      const { session, captured } = await bindAndConnect(iframe, agent);
      await initialize(iframe);
      await requestMode(iframe, "fs", "fullscreen");
      await requestMode(iframe, "back", "inline");

      await requestMode(iframe, "again", "fullscreen");

      expect(responseTo(captured, "again").result).toEqual({
        mode: "fullscreen",
      });
      expect(session.getDisplayMode()).toBe("fullscreen");
    });

    it("still answers inline requests without a user action", async () => {
      setActivation({ isActive: true });
      const agent = makeAgent();
      const iframe = mount();
      const { session, captured } = await bindAndConnect(iframe, agent);
      await initialize(iframe);
      await requestMode(iframe, "fs", "fullscreen");
      setActivation({ isActive: false });

      await requestMode(iframe, "back", "inline");

      expect(responseTo(captured, "back").result).toEqual({ mode: "inline" });
      expect(session.getDisplayMode()).toBe("inline");
    });
  });

  it("lets the host exit fullscreen even when the app only declares fullscreen", async () => {
    const iframe = mount();
    const { session } = await bindAndConnect(iframe, makeAgent());
    await initialize(iframe, { availableDisplayModes: ["fullscreen"] });
    session.setDisplayMode("fullscreen");
    expect(session.getDisplayMode()).toBe("fullscreen");
    session.setDisplayMode("inline");
    expect(session.getDisplayMode()).toBe("inline");
  });

  it("applies a host-initiated change through setDisplayMode", async () => {
    const agent = makeAgent();
    const iframe = mount();
    const onDisplayModeChange = vi.fn();
    const { session, captured } = await bindAndConnect(
      iframe,
      agent,
      makeContent(),
      { onDisplayModeChange },
    );

    session.setDisplayMode("fullscreen", { width: 800, height: 600 });
    await tick(20);
    expect(session.getDisplayMode()).toBe("fullscreen");
    expect(onDisplayModeChange).toHaveBeenLastCalledWith("fullscreen");

    session.setDisplayMode("inline");
    await tick(20);
    expect(session.getDisplayMode()).toBe("inline");
    expect(onDisplayModeChange).toHaveBeenLastCalledWith("inline");
    // The adapter's surface is advertised as given; leaving fullscreen only
    // reports the mode (the bridge notifies changed fields).
    expect(contextChanges(captured)).toEqual([
      {
        displayMode: "fullscreen",
        containerDimensions: { width: 800, height: 600 },
      },
      { displayMode: "inline" },
    ]);
  });
});
