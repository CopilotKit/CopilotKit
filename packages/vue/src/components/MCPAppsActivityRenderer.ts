import {
  computed,
  defineComponent,
  h,
  onBeforeUnmount,
  ref,
  shallowRef,
  watch,
} from "vue";
import type { PropType } from "vue";
import type { AbstractAgent } from "@ag-ui/client";
import type { VueActivityMessageRendererProps } from "../types";
import { useCopilotKit } from "../providers/useCopilotKit";

// The app<->host protocol (ext-apps AppBridge, sandbox proxy, request queue,
// ui/message + open-link handlers, tool input/result, request-display-mode)
// lives in the shared, framework-agnostic package. This file is a THIN Vue
// adapter over it: it draws the display surface (a native <dialog> for
// inline/fullscreen) and the state around the iframe; the shared host owns
// the iframe and all protocol logic is `bindMcpApp`.
//
// The lightweight activity surface (type + content schema + follow-up runner)
// is re-exported from the package's bridge-free `/activity` entry, so importing
// it (for the activity registry) does NOT pull the ext-apps bundle. The bridge
// itself is loaded lazily via a dynamic `import("@copilotkit/mcp-apps-renderer")`
// inside the watcher, so a `<CopilotKitProvider>` app only pays for it when it
// actually renders an MCP App.
export {
  MCPAppsActivityType,
  MCPAppsActivityContentSchema,
  ɵrunMcpFollowUp,
} from "@copilotkit/mcp-apps-renderer/activity";
export type {
  MCPAppsActivityContent,
  ɵMcpFollowUpHost,
} from "@copilotkit/mcp-apps-renderer/activity";

import type { MCPAppsActivityContent } from "@copilotkit/mcp-apps-renderer/activity";
import {
  ɵMcpAppHost,
  ɵdialogRoleForMode,
  ɵshowDialogForMode,
} from "@copilotkit/mcp-apps-renderer/activity";
import type { ɵMcpAppHostState } from "@copilotkit/mcp-apps-renderer/activity";

/**
 * MCP Apps Extension Activity Renderer
 *
 * Renders MCP Apps UI in a sandboxed iframe with full protocol support.
 * Fetches resource content on-demand via proxied MCP requests. The shared
 * `ɵMcpAppHost` owns the iframe and its display mode, the Vue shell owns the
 * display surface, and `bindMcpApp` owns the protocol.
 */
export const MCPAppsActivityRenderer = defineComponent({
  name: "MCPAppsActivityRenderer",
  props: {
    activityType: {
      type: String,
      required: true,
    },
    content: {
      type: Object as PropType<MCPAppsActivityContent>,
      required: true,
    },
    message: {
      type: Object as PropType<
        VueActivityMessageRendererProps<MCPAppsActivityContent>["message"]
      >,
      required: true,
    },
    agent: {
      type: Object as PropType<AbstractAgent | undefined>,
      required: false,
      default: undefined,
    },
    /**
     * Restore `allow-same-origin` on the sandbox. Unsafe: the widget runs with
     * the host page's origin. Usually set via `mcpApps.allowSameOriginFallback`
     * on `CopilotKitProvider`; this prop, when given, takes precedence.
     * `default: undefined` keeps an absent prop from being cast to `false`.
     */
    allowSameOriginFallback: {
      type: Boolean,
      required: false,
      default: undefined,
    },
    /**
     * Accept `ui/update-model-context`. Usually set via `mcpApps.modelContext`
     * on `CopilotKitProvider`; this prop, when given, takes precedence.
     * `default: undefined` keeps an absent prop from being cast to `false`.
     */
    modelContext: {
      type: Boolean,
      required: false,
      default: undefined,
    },
  },
  setup(props) {
    const { copilotkit, mcpApps } = useCopilotKit();
    // One option shape: the provider's `mcpApps`, with the component props
    // taking precedence when given. A provider other than CopilotKitProvider
    // (tests, custom hosts) may not supply the option; treat it as absent.
    const mcpAppsOptions = () =>
      props.allowSameOriginFallback === undefined &&
      props.modelContext === undefined
        ? mcpApps?.value
        : {
            ...mcpApps?.value,
            ...(props.allowSameOriginFallback !== undefined
              ? { allowSameOriginFallback: props.allowSameOriginFallback }
              : {}),
            ...(props.modelContext !== undefined
              ? { modelContext: props.modelContext }
              : {}),
          };
    // Options written inline in a template are a new object on every parent
    // render; a new host object would reload the widget, so the watcher
    // follows their content.
    const mcpAppsKey = () => JSON.stringify(mcpAppsOptions() ?? null);
    const containerRef = ref<HTMLDialogElement | null>(null);
    const exitButtonRef = ref<HTMLButtonElement | null>(null);
    // The shared host owns the iframe, its size and its state, and binds the
    // protocol session (loaded lazily); this component only draws the state.
    const app = shallowRef<ɵMcpAppHost | null>(null);
    // Set by the immediate watcher below, before the first render.
    const state = shallowRef<ɵMcpAppHostState>({
      loading: true,
      error: null,
      contentError: null,
      size: {},
      prefersBorder: false,
      displayMode: "inline",
    });
    let unsubscribe: () => void = () => undefined;

    // A new host or new session options need a new host object.
    watch(
      [() => copilotkit.value, mcpAppsKey],
      ([core]) => {
        unsubscribe();
        app.value?.destroy();
        const created = new ɵMcpAppHost({
          host: core,
          sessionOptions: mcpAppsOptions(),
          importRenderer: () => import("@copilotkit/mcp-apps-renderer"),
        });
        unsubscribe = created.subscribe(() => {
          state.value = created.getState();
        });
        state.value = created.getState();
        app.value = created;
      },
      { immediate: true },
    );
    // `flush: "post"` so the container element is mounted when this runs.
    watch(
      [
        app,
        () => props.agent,
        () => props.message?.id,
        () => props.content,
        containerRef,
      ],
      ([host, agent, messageId, content, container]) => {
        if (!host) return;
        host.setAgent(agent);
        host.setMessageId(messageId);
        host.setContent(content);
        host.setContainer(container);
      },
      { immediate: true, flush: "post" },
    );
    onBeforeUnmount(() => {
      unsubscribe();
      app.value?.destroy();
    });

    // Host-initiated exit from fullscreen (close button or Escape). Routed
    // through the session so the host context is updated and the widget is
    // notified, exactly like a widget-initiated change.
    const exitFullscreen = () => {
      app.value?.setDisplayMode("inline");
    };

    // Open the <dialog> surface for the granted mode: inline in normal flow,
    // fullscreen in the browser top layer. The iframe lives inside the dialog
    // and is never reparented, so toggling modes keeps the widget's state.
    // The host locks the page scroll and follows viewport resizes while
    // fullscreen; focus and Escape come from the modal dialog itself.
    watch(
      [containerRef, () => state.value.displayMode],
      ([dialog, mode]) => {
        if (!dialog) return;
        ɵshowDialogForMode(dialog, mode);
        // Escape reaches the modal dialog only while focus is on the host
        // side; inside the sandboxed widget the key never leaves the iframe.
        // Landing focus on the exit button makes Escape work from entry on.
        if (mode === "fullscreen") exitButtonRef.value?.focus();
      },
      { immediate: true, flush: "post" },
    );

    // prefersBorder: true = border and background; otherwise none.
    const borderStyle = computed(() =>
      state.value.prefersBorder
        ? {
            borderRadius: "8px",
            backgroundColor: "#f9f9f9",
            border: "1px solid #e0e0e0",
          }
        : {},
    );

    // The widget surface is a native <dialog>: inline it stays closed and is
    // rendered as an in-flow block exposed as a group (never opened, so it
    // never moves the focus), fullscreen fills the viewport from the top
    // layer. Escape on the modal dialog fires `cancel`, mapped to the
    // host-initiated exit so the widget is notified like for the button.
    return () => {
      const { loading, error, contentError, size, displayMode } = state.value;
      const shownError = error ?? contentError;
      const isFullscreen = displayMode === "fullscreen";
      return h(
        "dialog",
        {
          ref: containerRef,
          role: ɵdialogRoleForMode(displayMode),
          "aria-label": isFullscreen
            ? "Interactive MCP application, fullscreen"
            : "Interactive MCP application",
          onCancel: (event: Event) => {
            event.preventDefault();
            exitFullscreen();
          },
          style: isFullscreen
            ? {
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
                // The chat's own background token, so the overlay does not
                // flash white in dark mode.
                background: "var(--background, #fff)",
                color: "inherit",
              }
            : {
                // A closed dialog is display: none by default.
                display: "block",
                position: "static",
                margin: 0,
                padding: 0,
                border: "none",
                maxWidth: "none",
                maxHeight: "none",
                width: "100%",
                height: size.height !== undefined ? `${size.height}px` : "auto",
                minHeight: "100px",
                overflow: "hidden",
                background: "transparent",
                color: "inherit",
                ...borderStyle.value,
              },
        },
        [
          isFullscreen
            ? h(
                "button",
                {
                  ref: exitButtonRef,
                  type: "button",
                  "aria-label": "Exit fullscreen",
                  onClick: exitFullscreen,
                  style: {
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
                  },
                },
                "×",
              )
            : null,
          loading
            ? h(
                "div",
                { style: { padding: "1rem", color: "#666" } },
                "Loading...",
              )
            : null,
          shownError
            ? h(
                "div",
                { style: { color: "red", padding: "1rem" } },
                `Error: ${shownError}`,
              )
            : null,
        ],
      );
    };
  },
});

export default MCPAppsActivityRenderer;
