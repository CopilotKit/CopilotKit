"use client";

import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import type { AbstractAgent } from "@ag-ui/client";
import type { ɵCopilotKitProviderBaseOptions } from "@copilotkit/core";
import { useCopilotKit } from "../providers/CopilotKitProvider";

// Core manages the iframe and the MCP Apps protocol. Register the activity
// eagerly and import the bridge only when the widget mounts. The adapter
// draws the inline or fullscreen dialog and reflects the host state.
export {
  MCPAppsActivityType,
  MCPAppsActivityContentSchema,
  ɵrunMcpFollowUp,
} from "@copilotkit/core/mcp-apps/activity";
export type {
  MCPAppsActivityContent,
  ɵMcpFollowUpHost,
} from "@copilotkit/core/mcp-apps/activity";

import type {
  ɵMcpAppSnapshot,
  McpAppsDisplayMode,
} from "@copilotkit/core/mcp-apps/activity";
import {
  ɵMcpAppHost,
  ɵmcpAppSessionOptionsKey,
  ɵdialogRoleForMode,
  ɵshowDialogForMode,
} from "@copilotkit/core/mcp-apps/activity";

/**
 * Host-side options for MCP Apps, set on `<CopilotKitProvider mcpApps={...}>`.
 * The same shape Angular's `provideMCPApps()` takes; every field is optional
 * and merged over the shared defaults.
 *
 * @example
 * ```tsx
 * // Keep widgets inline: never offer fullscreen.
 * <CopilotKitProvider
 *   runtimeUrl="/api/copilotkit"
 *   mcpApps={{ hostContext: { availableDisplayModes: ["inline"] } }}
 * />
 * ```
 */
export type MCPAppsOptions = NonNullable<
  ɵCopilotKitProviderBaseOptions["mcpApps"]
>;

/**
 * Props for the activity renderer component
 */
interface MCPAppsActivityRendererProps {
  activityType: string;
  content: ɵMcpAppSnapshot;
  message: unknown; // ActivityMessage from @ag-ui/core
  agent: AbstractAgent | undefined;
  /**
   * Restore `allow-same-origin` on the sandbox. Unsafe: the widget runs with
   * the host page's origin. Usually set via `mcpApps.allowSameOriginFallback`
   * on `CopilotKitProvider`; this prop, when given, takes precedence.
   */
  allowSameOriginFallback?: boolean;
  /**
   * Accept `ui/update-model-context`. Usually set via `mcpApps.modelContext`
   * on `CopilotKitProvider`; this prop, when given, takes precedence.
   */
  modelContext?: boolean;
}

// One option shape: the provider's `mcpApps`, with the component props
// taking precedence when given.
function mergeSessionOptions(
  mcpApps: MCPAppsOptions | undefined,
  allowSameOriginFallback: boolean | undefined,
  modelContext: boolean | undefined,
): MCPAppsOptions | undefined {
  if (allowSameOriginFallback === undefined && modelContext === undefined) {
    return mcpApps;
  }
  return {
    ...mcpApps,
    ...(allowSameOriginFallback !== undefined
      ? { allowSameOriginFallback }
      : {}),
    ...(modelContext !== undefined ? { modelContext } : {}),
  };
}

const FULLSCREEN_DIALOG_STYLE: React.CSSProperties = {
  position: "fixed",
  inset: 0,
  margin: 0,
  padding: 0,
  border: "none",
  maxWidth: "none",
  maxHeight: "none",
  width: "100vw",
  height: "100vh",
  overflow: "auto",
  zIndex: 2147483000,
  // The chat's own background token, so the overlay does not flash white in
  // dark mode.
  background: "var(--background, #fff)",
  color: "inherit",
};

// Inline, the dialog stays closed in normal flow. prefersBorder: true adds a
// border and a background.
function inlineDialogStyle(
  height: number | undefined,
  prefersBorder: boolean | undefined,
): React.CSSProperties {
  return {
    // A closed dialog is display: none by default.
    display: "block",
    position: "static",
    margin: 0,
    padding: 0,
    border: "none",
    maxWidth: "none",
    maxHeight: "none",
    width: "100%",
    height: height ? `${height}px` : "auto",
    minHeight: "100px",
    overflow: "hidden",
    background: "transparent",
    color: "inherit",
    ...(prefersBorder
      ? {
          borderRadius: "8px",
          backgroundColor: "#f9f9f9",
          border: "1px solid #e0e0e0",
        }
      : {}),
  };
}

/**
 * MCP Apps Extension Activity Renderer
 *
 * Renders MCP Apps UI in a sandboxed iframe with full protocol support. The
 * shared `ɵMcpAppHost` owns the iframe, its size, its display mode and its
 * state, and binds the protocol session (`bindMcpApp`, loaded lazily); this
 * component only draws the surface and the state around it.
 */
export const MCPAppsActivityRenderer: React.FC<MCPAppsActivityRendererProps> =
  function MCPAppsActivityRenderer({
    content,
    message,
    agent,
    allowSameOriginFallback,
    modelContext,
  }) {
    const { copilotkit, mcpApps } = useCopilotKit();
    const containerRef = useRef<HTMLDialogElement>(null);
    const exitButtonRef = useRef<HTMLButtonElement>(null);
    // The activity message id: the session follows it in the agent's store.
    const messageId = (message as { id?: string } | undefined)?.id;

    const sessionOptions = mergeSessionOptions(
      mcpApps,
      allowSameOriginFallback,
      modelContext,
    );
    // Options written inline in JSX are a new object on every parent render;
    // a new host object would reload the widget. Key it on their content.
    const mcpAppsKey = ɵmcpAppSessionOptionsKey(sessionOptions);

    // A new host or new session options need a new host object. The memo
    // reruns only when the key changes, and then `sessionOptions` holds the
    // options for that key.
    const app = useMemo(
      () =>
        new ɵMcpAppHost({
          host: copilotkit,
          sessionOptions,
          importRenderer: () => import("@copilotkit/core/mcp-apps"),
        }),
      // oxlint-disable-next-line react-hooks/exhaustive-deps -- mcpAppsKey stands for sessionOptions, which is a new object on each render
      [copilotkit, mcpAppsKey],
    );

    const state = useSyncExternalStore(
      app.subscribe,
      app.getState,
      app.getState,
    );

    useEffect(() => {
      app.setAgent(agent);
      app.setMessageId(messageId);
    }, [app, agent, messageId]);
    useEffect(() => {
      app.setContent(content);
    }, [app, content]);
    useLayoutEffect(() => {
      app.setHandlers(sessionOptions?.handlers);
    }, [app, sessionOptions?.handlers]);
    // Retire the view while its iframe is still connected.
    useLayoutEffect(() => {
      app.setContainer(containerRef.current);
      return () => app.destroy();
    }, [app]);

    // Host-initiated exit from fullscreen (close button or Escape). Routed
    // through the session so the host context is updated and the widget is
    // notified, exactly like a widget-initiated change.
    const exitFullscreen = useCallback(() => {
      app.setDisplayMode("inline");
    }, [app]);

    const displayMode: McpAppsDisplayMode = state.displayMode;
    const isFullscreen = displayMode === "fullscreen";

    // Open the <dialog> surface for the granted mode: inline in normal flow,
    // fullscreen in the browser top layer. The iframe lives inside the dialog
    // and is never reparented, so toggling modes keeps the widget's state.
    // The host locks the page scroll and follows viewport resizes while
    // fullscreen; focus containment, focus restore and Escape come from the
    // modal <dialog> itself.
    useEffect(() => {
      const dialog = containerRef.current;
      if (dialog) ɵshowDialogForMode(dialog, displayMode);
      // Escape reaches the modal dialog only while focus is on the host side;
      // inside the sandboxed widget the key never leaves the iframe. Landing
      // focus on the exit button makes Escape work from the moment of entry.
      if (displayMode === "fullscreen") exitButtonRef.current?.focus();
    }, [displayMode]);

    const shownError = state.error ?? state.contentError;

    // The widget surface is a native <dialog>: inline it stays closed and is
    // rendered as an in-flow block exposed as a group (never opened, so it
    // never moves the focus), fullscreen fills the viewport from the top
    // layer. Escape on the modal dialog fires `cancel`, mapped to the
    // host-initiated exit so the widget is notified like for the button.
    return (
      <dialog
        ref={containerRef}
        role={ɵdialogRoleForMode(displayMode)}
        aria-label={
          isFullscreen
            ? "Interactive MCP application, fullscreen"
            : "Interactive MCP application"
        }
        onCancel={(e) => {
          e.preventDefault();
          exitFullscreen();
        }}
        style={
          isFullscreen
            ? FULLSCREEN_DIALOG_STYLE
            : inlineDialogStyle(state.size.height, state.prefersBorder)
        }
      >
        {isFullscreen && (
          <button
            ref={exitButtonRef}
            type="button"
            aria-label="Exit fullscreen"
            onClick={exitFullscreen}
            style={{
              position: "absolute",
              top: "8px",
              right: "8px",
              zIndex: 1,
              width: "32px",
              height: "32px",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              padding: 0,
              border: "none",
              borderRadius: "50%",
              background: "rgba(0, 0, 0, 0.6)",
              color: "#fff",
              fontSize: "18px",
              lineHeight: 1,
              cursor: "pointer",
            }}
          >
            ×
          </button>
        )}
        {state.loading && (
          <div style={{ padding: "1rem", color: "#666" }}>Loading...</div>
        )}
        {shownError && (
          <div style={{ color: "red", padding: "1rem" }}>
            Error: {shownError}
          </div>
        )}
      </dialog>
    );
  };
