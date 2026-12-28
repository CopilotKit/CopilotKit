/**
 * Tests for the MCP Apps ui/request-display-mode host handler, on the ext-apps
 * AppBridge base.
 *
 * Verifies (ext-apps 2026-01-26):
 * - ui/request-display-mode returns the mode actually applied.
 * - "fullscreen" is granted; "pip" is not supported and returns the current mode.
 * - Host advertises displayMode + availableDisplayModes in hostContext.
 * - The host MUST NOT switch to a mode outside the View-declared
 *   appCapabilities.availableDisplayModes.
 * - Widget-initiated changes emit ui/notifications/host-context-changed (the app
 *   SDK caches hostContext from the notification, not the response).
 * - Fullscreen renders a host close (X) button; clicking it OR pressing Escape
 *   returns to inline AND emits host-context-changed.
 * - The background page scroll is locked while fullscreen and restored on exit.
 */
import { fireEvent, screen, waitFor, act } from "@testing-library/react";
import { vi } from "vitest";
import {
  activitySnapshotEvent,
  renderWithCopilotKit,
  runFinishedEvent,
  runStartedEvent,
  testId,
} from "../../../__tests__/utils/test-helpers";
import { ɵresetFullscreenGate } from "@copilotkit/core/mcp-apps";
import { MCPAppsActivityType } from "../../../components/MCPAppsActivityRenderer";
import type { RunAgentInput, RunAgentResult, BaseEvent } from "@ag-ui/client";
import { AbstractAgent, EventType } from "@ag-ui/client";
import type { Observable } from "rxjs";
import { Subject } from "rxjs";

const PROTOCOL_VERSION = "2026-01-26";

/**
 * Minimal MockMCPProxyAgent, mirroring MCPAppsUiMessage.e2e.test.tsx: it only
 * needs to answer resources/read so the iframe is created and the host bridge
 * is connected.
 */
class MockMCPProxyAgent extends AbstractAgent {
  private subject = new Subject<BaseEvent>();
  private runAgentResponses: Map<string, unknown> = new Map();

  setRunAgentResponse(method: string, response: unknown) {
    this.runAgentResponses.set(method, response);
  }

  emit(event: BaseEvent) {
    if (event.type === EventType.RUN_STARTED) {
      this.isRunning = true;
    } else if (
      event.type === EventType.RUN_FINISHED ||
      event.type === EventType.RUN_ERROR
    ) {
      this.isRunning = false;
    }
    act(() => {
      this.subject.next(event);
    });
  }

  async detachActiveRun(): Promise<void> {}

  run(_input: RunAgentInput): Observable<BaseEvent> {
    return this.subject.asObservable();
  }

  async runAgent(input?: Partial<RunAgentInput>): Promise<RunAgentResult> {
    const proxiedRequest = input?.forwardedProps?.__proxiedMCPRequest as
      | { method: string; params?: Record<string, unknown> }
      | undefined;

    if (proxiedRequest) {
      const response = this.runAgentResponses.get(proxiedRequest.method);
      if (response !== undefined) {
        return { result: response, newMessages: [] };
      }
      if (proxiedRequest.method === "resources/read") {
        return {
          result: {
            contents: [
              {
                uri: proxiedRequest.params?.uri,
                mimeType: "text/html",
                text: "<html><body>Test content</body></html>",
              },
            ],
          },
          newMessages: [],
        };
      }
      return { result: {}, newMessages: [] };
    }

    return super.runAgent(input);
  }
}

function mcpAppsActivityContent() {
  return {
    resourceUri: "ui://test/app",
    serverHash: "test-hash",
    toolInput: {},
    result: {
      content: [{ type: "text", text: "Tool output" }],
      isError: false,
    },
  };
}

/**
 * Render, emit MCP activity, wait for iframe creation, then simulate
 * sandbox-proxy-ready so the host bridge connects to the sandbox.
 */
async function setupMCPActivity(
  agent: MockMCPProxyAgent,
  agentId: string,
  mcpApps?: Parameters<typeof renderWithCopilotKit>[0]["mcpApps"],
): Promise<HTMLIFrameElement> {
  agent.setRunAgentResponse("resources/read", {
    contents: [
      {
        uri: "ui://test/app",
        mimeType: "text/html",
        text: "<html><body>App</body></html>",
      },
    ],
  });

  const threadId = testId("thread");

  renderWithCopilotKit({
    agents: { [agentId]: agent },
    agentId,
    threadId,
    mcpApps,
  });

  const input = await screen.findByRole("textbox");
  fireEvent.change(input, { target: { value: "display mode test" } });
  fireEvent.keyDown(input, { key: "Enter", code: "Enter" });

  await waitFor(() => {
    expect(screen.getByText("display mode test")).toBeDefined();
  });

  agent.emit(runStartedEvent());
  agent.emit(
    activitySnapshotEvent({
      messageId: testId("mcp-activity"),
      activityType: MCPAppsActivityType,
      content: mcpAppsActivityContent(),
    }),
  );
  agent.emit(runFinishedEvent());

  let iframe: HTMLIFrameElement | null = null;
  await waitFor(
    () => {
      iframe = document.querySelector("iframe[src^='data:text/html']");
      expect(iframe).not.toBeNull();
    },
    { timeout: 3000 },
  );

  const readyEvent = new MessageEvent("message", {
    data: {
      jsonrpc: "2.0",
      method: "ui/notifications/sandbox-proxy-ready",
    },
    source: iframe!.contentWindow,
    origin: "",
  });

  await act(async () => {
    window.dispatchEvent(readyEvent);
    await new Promise((resolve) => setTimeout(resolve, 100));
  });

  // The user message that opened the widget was typed in the host page, and
  // the gate refuses fullscreen while a host gesture is recent. Treat it as
  // long past: each test acts in the widget itself.
  ɵresetFullscreenGate();
  return iframe!;
}

type OutgoingMessage = Record<string, any>;

/**
 * Spy on the messages the host bridge posts to the iframe (responses +
 * notifications flow through the PostMessage transport, i.e.
 * iframe.contentWindow.postMessage).
 */
function spyOnHostMessages(iframe: HTMLIFrameElement) {
  return vi.spyOn(iframe.contentWindow as Window, "postMessage") as unknown as {
    mock: { calls: any[][] };
  };
}

function outgoing(spy: { mock: { calls: any[][] } }): OutgoingMessage[] {
  return spy.mock.calls.map((c) => c[0] as OutgoingMessage);
}

/**
 * Dispatch a JSON-RPC request from the iframe and wait for the host to handle it.
 */
async function sendRequest(
  iframe: HTMLIFrameElement,
  method: string,
  params?: Record<string, unknown>,
): Promise<string> {
  // A display-mode request follows a user action in the widget, which gives
  // its iframe the focus: fullscreen is only granted on a gesture there.
  if (method === "ui/request-display-mode") iframe.focus();
  const id = testId("req");
  const msg = new MessageEvent("message", {
    data: { jsonrpc: "2.0", id, method, params },
    source: iframe.contentWindow,
    origin: "",
  });
  await act(async () => {
    window.dispatchEvent(msg);
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  return id;
}

/**
 * Send a well-formed ui/initialize (the bridge validates params against the
 * spec schema: appInfo + appCapabilities + protocolVersion are required).
 */
async function sendInitialize(
  iframe: HTMLIFrameElement,
  appCapabilities: Record<string, unknown> = {},
): Promise<string> {
  return sendRequest(iframe, "ui/initialize", {
    appInfo: { name: "test-app", version: "1.0.0" },
    appCapabilities,
    protocolVersion: PROTOCOL_VERSION,
  });
}

function responseFor(
  spy: { mock: { calls: any[][] } },
  id: string,
): OutgoingMessage | undefined {
  return outgoing(spy).find((m) => m.id === id && "result" in m);
}

function notificationsFor(
  spy: { mock: { calls: any[][] } },
  method: string,
): OutgoingMessage[] {
  return outgoing(spy).filter((m) => m.method === method && !("id" in m));
}

describe("MCP Apps ui/request-display-mode", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    document.body.style.overflow = "";
    // The fullscreen gate is page-wide: a previous test's Escape or exit
    // must not decide this one.
    ɵresetFullscreenGate();
  });

  it("refuses fullscreen when the user's last gesture was on the host page", async () => {
    const agent = new MockMCPProxyAgent();
    agent.agentId = "rdm-host-gesture";
    const iframe = await setupMCPActivity(agent, "rdm-host-gesture");
    const spy = spyOnHostMessages(iframe);

    // A key press in the chat composer activates the whole page; a widget
    // asking right then, even with the focus, must not get fullscreen.
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "a" });
    const id = await sendRequest(iframe, "ui/request-display-mode", {
      mode: "fullscreen",
    });

    expect(responseFor(spy, id)?.result).toEqual({ mode: "inline" });
    expect(
      screen.queryByRole("button", { name: "Exit fullscreen" }),
    ).toBeNull();
  });

  it("grants fullscreen and replies with the applied mode", async () => {
    const agent = new MockMCPProxyAgent();
    agent.agentId = "rdm-fullscreen";
    const iframe = await setupMCPActivity(agent, "rdm-fullscreen");
    const spy = spyOnHostMessages(iframe);

    const id = await sendRequest(iframe, "ui/request-display-mode", {
      mode: "fullscreen",
    });

    expect(responseFor(spy, id)?.result).toEqual({ mode: "fullscreen" });
    // No error field on the response.
    expect(responseFor(spy, id)).not.toHaveProperty("error");
  });

  it("returns the current mode for the unsupported pip mode", async () => {
    const agent = new MockMCPProxyAgent();
    agent.agentId = "rdm-pip";
    const iframe = await setupMCPActivity(agent, "rdm-pip");
    const spy = spyOnHostMessages(iframe);

    const id = await sendRequest(iframe, "ui/request-display-mode", {
      mode: "pip",
    });

    expect(responseFor(spy, id)?.result).toEqual({ mode: "inline" });
  });

  it("returns the CURRENT mode (not inline) when an unavailable mode is requested", async () => {
    const agent = new MockMCPProxyAgent();
    agent.agentId = "rdm-current";
    const iframe = await setupMCPActivity(agent, "rdm-current");
    const spy = spyOnHostMessages(iframe);

    // Enter fullscreen first, then request the unsupported "pip".
    await sendRequest(iframe, "ui/request-display-mode", {
      mode: "fullscreen",
    });
    const pipId = await sendRequest(iframe, "ui/request-display-mode", {
      mode: "pip",
    });

    // Spec: an unavailable request must not switch and returns the current mode.
    expect(responseFor(spy, pipId)?.result).toEqual({ mode: "fullscreen" });
  });

  it("does not switch to a mode the View did not declare in appCapabilities", async () => {
    const agent = new MockMCPProxyAgent();
    agent.agentId = "rdm-appcaps";
    const iframe = await setupMCPActivity(agent, "rdm-appcaps");
    const spy = spyOnHostMessages(iframe);

    // The View declares it only supports inline.
    await sendInitialize(iframe, { availableDisplayModes: ["inline"] });

    // Requesting fullscreen must be declined (Host MUST NOT switch to a mode
    // outside the View's declared availableDisplayModes): returns current mode
    // and emits no host-context-changed.
    const fsId = await sendRequest(iframe, "ui/request-display-mode", {
      mode: "fullscreen",
    });

    expect(responseFor(spy, fsId)?.result).toEqual({ mode: "inline" });
    expect(
      screen.queryByRole("button", { name: "Exit fullscreen" }),
    ).toBeNull();
    expect(
      notificationsFor(spy, "ui/notifications/host-context-changed"),
    ).toHaveLength(0);
  });

  it("grants fullscreen when the View declares it in appCapabilities", async () => {
    const agent = new MockMCPProxyAgent();
    agent.agentId = "rdm-appcaps-grant";
    const iframe = await setupMCPActivity(agent, "rdm-appcaps-grant");
    const spy = spyOnHostMessages(iframe);

    // The View explicitly declares it supports both modes.
    await sendInitialize(iframe, {
      availableDisplayModes: ["inline", "fullscreen"],
    });

    // fullscreen is host-supported AND declared by the View -> granted.
    const fsId = await sendRequest(iframe, "ui/request-display-mode", {
      mode: "fullscreen",
    });

    expect(responseFor(spy, fsId)?.result).toEqual({ mode: "fullscreen" });
    expect(
      await screen.findByRole("button", { name: "Exit fullscreen" }),
    ).toBeDefined();
    expect(
      notificationsFor(spy, "ui/notifications/host-context-changed").map(
        (n) => n.params.displayMode,
      ),
    ).toContain("fullscreen");
  });

  it("emits host-context-changed for widget-initiated changes (fullscreen then inline)", async () => {
    const agent = new MockMCPProxyAgent();
    agent.agentId = "rdm-roundtrip";
    const iframe = await setupMCPActivity(agent, "rdm-roundtrip");
    const spy = spyOnHostMessages(iframe);

    await sendRequest(iframe, "ui/request-display-mode", {
      mode: "fullscreen",
    });
    const backId = await sendRequest(iframe, "ui/request-display-mode", {
      mode: "inline",
    });

    expect(responseFor(spy, backId)?.result).toEqual({ mode: "inline" });

    // The app SDK caches hostContext only from the notification, so a
    // widget-initiated change must ALSO emit host-context-changed (not just the
    // response) or the widget's own toggle can never return to inline.
    const notifs = notificationsFor(
      spy,
      "ui/notifications/host-context-changed",
    );
    expect(notifs.map((n) => n.params.displayMode)).toEqual([
      "fullscreen",
      "inline",
    ]);
    // Entering fullscreen advertises the available render surface.
    expect(notifs[0]!.params.containerDimensions).toEqual(
      expect.objectContaining({
        width: expect.any(Number),
        height: expect.any(Number),
      }),
    );
    // Inline carries no container dimensions.
    expect(notifs[1]!.params.containerDimensions).toBeUndefined();
  });

  it("advertises displayMode and availableDisplayModes at ui/initialize", async () => {
    const agent = new MockMCPProxyAgent();
    agent.agentId = "rdm-initialize";
    const iframe = await setupMCPActivity(agent, "rdm-initialize");
    const spy = spyOnHostMessages(iframe);

    const id = await sendInitialize(iframe);

    const hostContext = responseFor(spy, id)?.result?.hostContext;
    expect(hostContext?.displayMode).toBe("inline");
    expect(hostContext?.availableDisplayModes).toEqual([
      "inline",
      "fullscreen",
    ]);
  });

  it("shows a close button in fullscreen; clicking it exits and notifies the widget", async () => {
    const agent = new MockMCPProxyAgent();
    agent.agentId = "rdm-close-button";
    const iframe = await setupMCPActivity(agent, "rdm-close-button");
    const spy = spyOnHostMessages(iframe);

    await sendRequest(iframe, "ui/request-display-mode", {
      mode: "fullscreen",
    });

    const closeButton = await screen.findByRole("button", {
      name: "Exit fullscreen",
    });
    expect(closeButton).toBeDefined();
    // Focus lands on the host's exit button, so Escape works right away.
    expect(document.activeElement).toBe(closeButton);

    await act(async () => {
      fireEvent.click(closeButton);
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    // Back to inline: the close button is gone.
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "Exit fullscreen" }),
      ).toBeNull();
    });

    // One notification for entering fullscreen, one for the host-initiated exit.
    const notifications = notificationsFor(
      spy,
      "ui/notifications/host-context-changed",
    );
    expect(notifications).toHaveLength(2);
    expect(notifications[0]!.params.displayMode).toBe("fullscreen");
    expect(notifications[1]!.params).toEqual({ displayMode: "inline" });
  });

  it("exits fullscreen on Escape and notifies the widget", async () => {
    const agent = new MockMCPProxyAgent();
    agent.agentId = "rdm-escape";
    const iframe = await setupMCPActivity(agent, "rdm-escape");
    const spy = spyOnHostMessages(iframe);

    await sendRequest(iframe, "ui/request-display-mode", {
      mode: "fullscreen",
    });
    await screen.findByRole("button", { name: "Exit fullscreen" });

    // Escape on a modal <dialog> fires the native `cancel` event; the host maps
    // that to the inline exit. (jsdom does not translate a raw keydown into the
    // dialog cancel, so dispatch the event the browser would emit.)
    const dialogEl = iframe.closest("dialog");
    expect(dialogEl).not.toBeNull();
    await act(async () => {
      fireEvent(
        dialogEl!,
        new Event("cancel", { bubbles: false, cancelable: true }),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "Exit fullscreen" }),
      ).toBeNull();
    });

    // One notification for entering fullscreen, one for the Escape-driven exit.
    const notifications = notificationsFor(
      spy,
      "ui/notifications/host-context-changed",
    );
    expect(notifications).toHaveLength(2);
    expect(notifications[0]!.params.displayMode).toBe("fullscreen");
    expect(notifications[1]!.params).toEqual({ displayMode: "inline" });
  });

  it("advertises containerDimensions and fills the iframe in fullscreen", async () => {
    const agent = new MockMCPProxyAgent();
    agent.agentId = "rdm-surface";
    const iframe = await setupMCPActivity(agent, "rdm-surface");
    const spy = spyOnHostMessages(iframe);

    await sendRequest(iframe, "ui/request-display-mode", {
      mode: "fullscreen",
    });

    const notifs = notificationsFor(
      spy,
      "ui/notifications/host-context-changed",
    );
    expect(notifs[0]!.params.displayMode).toBe("fullscreen");
    expect(notifs[0]!.params.containerDimensions).toEqual(
      expect.objectContaining({
        width: expect.any(Number),
        height: expect.any(Number),
      }),
    );
    // The iframe must fill the overlay, not keep its widget-reported height.
    expect(iframe.style.height).toBe("100%");
  });

  it("restores the inline height, not a size reported in fullscreen, when leaving fullscreen", async () => {
    const agent = new MockMCPProxyAgent();
    agent.agentId = "rdm-inline-height";
    const iframe = await setupMCPActivity(agent, "rdm-inline-height");
    const spy = spyOnHostMessages(iframe);
    // A notification: no id, unlike the requests sendRequest builds.
    const reportSize = async (height: number) => {
      await act(async () => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: {
              jsonrpc: "2.0",
              method: "ui/notifications/size-changed",
              params: { height },
            },
            source: iframe.contentWindow,
            origin: "",
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
    };
    await reportSize(300);
    expect(iframe.style.height).toBe("300px");

    await sendRequest(iframe, "ui/request-display-mode", {
      mode: "fullscreen",
    });
    // The widget re-laid itself out for the viewport and reported that size.
    await reportSize(800);
    expect(iframe.style.height).toBe("100%");
    const closeButton = await screen.findByRole("button", {
      name: "Exit fullscreen",
    });
    await act(async () => {
      fireEvent.click(closeButton);
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    // Both the DOM and the context the widget received describe the inline
    // surface, not the fullscreen-era size.
    await waitFor(() => expect(iframe.style.height).toBe("300px"));
    // The inline surface is a width measured on a laid-out ancestor; jsdom
    // lays nothing out, so the exit notification carries the mode alone.
    const notifications = notificationsFor(
      spy,
      "ui/notifications/host-context-changed",
    );
    expect(notifications[notifications.length - 1]!.params).toEqual({
      displayMode: "inline",
    });
  });

  it("ignores a size reported in the same batch as the fullscreen grant, before React re-rendered", async () => {
    const agent = new MockMCPProxyAgent();
    agent.agentId = "rdm-inline-height-batched";
    const iframe = await setupMCPActivity(agent, "rdm-inline-height-batched");
    spyOnHostMessages(iframe);
    const message = (data: Record<string, unknown>) =>
      new MessageEvent("message", {
        data: { jsonrpc: "2.0", ...data },
        source: iframe.contentWindow,
        origin: "",
      });
    await act(async () => {
      window.dispatchEvent(
        message({
          method: "ui/notifications/size-changed",
          params: { height: 300 },
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(iframe.style.height).toBe("300px");

    // The grant and the fullscreen-era size arrive in one batch: the adapter
    // has not re-rendered in between, so it must already know the mode.
    iframe.focus();
    await act(async () => {
      window.dispatchEvent(
        message({
          id: testId("req"),
          method: "ui/request-display-mode",
          params: { mode: "fullscreen" },
        }),
      );
      await Promise.resolve();
      window.dispatchEvent(
        message({
          method: "ui/notifications/size-changed",
          params: { height: 800 },
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(iframe.style.height).toBe("100%");

    const closeButton = await screen.findByRole("button", {
      name: "Exit fullscreen",
    });
    await act(async () => {
      fireEvent.click(closeButton);
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    await waitFor(() => expect(iframe.style.height).toBe("300px"));
  });

  it("labels the surface in both modes, inline as a group and fullscreen as a dialog", async () => {
    const agent = new MockMCPProxyAgent();
    agent.agentId = "rdm-label";
    const iframe = await setupMCPActivity(agent, "rdm-label");
    const dialog = iframe.closest("dialog")!;
    expect(dialog.getAttribute("aria-label")).toBe(
      "Interactive MCP application",
    );
    // Inline the widget is chat content, not a dialog, and the closed dialog
    // was never opened (so it never took the focus).
    expect(dialog.getAttribute("role")).toBe("group");
    expect(dialog.open).toBe(false);

    await sendRequest(iframe, "ui/request-display-mode", {
      mode: "fullscreen",
    });

    expect(dialog.getAttribute("aria-label")).toBe(
      "Interactive MCP application, fullscreen",
    );
    expect(dialog.hasAttribute("role")).toBe(false);
    expect(dialog.open).toBe(true);
  });

  it("keeps widgets inline when <CopilotKit mcpApps> narrows the modes on offer", async () => {
    const agent = new MockMCPProxyAgent();
    agent.agentId = "rdm-opt-out";
    const iframe = await setupMCPActivity(agent, "rdm-opt-out", {
      hostContext: { availableDisplayModes: ["inline"] },
    });
    const spy = spyOnHostMessages(iframe);

    const initId = await sendInitialize(iframe);
    expect(
      responseFor(spy, initId)?.result?.hostContext?.availableDisplayModes,
    ).toEqual(["inline"]);

    const id = await sendRequest(iframe, "ui/request-display-mode", {
      mode: "fullscreen",
    });

    expect(responseFor(spy, id)?.result).toEqual({ mode: "inline" });
    expect(
      screen.queryByRole("button", { name: "Exit fullscreen" }),
    ).toBeNull();
  });

  it("locks the background scroll while fullscreen and restores it on exit", async () => {
    const agent = new MockMCPProxyAgent();
    agent.agentId = "rdm-scroll-lock";
    const iframe = await setupMCPActivity(agent, "rdm-scroll-lock");
    spyOnHostMessages(iframe);

    expect(document.body.style.overflow).toBe("");

    await sendRequest(iframe, "ui/request-display-mode", {
      mode: "fullscreen",
    });
    expect(document.body.style.overflow).toBe("hidden");

    const closeButton = await screen.findByRole("button", {
      name: "Exit fullscreen",
    });
    await act(async () => {
      fireEvent.click(closeButton);
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(document.body.style.overflow).toBe("");
  });
});
