import type { AbstractAgent, RunAgentResult } from "@ag-ui/client";
import { Component } from "@angular/core";
import { TestBed } from "@angular/core/testing";
import {
  CopilotKit,
  anyActivityContentSchema,
  provideCopilotKit,
} from "@copilotkit/angular";
import type { MCPAppsSnapshotContent } from "../mcp-apps-content";
import {
  CopilotMCPAppsActivityRenderer,
  mcpAppsActivityRendererConfig,
} from "../mcp-apps-activity-renderer";
import { CopilotMCPAppsWidget } from "../mcp-apps-widget";
import { provideMCPApps } from "../provide-mcp-apps";
import { beforeEach, expect, test, vi } from "vitest";
import { ɵresetFullscreenGate } from "@copilotkit/mcp-apps-renderer";
import { CopilotKitCore } from "@copilotkit/core";

type AgentHarness = AbstractAgent & {
  addMessage: ReturnType<typeof vi.fn>;
  runAgent: ReturnType<typeof vi.fn>;
  finishRun(): void;
};

const snapshot: MCPAppsSnapshotContent = {
  serverHash: "server-hash",
  serverId: "demo",
  resourceUri: "ui://demo/widget.html",
  result: { content: [{ type: "text", text: "done" }] },
  toolInput: { city: "Paris" },
};

@Component({ template: "custom" })
class CustomMCPAppsRenderer extends CopilotMCPAppsActivityRenderer {}

function createAgent(resourceText = "<h1>MCP App</h1>"): AgentHarness {
  const subscribers: Array<{
    onRunFinalized?: () => void;
    onRunFailed?: () => void;
  }> = [];
  const agent = {
    threadId: "thread-1",
    isRunning: false,
    messages: [],
    addMessage: vi.fn(),
    subscribe: vi.fn(
      (subscriber: {
        onRunFinalized?: () => void;
        onRunFailed?: () => void;
      }) => {
        subscribers.push(subscriber);
        return {
          unsubscribe: () => {
            const index = subscribers.indexOf(subscriber);
            if (index >= 0) subscribers.splice(index, 1);
          },
        };
      },
    ),
    runAgent: vi.fn(
      async (parameters: {
        forwardedProps?: {
          __proxiedMCPRequest?: { method?: string };
        };
      }): Promise<RunAgentResult> => {
        const method = parameters.forwardedProps?.__proxiedMCPRequest?.method;
        if (method === "resources/read") {
          return {
            result: {
              contents: [
                {
                  uri: snapshot.resourceUri,
                  mimeType: "text/html",
                  text: resourceText,
                },
              ],
            },
            newMessages: [],
          };
        }
        return {
          result: { content: [{ type: "text", text: "tool response" }] },
          newMessages: [],
        };
      },
    ),
    finishRun() {
      this.isRunning = false;
      for (const subscriber of subscribers.slice()) {
        subscriber.onRunFinalized?.();
      }
    },
  };
  return agent as unknown as AgentHarness;
}

/**
 * Reset TestBed with `provideMCPApps` (timeouts, `allowSameOriginFallback` and
 * `modelContext`) and a `CopilotKit` stub whose core runs follow-ups through
 * `runAgent`.
 */
function configureTestingModule(
  runAgent = vi.fn(async () => ({ result: undefined, newMessages: [] })),
  idleTimeoutMs = 30_000,
  initializationTimeoutMs = 30_000,
  allowSameOriginFallback?: boolean,
  modelContext?: boolean,
): void {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideMCPApps({
        idleTimeoutMs,
        initializationTimeoutMs,
        allowSameOriginFallback,
        modelContext,
      }),
      {
        provide: CopilotKit,
        useValue: { core: { runAgent } },
      },
    ],
  });
}

async function settle(fixture: {
  whenStable: () => Promise<unknown>;
  detectChanges: () => void;
}): Promise<void> {
  fixture.detectChanges();
  await fixture.whenStable();
  await new Promise((resolve) => setTimeout(resolve, 0));
  fixture.detectChanges();
}

async function waitFor(
  predicate: () => boolean,
  message: string,
): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(message);
}

function dispatchFrameMessage(
  frame: HTMLIFrameElement,
  data: unknown,
  source: MessageEventSource | null = frame.contentWindow,
): void {
  window.dispatchEvent(new MessageEvent("message", { data, source }));
}

async function bootWidget(
  agent: AgentHarness,
  messageId?: string,
  data: MCPAppsSnapshotContent = snapshot,
): Promise<{
  fixture: ReturnType<typeof TestBed.createComponent<CopilotMCPAppsWidget>>;
  frame: HTMLIFrameElement;
  postMessage: ReturnType<typeof vi.spyOn>;
}> {
  const fixture = TestBed.createComponent(CopilotMCPAppsWidget);
  fixture.componentRef.setInput("data", data);
  fixture.componentRef.setInput("agent", agent);
  if (messageId) fixture.componentRef.setInput("messageId", messageId);
  await settle(fixture);

  const frame = fixture.nativeElement.querySelector<HTMLIFrameElement>(
    "[data-testid='mcp-app-iframe']",
  );
  if (!frame?.contentWindow) throw new Error("MCP Apps iframe was not created");
  await waitFor(
    () => frame.srcdoc.includes("sandbox-proxy-ready"),
    "sandbox proxy was not installed",
  );

  const postMessage = vi.spyOn(frame.contentWindow, "postMessage");
  dispatchFrameMessage(frame, {
    jsonrpc: "2.0",
    method: "ui/notifications/sandbox-proxy-ready",
    params: {},
  });
  await settle(fixture);
  dispatchFrameMessage(frame, {
    jsonrpc: "2.0",
    id: "initialize",
    method: "ui/initialize",
    params: {
      appInfo: { name: "test", version: "1" },
      appCapabilities: {},
      protocolVersion: "2026-01-26",
    },
  });
  await settle(fixture);
  dispatchFrameMessage(frame, {
    jsonrpc: "2.0",
    method: "ui/notifications/initialized",
    params: {},
  });
  await settle(fixture);

  return { fixture, frame, postMessage };
}

test("loads the resource through the selected agent and boots the sandbox", async () => {
  configureTestingModule();
  const agent = createAgent();
  const { fixture, frame, postMessage } = await bootWidget(agent);

  expect(agent.runAgent).toHaveBeenCalledWith({
    forwardedProps: {
      __proxiedMCPRequest: {
        serverHash: "server-hash",
        serverId: "demo",
        method: "resources/read",
        params: { uri: "ui://demo/widget.html" },
      },
    },
  });
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
  expect(frame.srcdoc).toContain("Content-Security-Policy");
  expect(postMessage).toHaveBeenCalledWith(
    expect.objectContaining({
      jsonrpc: "2.0",
      method: "ui/notifications/sandbox-resource-ready",
      params: {
        html: "<h1>MCP App</h1>",
        sandbox: "allow-scripts allow-forms",
      },
    }),
    "*",
  );
  expect(postMessage).toHaveBeenCalledWith(
    {
      jsonrpc: "2.0",
      method: "ui/notifications/tool-input",
      params: { arguments: snapshot.toolInput },
    },
    "*",
  );
  expect(postMessage).toHaveBeenCalledWith(
    {
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: snapshot.result,
    },
    "*",
  );
  expect(fixture.nativeElement.querySelector("[role='status']")).toBeNull();
});

test("decodes UTF-8 resource blobs without corrupting text", async () => {
  configureTestingModule();
  const agent = createAgent();
  const html = "<h1>Héllo 👋</h1>";
  const bytes = new TextEncoder().encode(html);
  const blob = btoa(String.fromCharCode(...bytes));
  agent.runAgent.mockResolvedValueOnce({
    result: {
      contents: [
        {
          uri: snapshot.resourceUri,
          mimeType: "text/html",
          blob,
        },
      ],
    },
    newMessages: [],
  });

  const { postMessage } = await bootWidget(agent);

  expect(postMessage).toHaveBeenCalledWith(
    expect.objectContaining({
      method: "ui/notifications/sandbox-resource-ready",
      params: expect.objectContaining({ html }),
    }),
    "*",
  );
});

test("preserves the sandbox across equivalent activity snapshot updates", async () => {
  configureTestingModule();
  const agent = createAgent();
  const { fixture, frame } = await bootWidget(agent);
  const initialSrcdoc = frame.srcdoc;

  fixture.componentRef.setInput("data", {
    ...snapshot,
    result: { content: [{ type: "text", text: "done" }] },
    toolInput: { city: "Paris" },
  });
  await settle(fixture);

  expect(agent.runAgent).toHaveBeenCalledTimes(1);
  expect(frame.srcdoc).toBe(initialSrcdoc);
});

test("accepts JSON-RPC only from the exact iframe window", async () => {
  configureTestingModule();
  const agent = createAgent();
  const { frame, postMessage } = await bootWidget(agent);
  postMessage.mockClear();

  dispatchFrameMessage(
    frame,
    { jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} },
    window,
  );
  dispatchFrameMessage(frame, { id: 2, method: "ui/initialize", params: {} });
  dispatchFrameMessage(frame, {
    jsonrpc: "2.0",
    id: 3,
    method: "ui/initialize",
    params: {},
  });

  await waitFor(
    () => postMessage.mock.calls.length > 0,
    "initialize response missing",
  );
  expect(postMessage).toHaveBeenCalledTimes(1);
  expect(postMessage).toHaveBeenCalledWith(
    expect.objectContaining({ jsonrpc: "2.0", id: 3 }),
    "*",
  );
  expect(frame.getAttribute("data-mcp-app-initialized")).toBe("true");
});

test("proxies tool calls through the selected agent", async () => {
  configureTestingModule();
  const agent = createAgent();
  const { frame, postMessage } = await bootWidget(agent);
  postMessage.mockClear();

  dispatchFrameMessage(frame, {
    jsonrpc: "2.0",
    id: "tool-1",
    method: "tools/call",
    params: { name: "weather", arguments: { city: "Paris" } },
  });
  await waitFor(
    () => agent.runAgent.mock.calls.length === 2,
    "tool did not run",
  );
  await Promise.resolve();

  expect(agent.runAgent.mock.calls[1]?.[0]).toEqual({
    forwardedProps: {
      __proxiedMCPRequest: {
        serverHash: "server-hash",
        serverId: "demo",
        method: "tools/call",
        params: { name: "weather", arguments: { city: "Paris" } },
      },
    },
  });
  expect(postMessage).toHaveBeenCalledWith(
    expect.objectContaining({ jsonrpc: "2.0", id: "tool-1" }),
    "*",
  );
});

test("acknowledges UI messages and runs same-thread follow-ups through core", async () => {
  const runFollowUp = vi.fn(async () => ({
    result: undefined,
    newMessages: [],
  }));
  configureTestingModule(runFollowUp);
  const agent = createAgent();
  const { frame, postMessage } = await bootWidget(agent);
  postMessage.mockClear();

  dispatchFrameMessage(frame, {
    jsonrpc: "2.0",
    id: "message-1",
    method: "ui/message",
    params: {
      role: "user",
      content: [{ type: "text", text: "Book it" }],
      followUp: true,
    },
  });
  await waitFor(
    () => runFollowUp.mock.calls.length === 1,
    "follow-up did not run",
  );

  expect(agent.addMessage).toHaveBeenCalledWith(
    expect.objectContaining({ role: "user", content: "Book it" }),
  );
  expect(postMessage).toHaveBeenCalledWith(
    { jsonrpc: "2.0", id: "message-1", result: { isError: false } },
    "*",
  );
  expect(runFollowUp).toHaveBeenCalledWith({ agent });
});

test("drops a queued UI follow-up after its agent switches threads", async () => {
  const runFollowUp = vi.fn(async () => ({
    result: undefined,
    newMessages: [],
  }));
  configureTestingModule(runFollowUp);
  const agent = createAgent();
  const { frame } = await bootWidget(agent);
  agent.isRunning = true;

  dispatchFrameMessage(frame, {
    jsonrpc: "2.0",
    id: "message-1",
    method: "ui/message",
    params: {
      role: "user",
      content: [{ type: "text", text: "Do not leak me" }],
      followUp: true,
    },
  });
  // AppBridge dispatch is asynchronous; switch after the request was queued.
  await waitFor(
    () => agent.addMessage.mock.calls.length === 1,
    "message was not handled",
  );
  agent.threadId = "thread-2";
  agent.finishRun();
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(runFollowUp).not.toHaveBeenCalled();
});

test("rejects unsafe open-link schemes without opening a window", async () => {
  configureTestingModule();
  const agent = createAgent();
  const { frame, postMessage } = await bootWidget(agent);
  const open = vi.spyOn(window, "open").mockImplementation(() => null);
  postMessage.mockClear();

  dispatchFrameMessage(frame, {
    jsonrpc: "2.0",
    id: "unsafe-link",
    method: "ui/open-link",
    params: { url: "javascript:alert(document.cookie)" },
  });

  await waitFor(
    () => postMessage.mock.calls.length > 0,
    "open-link response missing",
  );
  expect(open).not.toHaveBeenCalled();
  expect(postMessage).toHaveBeenCalledWith(
    expect.objectContaining({
      id: "unsafe-link",
      result: { isError: true },
    }),
    "*",
  );
  open.mockRestore();
});

test("matches the React SDK sandbox and resource CSP contract", async () => {
  configureTestingModule();
  const agent = createAgent();
  agent.runAgent.mockResolvedValueOnce({
    result: {
      contents: [
        {
          uri: snapshot.resourceUri,
          text: "<h1>MCP App</h1>",
          _meta: {
            ui: {
              csp: {
                resourceDomains: ["https://cdn.example.com"],
              },
            },
          },
        },
      ],
    },
    newMessages: [],
  });
  const fixture = TestBed.createComponent(CopilotMCPAppsWidget);
  fixture.componentRef.setInput("data", snapshot);
  fixture.componentRef.setInput("agent", agent);
  await settle(fixture);
  const frame = fixture.nativeElement.querySelector<HTMLIFrameElement>(
    "[data-testid='mcp-app-iframe']",
  );
  if (!frame?.contentWindow) throw new Error("MCP Apps iframe was not created");
  await waitFor(() => Boolean(frame.srcdoc), "sandbox proxy was not installed");
  const postMessage = vi.spyOn(frame.contentWindow, "postMessage");
  dispatchFrameMessage(frame, {
    jsonrpc: "2.0",
    method: "ui/notifications/sandbox-proxy-ready",
    params: {},
  });
  await settle(fixture);

  const resourceReady = postMessage.mock.calls.find(
    ([message]) =>
      (message as { method?: string }).method ===
      "ui/notifications/sandbox-resource-ready",
  )?.[0];

  expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
  expect(frame.getAttribute("src")).toBeNull();
  expect(frame.srcdoc).toContain(
    "script-src 'self' 'wasm-unsafe-eval' 'unsafe-inline' 'unsafe-eval' blob: data: http://localhost:* https://localhost:* https://cdn.example.com",
  );
  expect(frame.srcdoc).toContain(
    'inner.setAttribute("sandbox","allow-scripts allow-forms")',
  );
  expect(resourceReady).toEqual({
    jsonrpc: "2.0",
    method: "ui/notifications/sandbox-resource-ready",
    params: { html: "<h1>MCP App</h1>", sandbox: "allow-scripts allow-forms" },
  });
});

test("restores allow-same-origin with allowSameOriginFallback", async () => {
  configureTestingModule(undefined, undefined, undefined, true);
  const { frame, postMessage } = await bootWidget(createAgent());

  const sameOrigin = "allow-scripts allow-same-origin allow-forms";
  expect(frame.getAttribute("sandbox")).toBe(sameOrigin);
  expect(postMessage).toHaveBeenCalledWith(
    expect.objectContaining({
      method: "ui/notifications/sandbox-resource-ready",
      params: { html: "<h1>MCP App</h1>", sandbox: sameOrigin },
    }),
    "*",
  );
});

test("shows accessible loading and missing-resource errors", async () => {
  configureTestingModule();
  const agent = createAgent();
  agent.runAgent.mockResolvedValueOnce({
    result: { contents: [] },
    newMessages: [],
  });
  const fixture = TestBed.createComponent(CopilotMCPAppsWidget);
  fixture.componentRef.setInput("data", snapshot);
  fixture.componentRef.setInput("agent", agent);

  fixture.detectChanges();
  expect(
    fixture.nativeElement.querySelector("[role='status']")?.textContent,
  ).toContain("Loading MCP App");
  await settle(fixture);
  await waitFor(
    () => Boolean(fixture.nativeElement.querySelector("[role='alert']")),
    "missing resource error was not shown",
  );

  expect(
    fixture.nativeElement.querySelector("[role='alert']")?.textContent,
  ).toContain("No resource content in response");
});

test("shows an accessible error when the sandbox handshake times out", async () => {
  configureTestingModule(undefined, 30_000, 5);
  const agent = createAgent();
  const fixture = TestBed.createComponent(CopilotMCPAppsWidget);
  fixture.componentRef.setInput("data", snapshot);
  fixture.componentRef.setInput("agent", agent);
  await settle(fixture);
  await new Promise((resolve) => setTimeout(resolve, 10));
  fixture.detectChanges();

  expect(
    fixture.nativeElement.querySelector("[role='alert']")?.textContent,
  ).toContain("Timed out after 5ms waiting for the MCP App sandbox");
});

test("renders through the built-in activity config and passes the agent", async () => {
  configureTestingModule();
  const agent = createAgent();
  const fixture = TestBed.createComponent(CopilotMCPAppsActivityRenderer);
  fixture.componentRef.setInput("activityType", "mcp-apps");
  fixture.componentRef.setInput("content", snapshot);
  fixture.componentRef.setInput("message", {
    id: "activity-1",
    role: "activity",
    activityType: "mcp-apps",
    content: snapshot,
  });
  fixture.componentRef.setInput("agent", agent);
  await settle(fixture);

  expect(
    fixture.nativeElement.querySelector("copilot-mcp-apps-widget"),
  ).not.toBeNull();
  expect(mcpAppsActivityRendererConfig.activityType).toBe("mcp-apps");
  expect(mcpAppsActivityRendererConfig.component).toBe(
    CopilotMCPAppsActivityRenderer,
  );
});

test("provideMCPApps registers a lower-precedence built-in renderer", () => {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideCopilotKit({
        renderActivityMessages: [
          {
            activityType: "mcp-apps",
            content: anyActivityContentSchema,
            component: CustomMCPAppsRenderer,
          },
        ],
      }),
      provideMCPApps(),
    ],
  });

  const renderers = TestBed.inject(CopilotKit)
    .activityMessageRenderConfigs()
    .filter((renderer) => renderer.activityType === "mcp-apps");

  expect(renderers.map((renderer) => renderer.component)).toEqual([
    CustomMCPAppsRenderer,
    CopilotMCPAppsActivityRenderer,
  ]);
});

test("forwards changed results without reloading the sandbox", async () => {
  configureTestingModule();
  const agent = createAgent();
  const { fixture, frame, postMessage } = await bootWidget(agent);
  const srcdoc = frame.srcdoc;
  postMessage.mockClear();
  const result = {
    content: [{ type: "text", text: "updated" }],
    _meta: { private: true },
  };
  fixture.componentRef.setInput("data", { ...snapshot, result });
  await settle(fixture);
  expect(agent.runAgent).toHaveBeenCalledTimes(1);
  expect(frame.srcdoc).toBe(srcdoc);
  expect(postMessage).toHaveBeenCalledWith(
    expect.objectContaining({
      method: "ui/notifications/tool-result",
      params: result,
    }),
    "*",
  );
});

test("rejects a single resource with the wrong URI", async () => {
  configureTestingModule();
  const agent = createAgent();
  agent.runAgent.mockResolvedValueOnce({
    result: { contents: [{ uri: "ui://wrong", text: "wrong" }] },
    newMessages: [],
  });
  const fixture = TestBed.createComponent(CopilotMCPAppsWidget);
  fixture.componentRef.setInput("data", snapshot);
  fixture.componentRef.setInput("agent", agent);
  await settle(fixture);
  await waitFor(
    () => Boolean(fixture.nativeElement.querySelector("[role=alert]")),
    "missing error",
  );
  expect(fixture.nativeElement.querySelector("iframe").srcdoc).toBe("");
});

test("retains the positive finite height clamp", async () => {
  configureTestingModule();
  const { fixture, frame } = await bootWidget(createAgent());
  dispatchFrameMessage(frame, {
    jsonrpc: "2.0",
    method: "ui/notifications/size-changed",
    params: { height: 6000 },
  });
  await settle(fixture);
  expect(frame.style.height).toBe("5000px");
  dispatchFrameMessage(frame, {
    jsonrpc: "2.0",
    method: "ui/notifications/size-changed",
    params: { height: -2 },
  });
  await settle(fixture);
  expect(frame.style.height).toBe("5000px");
});

test("cancels a queued follow-up when the widget is destroyed", async () => {
  const runFollowUp = vi.fn(async () => ({
    result: undefined,
    newMessages: [],
  }));
  configureTestingModule(runFollowUp);
  const agent = createAgent();
  const { fixture, frame } = await bootWidget(agent);
  agent.isRunning = true;
  dispatchFrameMessage(frame, {
    jsonrpc: "2.0",
    id: "queued",
    method: "ui/message",
    params: { content: [{ type: "text", text: "hello" }] },
  });
  await waitFor(
    () => agent.addMessage.mock.calls.length === 1,
    "message was not queued",
  );
  fixture.destroy();
  agent.finishRun();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(runFollowUp).not.toHaveBeenCalled();
});

test("uses the shared metadata follow-up extension", async () => {
  const runFollowUp = vi.fn(async () => ({
    result: undefined,
    newMessages: [],
  }));
  configureTestingModule(runFollowUp);
  const agent = createAgent();
  const { fixture, frame } = await bootWidget(agent);
  dispatchFrameMessage(frame, {
    jsonrpc: "2.0",
    id: "meta",
    method: "ui/message",
    params: {
      content: [{ type: "text", text: "hello" }],
      _meta: { copilotkit: { role: "assistant", followUp: false } },
    },
  });
  await settle(fixture);
  expect(agent.addMessage).toHaveBeenCalledWith(
    expect.objectContaining({ role: "assistant", content: "hello" }),
  );
  expect(runFollowUp).not.toHaveBeenCalled();
});

test("reads store updates by message id and recovers from invalid content", async () => {
  configureTestingModule();
  const agent = createAgent();
  const activity = {
    id: "act-1",
    role: "activity" as const,
    activityType: "mcp-apps",
    content: snapshot,
  };
  agent.messages = [activity];
  const { fixture, frame, postMessage } = await bootWidget(agent, "act-1");
  const listener = vi
    .mocked(agent.subscribe)
    .mock.calls.map(([callbacks]) => callbacks)
    .find((callbacks) => callbacks.onMessagesChanged);
  expect(listener).toBeDefined();
  const emit = (content: unknown) => {
    agent.messages = [{ ...activity, content: content as typeof snapshot }];
    listener!.onMessagesChanged!({ messages: agent.messages } as Parameters<
      NonNullable<typeof listener.onMessagesChanged>
    >[0]);
  };
  postMessage.mockClear();
  emit({ ...snapshot, result: { content: [{ type: "unknown" }] } });
  await settle(fixture);
  expect(fixture.nativeElement.querySelector("[role=alert]")).not.toBeNull();
  const result = { content: [{ type: "text", text: "recovered" }] };
  emit({ ...snapshot, result });
  await settle(fixture);
  expect(fixture.nativeElement.querySelector("[role=alert]")).toBeNull();
  expect(frame.srcdoc).toContain("sandbox-proxy-ready");
  expect(agent.runAgent).toHaveBeenCalledTimes(1);
  expect(postMessage).toHaveBeenCalledWith(
    expect.objectContaining({
      method: "ui/notifications/tool-result",
      params: result,
    }),
    "*",
  );
});

test("reports failed follow-ups through the Angular error UI", async () => {
  configureTestingModule(
    vi.fn(async () => {
      throw new Error("follow-up failed");
    }),
  );
  const { fixture, frame } = await bootWidget(createAgent());
  dispatchFrameMessage(frame, {
    jsonrpc: "2.0",
    id: "failure",
    method: "ui/message",
    params: { content: [{ type: "text", text: "hello" }] },
  });
  await settle(fixture);
  expect(
    fixture.nativeElement.querySelector("[role=alert]")?.textContent,
  ).toContain("follow-up failed");
  expect(frame.srcdoc).toBe("");
});

test.each([0, -1, Infinity, NaN])(
  "rejects invalid idle timeouts: %s",
  (idleTimeoutMs) => {
    expect(() => provideMCPApps({ idleTimeoutMs })).toThrow(/positive finite/);
  },
);

test("names the missing packages when the MCP Apps bridge cannot be loaded", async () => {
  // The bridge is imported lazily. A raw module-resolution failure ("Failed to
  // fetch dynamically imported module...") tells a user nothing about what to
  // install, so the widget must translate it into the same actionable message
  // React and Vue already show.
  vi.doMock("@copilotkit/mcp-apps-renderer", () => {
    throw new Error("Failed to fetch dynamically imported module");
  });
  try {
    configureTestingModule();
    const agent = createAgent();
    const fixture = TestBed.createComponent(CopilotMCPAppsWidget);
    fixture.componentRef.setInput("data", snapshot);
    fixture.componentRef.setInput("agent", agent);
    await settle(fixture);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await settle(fixture);

    const alert: HTMLElement | null =
      fixture.nativeElement.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain(
      "MCP Apps require '@copilotkit/mcp-apps-renderer'",
    );
    expect(alert?.textContent).toContain("@modelcontextprotocol/ext-apps");
    expect(alert?.textContent).toContain("Reinstall your dependencies");
  } finally {
    vi.doUnmock("@copilotkit/mcp-apps-renderer");
  }
});

// ---------------------------------------------------------------------------
// Adaptation of react-core's `MCPAppsProxy.e2e.test.tsx`.
//
// Angular now speaks the protocol through the same shared session as React, so
// the negotiation and proxy-error contracts must be verified here too - the
// existing Angular suite covered the happy paths and its own UI guarantees, not
// these. Case names are kept word-for-word with React where the behaviour is
// identical; the two intentional divergences are called out inline.
// ---------------------------------------------------------------------------

test("negotiates and returns the host context for a well-formed initialize", async () => {
  configureTestingModule();
  const agent = createAgent();
  const { frame, postMessage } = await bootWidget(agent);

  postMessage.mockClear();
  dispatchFrameMessage(frame, {
    jsonrpc: "2.0",
    id: "init-ok",
    method: "ui/initialize",
    params: {
      appInfo: { name: "test-widget", version: "1.0.0" },
      appCapabilities: {},
      protocolVersion: "2026-01-26",
    },
  });
  await waitFor(
    () =>
      postMessage.mock.calls.some(
        ([message]) => (message as { id?: string })?.id === "init-ok",
      ),
    "initialize was never answered",
  );

  const response = postMessage.mock.calls
    .map(([message]) => message as Record<string, any>)
    .find((message) => message?.id === "init-ok");
  expect(response?.error).toBeUndefined();
  expect(response?.result?.protocolVersion).toBe("2026-01-26");
  expect(response?.result?.hostContext).toMatchObject({ platform: "web" });
});

test("rejects an initialize that omits required fields with -32603", async () => {
  configureTestingModule();
  const agent = createAgent();
  const { frame, postMessage } = await bootWidget(agent);

  postMessage.mockClear();
  dispatchFrameMessage(frame, {
    jsonrpc: "2.0",
    id: "init-bad",
    method: "ui/initialize",
    params: {},
  });
  await waitFor(
    () =>
      postMessage.mock.calls.some(
        ([message]) => (message as { id?: string })?.id === "init-bad",
      ),
    "invalid initialize was never answered",
  );

  const response = postMessage.mock.calls
    .map(([message]) => message as Record<string, any>)
    .find((message) => message?.id === "init-bad");
  expect(response?.error?.code).toBe(-32603);
});

test("returns the host protocol version, not the widget's, when they differ", async () => {
  configureTestingModule();
  const agent = createAgent();
  const { frame, postMessage } = await bootWidget(agent);

  postMessage.mockClear();
  // "2025-06-18" is what Angular's hand-rolled router used to hardcode before
  // the migration: the bridge answers with its own version instead of echoing.
  dispatchFrameMessage(frame, {
    jsonrpc: "2.0",
    id: "init-version",
    method: "ui/initialize",
    params: {
      appInfo: { name: "legacy-widget", version: "1.0.0" },
      appCapabilities: {},
      protocolVersion: "2025-06-18",
    },
  });
  await waitFor(
    () =>
      postMessage.mock.calls.some(
        ([message]) => (message as { id?: string })?.id === "init-version",
      ),
    "legacy initialize was never answered",
  );

  const response = postMessage.mock.calls
    .map(([message]) => message as Record<string, any>)
    .find((message) => message?.id === "init-version");
  expect(response?.result?.protocolVersion).toBe("2026-01-26");
});

test("returns a JSON-RPC error when the agent throws during tools/call", async () => {
  configureTestingModule();
  const agent = createAgent();
  const { frame, postMessage } = await bootWidget(agent);

  agent.runAgent.mockRejectedValueOnce(new Error("agent exploded"));
  postMessage.mockClear();
  dispatchFrameMessage(frame, {
    jsonrpc: "2.0",
    id: "call-fails",
    method: "tools/call",
    params: { name: "do_thing", arguments: {} },
  });
  await waitFor(
    () =>
      postMessage.mock.calls.some(
        ([message]) => (message as { id?: string })?.id === "call-fails",
      ),
    "failing tools/call was never answered",
  );

  // The widget gets an explicit error rather than waiting forever.
  const response = postMessage.mock.calls
    .map(([message]) => message as Record<string, any>)
    .find((message) => message?.id === "call-fails");
  expect(response?.error).toBeDefined();
});

test("calls window.open with the correct URL when the iframe sends ui/open-link", async () => {
  configureTestingModule();
  const agent = createAgent();
  const { frame } = await bootWidget(agent);
  const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

  dispatchFrameMessage(frame, {
    jsonrpc: "2.0",
    id: "open-ok",
    method: "ui/open-link",
    params: { url: "https://example.com/docs" },
  });
  await waitFor(
    () => openSpy.mock.calls.length > 0,
    "open-link was never opened",
  );

  expect(openSpy).toHaveBeenCalledWith(
    "https://example.com/docs",
    "_blank",
    "noopener,noreferrer",
  );
  openSpy.mockRestore();
});

test("allows a custom-scheme deep link (only script/HTML schemes are blocked)", async () => {
  // Angular used to opt into an https-only policy here. The frontends now share
  // ONE link policy, so this case is word-for-word React's: a deep link hands
  // off to an OS handler and is not a script-execution vector.
  configureTestingModule();
  const agent = createAgent();
  const { frame } = await bootWidget(agent);
  const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

  dispatchFrameMessage(frame, {
    jsonrpc: "2.0",
    id: "deep-link",
    method: "ui/open-link",
    params: { url: "myapp://open/thing" },
  });
  await waitFor(
    () => openSpy.mock.calls.length > 0,
    "custom-scheme deep link was never opened",
  );

  expect(openSpy).toHaveBeenCalledWith(
    "myapp://open/thing",
    "_blank",
    "noopener,noreferrer",
  );
  openSpy.mockRestore();
});

// ---------------------------------------------------------------------------
// ui/request-display-mode: the Angular surface. The negotiation itself is
// proven at the shared-package level; these cases prove the <dialog> surface,
// the host-initiated exits and that the widget is told about each change.
// ---------------------------------------------------------------------------

// The fullscreen gate is page-wide: a previous test's Escape or exit must not
// decide the next one.
beforeEach(() => {
  ɵresetFullscreenGate();
});

function outgoingMessages(
  postMessage: ReturnType<typeof vi.spyOn>,
): Array<Record<string, any>> {
  return postMessage.mock.calls.map(
    ([message]) => message as Record<string, any>,
  );
}

function contextChanges(
  postMessage: ReturnType<typeof vi.spyOn>,
): Array<Record<string, any>> {
  return outgoingMessages(postMessage)
    .filter((m) => m?.method === "ui/notifications/host-context-changed")
    .map((m) => m.params);
}

async function requestDisplayMode(
  fixture: { whenStable: () => Promise<unknown>; detectChanges: () => void },
  frame: HTMLIFrameElement,
  id: string,
  mode: string,
): Promise<void> {
  // The request follows a user action in the widget, which gives its iframe
  // the focus: fullscreen is only granted on a gesture there.
  frame.focus();
  dispatchFrameMessage(frame, {
    jsonrpc: "2.0",
    id,
    method: "ui/request-display-mode",
    params: { mode },
  });
  await settle(fixture);
  await settle(fixture);
}

const exitFullscreenButton = (fixture: { nativeElement: HTMLElement }) =>
  fixture.nativeElement.querySelector<HTMLButtonElement>(
    "button[aria-label='Exit fullscreen']",
  );

test("advertises displayMode and availableDisplayModes at ui/initialize", async () => {
  configureTestingModule();
  const agent = createAgent();
  const { postMessage } = await bootWidget(agent);

  const response = outgoingMessages(postMessage).find(
    (m) => m?.id === "initialize" && "result" in m,
  );
  expect(response?.result?.hostContext).toMatchObject({
    displayMode: "inline",
    availableDisplayModes: ["inline", "fullscreen"],
  });
});

test("refuses fullscreen when the user's last gesture was on the host page", async () => {
  configureTestingModule();
  const agent = createAgent();
  const { fixture, frame, postMessage } = await bootWidget(agent);

  // A key press in the host page (the chat composer) activates the whole
  // page; a widget asking right then, even with the focus, must not get
  // fullscreen.
  document.body.dispatchEvent(
    new KeyboardEvent("keydown", { key: "a", bubbles: true }),
  );
  await requestDisplayMode(fixture, frame, "fs-host", "fullscreen");

  const response = outgoingMessages(postMessage).find(
    (m) => m?.id === "fs-host" && "result" in m,
  );
  expect(response?.result).toEqual({ mode: "inline" });
  expect(exitFullscreenButton(fixture)).toBeNull();
});

test("grants fullscreen and replies with the applied mode", async () => {
  configureTestingModule();
  const agent = createAgent();
  const { fixture, frame, postMessage } = await bootWidget(agent);

  await requestDisplayMode(fixture, frame, "fs", "fullscreen");

  const response = outgoingMessages(postMessage).find(
    (m) => m?.id === "fs" && "result" in m,
  );
  expect(response?.result).toEqual({ mode: "fullscreen" });
  expect(exitFullscreenButton(fixture)).not.toBeNull();
  // Focus lands on the host's exit button, so Escape works right away.
  expect(document.activeElement).toBe(exitFullscreenButton(fixture));
  const dialog = frame.closest("dialog");
  expect(dialog?.getAttribute("data-mcp-app-display-mode")).toBe("fullscreen");
  expect(
    dialog?.classList.contains("copilot-mcp-apps-container--fullscreen"),
  ).toBe(true);
  expect(frame.style.height).toBe("100%");
  // Entering fullscreen advertises the surface the widget gets.
  expect(contextChanges(postMessage)).toEqual([
    {
      displayMode: "fullscreen",
      containerDimensions: {
        width: expect.any(Number),
        height: expect.any(Number),
      },
    },
  ]);
});

test("returns the current mode for the unsupported pip mode", async () => {
  configureTestingModule();
  const agent = createAgent();
  const { fixture, frame, postMessage } = await bootWidget(agent);

  await requestDisplayMode(fixture, frame, "pip", "pip");

  const response = outgoingMessages(postMessage).find(
    (m) => m?.id === "pip" && "result" in m,
  );
  expect(response?.result).toEqual({ mode: "inline" });
  expect(exitFullscreenButton(fixture)).toBeNull();
  expect(contextChanges(postMessage)).toHaveLength(0);
});

test("returns the CURRENT mode (not inline) when an unavailable mode is requested", async () => {
  configureTestingModule();
  const agent = createAgent();
  const { fixture, frame, postMessage } = await bootWidget(agent);
  await requestDisplayMode(fixture, frame, "fs", "fullscreen");

  await requestDisplayMode(fixture, frame, "pip", "pip");

  // An unavailable request must not switch and answers with the mode still
  // applied, so the surface stays fullscreen.
  const response = outgoingMessages(postMessage).find(
    (m) => m?.id === "pip" && "result" in m,
  );
  expect(response?.result).toEqual({ mode: "fullscreen" });
  expect(exitFullscreenButton(fixture)).not.toBeNull();
});

test("grants fullscreen when the View declares it in appCapabilities", async () => {
  configureTestingModule();
  const agent = createAgent();
  const { fixture, frame, postMessage } = await bootWidget(agent);
  dispatchFrameMessage(frame, {
    jsonrpc: "2.0",
    id: "init-both",
    method: "ui/initialize",
    params: {
      appInfo: { name: "test", version: "1" },
      appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] },
      protocolVersion: "2026-01-26",
    },
  });
  await settle(fixture);

  await requestDisplayMode(fixture, frame, "fs", "fullscreen");

  const response = outgoingMessages(postMessage).find(
    (m) => m?.id === "fs" && "result" in m,
  );
  expect(response?.result).toEqual({ mode: "fullscreen" });
  expect(exitFullscreenButton(fixture)).not.toBeNull();
  expect(contextChanges(postMessage).map((p) => p.displayMode)).toContain(
    "fullscreen",
  );
});

test("emits host-context-changed for widget-initiated changes (fullscreen then inline)", async () => {
  configureTestingModule();
  const agent = createAgent();
  const { fixture, frame, postMessage } = await bootWidget(agent);

  await requestDisplayMode(fixture, frame, "fs", "fullscreen");
  await requestDisplayMode(fixture, frame, "back", "inline");

  const response = outgoingMessages(postMessage).find(
    (m) => m?.id === "back" && "result" in m,
  );
  expect(response?.result).toEqual({ mode: "inline" });
  expect(exitFullscreenButton(fixture)).toBeNull();
  // The app SDK caches host context from the notification, not from the
  // response, so a widget-initiated change must also emit it; inline carries
  // no dimensions.
  const changes = contextChanges(postMessage);
  expect(changes.map((p) => p.displayMode)).toEqual(["fullscreen", "inline"]);
  expect(changes[0].containerDimensions).toEqual({
    width: expect.any(Number),
    height: expect.any(Number),
  });
  expect(changes[1].containerDimensions).toBeUndefined();
});

test("shows a close button in fullscreen; clicking it exits and notifies the widget", async () => {
  configureTestingModule();
  const agent = createAgent();
  const { fixture, frame, postMessage } = await bootWidget(agent);
  dispatchFrameMessage(frame, {
    jsonrpc: "2.0",
    method: "ui/notifications/size-changed",
    params: { height: 240 },
  });
  await settle(fixture);
  expect(frame.style.height).toBe("240px");
  await requestDisplayMode(fixture, frame, "fs", "fullscreen");
  expect(frame.style.height).toBe("100%");

  exitFullscreenButton(fixture)!.click();
  await settle(fixture);
  await settle(fixture);

  expect(exitFullscreenButton(fixture)).toBeNull();
  expect(
    frame.closest("dialog")?.getAttribute("data-mcp-app-display-mode"),
  ).toBe("inline");
  expect(frame.style.height).toBe("240px");
  // The inline surface is a width measured on a laid-out ancestor; jsdom lays
  // nothing out, so the exit notification carries the mode alone.
  expect(contextChanges(postMessage)).toEqual([
    expect.objectContaining({ displayMode: "fullscreen" }),
    { displayMode: "inline" },
  ]);
});

test("exits fullscreen on Escape and notifies the widget", async () => {
  configureTestingModule();
  const agent = createAgent();
  const { fixture, frame, postMessage } = await bootWidget(agent);
  await requestDisplayMode(fixture, frame, "fs", "fullscreen");
  expect(exitFullscreenButton(fixture)).not.toBeNull();

  // Escape on a modal <dialog> fires `cancel`; jsdom does not derive it from
  // a keydown, so dispatch what the browser would.
  frame
    .closest("dialog")!
    .dispatchEvent(new Event("cancel", { cancelable: true }));
  await settle(fixture);
  await settle(fixture);

  expect(exitFullscreenButton(fixture)).toBeNull();
  expect(contextChanges(postMessage).map((p) => p.displayMode)).toEqual([
    "fullscreen",
    "inline",
  ]);
});

test("does not switch to a mode the View did not declare in appCapabilities", async () => {
  configureTestingModule();
  const agent = createAgent();
  const { fixture, frame, postMessage } = await bootWidget(agent);
  // A second initialize replaces the declared capabilities on the bridge.
  dispatchFrameMessage(frame, {
    jsonrpc: "2.0",
    id: "init-inline-only",
    method: "ui/initialize",
    params: {
      appInfo: { name: "test", version: "1" },
      appCapabilities: { availableDisplayModes: ["inline"] },
      protocolVersion: "2026-01-26",
    },
  });
  await settle(fixture);

  await requestDisplayMode(fixture, frame, "fs", "fullscreen");

  const response = outgoingMessages(postMessage).find(
    (m) => m?.id === "fs" && "result" in m,
  );
  expect(response?.result).toEqual({ mode: "inline" });
  expect(exitFullscreenButton(fixture)).toBeNull();
  expect(contextChanges(postMessage)).toHaveLength(0);
});

test("restores the inline height, not a size reported in fullscreen, when leaving fullscreen", async () => {
  configureTestingModule();
  const agent = createAgent();
  const { fixture, frame, postMessage } = await bootWidget(agent);
  const reportSize = async (height: number) => {
    dispatchFrameMessage(frame, {
      jsonrpc: "2.0",
      method: "ui/notifications/size-changed",
      params: { height },
    });
    await settle(fixture);
  };
  await reportSize(300);
  expect(frame.style.height).toBe("300px");

  await requestDisplayMode(fixture, frame, "fs", "fullscreen");
  // The widget re-laid itself out for the viewport and reported that size.
  await reportSize(800);
  expect(frame.style.height).toBe("100%");
  exitFullscreenButton(fixture)!.click();
  await settle(fixture);
  await settle(fixture);

  // Both the DOM and the context the widget received describe the inline
  // surface, not the fullscreen-era size.
  expect(frame.style.height).toBe("300px");
  const changes = contextChanges(postMessage);
  expect(changes[changes.length - 1]).toEqual({ displayMode: "inline" });
});

test("labels the surface in both modes, inline as a group and fullscreen as a dialog", async () => {
  configureTestingModule();
  const agent = createAgent();
  const { fixture, frame } = await bootWidget(agent);
  const dialog = frame.closest("dialog")!;
  expect(dialog.getAttribute("aria-label")).toBe("Interactive MCP application");
  // Inline the widget is chat content, not a dialog, and the closed dialog
  // was never opened (so it never took the focus).
  expect(dialog.getAttribute("role")).toBe("group");
  expect(dialog.open).toBe(false);

  await requestDisplayMode(fixture, frame, "fs", "fullscreen");

  expect(dialog.getAttribute("aria-label")).toBe(
    "Interactive MCP application, fullscreen",
  );
  expect(dialog.hasAttribute("role")).toBe(false);
  expect(dialog.open).toBe(true);
});

test("locks the background scroll while fullscreen and restores it on exit", async () => {
  configureTestingModule();
  document.body.style.overflow = "";
  const agent = createAgent();
  const { fixture, frame } = await bootWidget(agent);

  await requestDisplayMode(fixture, frame, "fs", "fullscreen");
  expect(document.body.style.overflow).toBe("hidden");

  exitFullscreenButton(fixture)!.click();
  await settle(fixture);
  await settle(fixture);
  expect(document.body.style.overflow).toBe("");
});

// ---------------------------------------------------------------------------
// ui/update-model-context: once the app opted in with `modelContext`, the
// Angular widget hands its core to the shared session, which stores the
// widget's state for the next runs of its thread.
// ---------------------------------------------------------------------------

/** Opted in unless told otherwise; `{}` passes no `modelContext` at all. */
function configureWithRealCore(
  core: CopilotKitCore,
  config: Parameters<typeof provideMCPApps>[0] = { modelContext: true },
): void {
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideMCPApps(config),
      { provide: CopilotKit, useValue: { core } },
    ],
  });
}

async function frameRequest(
  fixture: { whenStable: () => Promise<unknown>; detectChanges: () => void },
  frame: HTMLIFrameElement,
  postMessage: ReturnType<typeof vi.spyOn>,
  id: string,
  method: string,
  params: Record<string, unknown>,
): Promise<Record<string, any> | undefined> {
  dispatchFrameMessage(frame, { jsonrpc: "2.0", id, method, params });
  await settle(fixture);
  await waitFor(
    () =>
      postMessage.mock.calls.some(
        ([message]) => (message as { id?: string })?.id === id,
      ),
    `${method} was never answered`,
  );
  return postMessage.mock.calls
    .map(([message]) => message as Record<string, any>)
    .find((message) => message?.id === id);
}

test("announces updateModelContext when the core stores model context", async () => {
  const core = new CopilotKitCore({});
  configureWithRealCore(core);
  const agent = createAgent();
  (agent as { agentId?: string }).agentId = "agent-1";
  const { fixture, frame, postMessage } = await bootWidget(agent);

  const response = await frameRequest(
    fixture,
    frame,
    postMessage,
    "init-umc",
    "ui/initialize",
    {
      appInfo: { name: "test", version: "1" },
      appCapabilities: {},
      protocolVersion: "2026-01-26",
    },
  );

  expect(response?.result?.hostCapabilities?.updateModelContext).toEqual({
    text: {},
    structuredContent: {},
  });
});

test("stores the widget's state for the next runs of its thread, without a message or a run", async () => {
  const core = new CopilotKitCore({});
  configureWithRealCore(core);
  const agent = createAgent();
  (agent as { agentId?: string }).agentId = "agent-1";
  const { fixture, frame, postMessage } = await bootWidget(agent);
  const runsBefore = agent.runAgent.mock.calls.length;

  const response = await frameRequest(
    fixture,
    frame,
    postMessage,
    "umc-1",
    "ui/update-model-context",
    {
      content: [{ type: "text", text: "The user looks at Lyon." }],
      structuredContent: { stationId: "lyon" },
    },
  );

  expect(response?.result).toEqual({});
  expect(agent.addMessage).not.toHaveBeenCalled();
  expect(agent.runAgent.mock.calls.length).toBe(runsBefore);
  const [entry] = core.getContextForAgent("agent-1", "thread-1");
  expect(JSON.parse(entry!.value as string)).toEqual({
    text: ["The user looks at Lyon."],
    structuredContent: { stationId: "lyon" },
  });
  expect(core.getContextForAgent("agent-1", "thread-2")).toEqual([]);
});

test("does not announce or acknowledge model context when the core cannot store it", async () => {
  configureTestingModule(undefined, undefined, undefined, undefined, true);
  const agent = createAgent();
  (agent as { agentId?: string }).agentId = "agent-1";
  const { fixture, frame, postMessage } = await bootWidget(agent);

  const init = await frameRequest(
    fixture,
    frame,
    postMessage,
    "init-no-store",
    "ui/initialize",
    {
      appInfo: { name: "test", version: "1" },
      appCapabilities: {},
      protocolVersion: "2026-01-26",
    },
  );
  const update = await frameRequest(
    fixture,
    frame,
    postMessage,
    "umc-no-store",
    "ui/update-model-context",
    { structuredContent: { stationId: "lyon" } },
  );

  expect(init?.result?.hostCapabilities?.updateModelContext).toBeUndefined();
  expect(update?.result).toBeUndefined();
  expect(update?.error?.code).toBe(-32601);
});

// The default is the safety property: an app that sets nothing must not let
// widgets write into the model's context.
test.each([
  ["without any modelContext option", {}],
  ["with modelContext set to false", { modelContext: false }],
])(
  "does not announce or acknowledge model context %s",
  async (_case, config) => {
    const core = new CopilotKitCore({});
    configureWithRealCore(core, config);
    const agent = createAgent();
    (agent as { agentId?: string }).agentId = "agent-1";
    const { fixture, frame, postMessage } = await bootWidget(agent);

    const init = await frameRequest(
      fixture,
      frame,
      postMessage,
      "init-opt-out",
      "ui/initialize",
      {
        appInfo: { name: "test", version: "1" },
        appCapabilities: {},
        protocolVersion: "2026-01-26",
      },
    );
    const update = await frameRequest(
      fixture,
      frame,
      postMessage,
      "umc-opt-out",
      "ui/update-model-context",
      { structuredContent: { stationId: "lyon" } },
    );

    expect(init?.result?.hostCapabilities?.updateModelContext).toBeUndefined();
    expect(update?.error?.code).toBe(-32601);
    expect(core.getContextForAgent("agent-1", "thread-1")).toEqual([]);
  },
);

// A tool call whose MCP result carries `isError: true` used to be forwarded to
// the app and otherwise ignored host-side: the widget rendered an empty frame
// while the chat chip still read "Done". Captured verbatim off prod:
// mcp.excalidraw.com rejecting a malformed `elements` argument.
const TOOL_ERROR_SELECTOR = "[data-testid='copilot-mcp-apps-tool-error']";
const RECORDED_ERROR_TEXT =
  "Invalid JSON in elements: Unexpected non-whitespace character after JSON " +
  "at position 540 (line 1 column 541). Ensure no comments, no trailing " +
  "commas, and proper quoting.";

function bootWidgetWithResult(result: MCPAppsSnapshotContent["result"]) {
  return bootWidget(createAgent(), undefined, { ...snapshot, result });
}

test("shows the failure message when the tool result has isError: true", async () => {
  configureTestingModule();
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

  const { fixture } = await bootWidgetWithResult({
    content: [{ type: "text", text: RECORDED_ERROR_TEXT }],
    isError: true,
  });

  const notice =
    fixture.nativeElement.querySelector<HTMLElement>(TOOL_ERROR_SELECTOR);
  expect(notice).not.toBeNull();
  expect(notice!.getAttribute("role")).toBe("alert");
  expect(notice!.textContent).toContain(RECORDED_ERROR_TEXT);
  expect(consoleError).toHaveBeenCalledWith(
    "[CopilotKit MCP App] Tool call failed:",
    RECORDED_ERROR_TEXT,
  );

  consoleError.mockRestore();
});

test("falls back to a generic message when the failed result carries no text", async () => {
  configureTestingModule();
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

  const { fixture } = await bootWidgetWithResult({
    content: [],
    isError: true,
  });

  expect(
    fixture.nativeElement.querySelector<HTMLElement>(TOOL_ERROR_SELECTOR)!
      .textContent,
  ).toContain("returned no message");

  consoleError.mockRestore();
});

test("joins only the text blocks of a mixed-content failure", async () => {
  configureTestingModule();
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

  const { fixture } = await bootWidgetWithResult({
    content: [
      { type: "text", text: "first line" },
      { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
      { type: "text", text: "second line" },
    ],
    isError: true,
  });

  expect(
    fixture.nativeElement
      .querySelector<HTMLElement>(TOOL_ERROR_SELECTOR)!
      .textContent!.replace(/\s+/g, " ")
      .trim(),
  ).toBe("Tool call failed: first line second line");

  consoleError.mockRestore();
});

test("still forwards a failed tool result to the app", async () => {
  configureTestingModule();
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  const failedResult: MCPAppsSnapshotContent["result"] = {
    content: [{ type: "text", text: RECORDED_ERROR_TEXT }],
    isError: true,
  };

  const { postMessage } = await bootWidgetWithResult(failedResult);

  expect(postMessage).toHaveBeenCalledWith(
    {
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: failedResult,
    },
    "*",
  );

  consoleError.mockRestore();
});

test("shows nothing for a successful tool result", async () => {
  configureTestingModule();
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

  const { fixture, frame } = await bootWidgetWithResult({
    content: [{ type: "text", text: "Diagram displayed!" }],
    structuredContent: { checkpointId: "71a8a6d624df4e5281" },
    isError: false,
  });

  // The app frame must still be booted: the happy path is untouched.
  expect(frame.srcdoc).toContain("Content-Security-Policy");
  expect(fixture.nativeElement.querySelector(TOOL_ERROR_SELECTOR)).toBeNull();
  expect(consoleError).not.toHaveBeenCalled();

  consoleError.mockRestore();
});
