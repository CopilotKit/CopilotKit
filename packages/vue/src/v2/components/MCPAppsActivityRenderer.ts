import { computed, defineComponent, h, ref, shallowRef, watch } from "vue";
import type { PropType } from "vue";
import type { AbstractAgent } from "@ag-ui/client";
import type { VueActivityMessageRendererProps } from "../types";
import { useCopilotKit } from "../providers/useCopilotKit";

// The app<->host protocol (ext-apps AppBridge, sandbox proxy, request queue,
// ui/message + open-link handlers, tool input/result, request-display-mode)
// lives in the shared, framework-agnostic package. This file is now a THIN Vue
// adapter over it: it owns the iframe (create/mount/size/remove) and the
// display surface (a native <dialog> for inline/fullscreen), and wires the
// session's reactive hooks to Vue refs; all protocol logic is `bindMcpApp`.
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

import {
  ɵdialogRoleForMode,
  ɵlockBodyScroll,
  ɵmcpToolResultText,
  ɵshowDialogForMode,
  ɵwatchViewportResize,
} from "@copilotkit/mcp-apps-renderer/activity";
import type {
  MCPAppsActivityContent,
  McpAppsDisplayMode,
} from "@copilotkit/mcp-apps-renderer/activity";
// Type-only imports: erased at build, so they never pull the ext-apps bridge
// into the bundle. Only the dynamic import() below does, and only lazily.
import type {
  McpAppSession,
  FetchedResource,
} from "@copilotkit/mcp-apps-renderer";

/**
 * MCP Apps Extension Activity Renderer
 *
 * Renders MCP Apps UI in a sandboxed iframe with full protocol support.
 * Fetches resource content on-demand via proxied MCP requests. The Vue shell
 * owns the iframe and the display surface; `bindMcpApp` owns the protocol.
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
    // A provider other than CopilotKitProvider (tests, custom hosts) may not
    // supply the option; treat it as absent rather than failing. Options
    // written inline in a template are a new object on every parent render;
    // re-binding on identity would reload the widget, so the watcher follows
    // their content.
    // One option shape: the provider's `mcpApps`, with the component props
    // taking precedence when given.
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
    const mcpAppsKey = () => JSON.stringify(mcpAppsOptions() ?? null);
    const containerRef = ref<HTMLDialogElement | null>(null);
    const exitButtonRef = ref<HTMLButtonElement | null>(null);
    // UI-only state: plain refs are fine (no agent-bound payload crosses here).
    const error = ref<Error | null>(null);
    // Recoverable: an activity update the content schema rejected, from the
    // store or from props. Cleared as soon as valid content resumes, unlike
    // `error`, which is a fatal setup failure.
    const contentError = ref<Error | null>(null);
    const isLoading = ref(true);
    const iframeSize = ref<{ width?: number; height?: number }>({});
    // The display mode the session granted. The session owns the negotiation
    // (grant/refuse + host-context notification); this adapter only renders
    // the surface for the mode, fed by the onDisplayModeChange hook below.
    const displayMode = ref<McpAppsDisplayMode>("inline");
    // shallowRef for externally-owned objects: the session, the iframe element
    // and the fetched resource must never be wrapped in a reactive proxy (the
    // resource crosses into the widget, and proxies are not clone-safe).
    const iframeRef = shallowRef<HTMLIFrameElement | null>(null);
    const sessionRef = shallowRef<McpAppSession | null>(null);
    const fetchedResource = shallowRef<FetchedResource | null>(null);

    // The activity message id. Passed to the session so it self-subscribes to
    // the agent's activity stream and pushes tool input/result itself (this
    // adapter does not forward store-backed activities).
    const messageId = computed(() => props.message?.id);

    // Host-initiated exit from fullscreen (close button or Escape). Routed
    // through the session so the host context is updated and the widget is
    // notified, exactly like a widget-initiated change.
    const exitFullscreen = () => {
      sessionRef.value?.setDisplayMode("inline");
    };

    // Create the sandbox iframe and bind the MCP session. Re-binds only when the
    // widget identity (resourceUri/serverHash/serverId) or the agent/host/message
    // changes - NOT when tool input/result stream in (those are pushed without
    // recreating the iframe). `flush: "post"` so the container element is mounted
    // when the callback runs.
    watch(
      [
        // The container element is a watch source, not just a read: `immediate`
        // runs the callback synchronously at setup, before the template ref is
        // populated. Watching it re-runs the bind once the element mounts.
        containerRef,
        () => props.agent,
        () => copilotkit.value,
        mcpAppsKey,
        messageId,
        () => props.content.resourceUri,
        () => props.content.serverHash,
        () => props.content.serverId,
      ],
      ([container, agent], _old, onCleanup) => {
        if (!agent) {
          error.value = new Error("No agent available to fetch resource");
          isLoading.value = false;
          return;
        }
        if (!container) {
          return;
        }

        let mounted = true;
        isLoading.value = true;
        error.value = null;
        contentError.value = null;
        iframeSize.value = {};
        displayMode.value = "inline";
        fetchedResource.value = null;

        // The host owns the iframe: create + mount it here (bindMcpApp only
        // configures the sandbox contract + talks to it through the bridge).
        const iframe = document.createElement("iframe");
        iframe.style.width = "100%";
        iframe.style.height = "100px";
        iframe.style.border = "none";
        iframe.style.backgroundColor = "transparent";
        iframe.style.display = "block";
        container.appendChild(iframe);
        iframeRef.value = iframe;

        // Register cleanup BEFORE the async import: if this watcher is
        // invalidated (props change / unmount) while the import is in flight,
        // `mounted` is already false when it resolves, so we never bind.
        onCleanup(() => {
          mounted = false;
          sessionRef.value?.teardown();
          sessionRef.value = null;
          iframe.remove();
          if (iframeRef.value === iframe) {
            iframeRef.value = null;
          }
        });

        const setup = async () => {
          try {
            // Load the bridge package lazily. The bridge is heavy (it pulls the
            // MCP SDK Protocol + zod schemas, ~40-50 kB gzipped); keeping it
            // behind a dynamic import() means a non-MCP app never pays for it.
            const mod = await import("@copilotkit/mcp-apps-renderer").catch(
              (importErr) => {
                throw new Error(
                  "MCP Apps require '@copilotkit/mcp-apps-renderer' and its " +
                    "'@modelcontextprotocol/ext-apps' dependency. Reinstall your " +
                    "dependencies if this package is missing.",
                  { cause: importErr },
                );
              },
            );
            if (!mounted) return;

            const session = mod.bindMcpApp({
              iframe,
              getContent: () => props.content,
              getAgent: () => props.agent,
              host: copilotkit.value,
              options: mcpAppsOptions(),
              // Self-driving: the session subscribes to the agent's activity
              // stream (filtered by messageId) and pushes tool input/result to
              // the widget itself, so this adapter does not forward STORE-backed
              // activities. It still calls syncContent for activities rendered
              // from an external messages list (see the seed below).
              messageId: messageId.value,
              hooks: {
                onResource: (resource) => {
                  if (!mounted) return;
                  fetchedResource.value = resource;
                  isLoading.value = false;
                },
                onSizeChanged: (size) => {
                  // A size reported while fullscreen describes the fullscreen
                  // layout, not the inline height to restore.
                  if (mounted && displayMode.value === "inline") {
                    iframeSize.value = size;
                  }
                },
                onDisplayModeChange: (mode) => {
                  if (mounted) displayMode.value = mode;
                },
                onContentError: (err) => {
                  if (mounted) contentError.value = err;
                },
                onError: (err) => {
                  if (!mounted) return;
                  error.value = err;
                  isLoading.value = false;
                },
              },
            });
            sessionRef.value = session;
            // Seed the initial content now: the content watcher below does not
            // re-run for unchanged props, so an activity rendered from an
            // EXTERNAL messages list (absent from agent.messages) would never
            // receive its initial tool input/result. Deduped + store precedence
            // make this a no-op for agent-backed activities.
            session.syncContent(props.content);
          } catch (err) {
            console.error("[MCPAppsRenderer] Setup error:", err);
            if (mounted) {
              error.value = err instanceof Error ? err : new Error(String(err));
              isLoading.value = false;
            }
          }
        };

        void setup();
      },
      { immediate: true, flush: "post" },
    );

    // Open the <dialog> surface for the granted mode: inline in normal flow,
    // fullscreen in the browser top layer. The iframe lives inside the dialog
    // and is never reparented, so toggling modes keeps the widget's state.
    // While fullscreen, the page scroll is locked behind the widget (shared
    // with the other widgets on the page) and the advertised surface follows
    // viewport resizes; focus and Escape come from the modal dialog itself.
    watch(
      [containerRef, displayMode],
      ([dialog, mode], _old, onCleanup) => {
        if (!dialog) return;
        ɵshowDialogForMode(dialog, mode);
        if (mode !== "fullscreen") return;
        // Escape reaches the modal dialog only while focus is on the host
        // side; inside the sandboxed widget the key never leaves the iframe.
        // Landing focus on the exit button makes Escape work from entry on.
        exitButtonRef.value?.focus();
        const stopWatchingViewport = ɵwatchViewportResize((dimensions) =>
          sessionRef.value?.setDisplayMode("fullscreen", dimensions),
        );
        const releaseScrollLock = ɵlockBodyScroll();
        onCleanup(() => {
          stopWatchingViewport();
          releaseScrollLock();
        });
      },
      { immediate: true, flush: "post" },
    );

    // Size the iframe. In fullscreen it fills the surface; inline it follows
    // the size the widget reports, back to the initial height when the widget
    // never reported one (so leaving fullscreen never keeps the 100%).
    watch(
      [iframeSize, displayMode],
      ([size, mode]) => {
        const iframe = iframeRef.value;
        if (!iframe) return;
        if (mode === "fullscreen") {
          iframe.style.minWidth = "100%";
          iframe.style.width = "100%";
          iframe.style.height = "100%";
          return;
        }
        if (size.width !== undefined) {
          // Use minWidth with min() to allow expansion but cap at 100%
          iframe.style.minWidth = `min(${size.width}px, 100%)`;
          iframe.style.width = "100%";
        }
        iframe.style.height =
          size.height !== undefined ? `${size.height}px` : "100px";
      },
      { deep: true },
    );

    // Forward tool input/result from the content prop. The session is
    // self-driving for activities that live in the agent's message store, but a
    // host can render an activity from an EXTERNAL messages list that is absent
    // from `agent.messages`; this keeps such widgets fed. `syncContent` is
    // deduped and shares the subscription's dedup, so the agent-driven path
    // never double-sends.
    watch(
      [() => props.content.toolInput, () => props.content.result],
      () => {
        sessionRef.value?.syncContent(props.content);
      },
      { deep: true },
    );

    // The tool call that produced this activity can itself have failed
    // (`isError: true` from the MCP server, e.g. rejected arguments). The
    // result is still forwarded to the app, but an app that has no data to
    // draw typically renders nothing for it, leaving an empty box that reads
    // as success. Surface the failure host-side so it is visible.
    const toolFailed = computed(() => props.content.result?.isError === true);
    const toolFailureMessage = computed(() =>
      toolFailed.value
        ? ɵmcpToolResultText(props.content.result) ||
          "The tool call reported an error but returned no message."
        : null,
    );

    // Logged from its own watcher so a failure is reported even if the app
    // never finishes loading.
    watch(
      toolFailureMessage,
      (message) => {
        if (message) {
          console.error("[MCPAppsRenderer] Tool call failed:", message);
        }
      },
      { immediate: true },
    );

    // Determine border styling based on prefersBorder metadata from fetched
    // resource: true = show border/background, false = none, undefined = host
    // decides (we default to none).
    const borderStyle = computed(() => {
      const prefersBorder = fetchedResource.value?._meta?.ui?.prefersBorder;
      if (prefersBorder !== true) return {};
      return {
        borderRadius: "8px",
        backgroundColor: "#f9f9f9",
        border: "1px solid #e0e0e0",
      };
    });

    const isFullscreen = computed(() => displayMode.value === "fullscreen");

    // The widget surface is a native <dialog>: inline it stays closed and is
    // rendered as an in-flow block exposed as a group (never opened, so it
    // never moves the focus), fullscreen fills the viewport from the top layer. Escape on the modal dialog fires `cancel`, mapped to
    // the host-initiated exit so the widget is notified like for the button.
    return () =>
      h(
        "dialog",
        {
          ref: containerRef,
          role: ɵdialogRoleForMode(
            isFullscreen.value ? "fullscreen" : "inline",
          ),
          "aria-label": isFullscreen.value
            ? "Interactive MCP application, fullscreen"
            : "Interactive MCP application",
          onCancel: (event: Event) => {
            event.preventDefault();
            exitFullscreen();
          },
          style: isFullscreen.value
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
                // A failure notice is stacked above the app iframe, so the
                // container must grow to fit both instead of being pinned to
                // the app's height (overflow is hidden).
                height:
                  iframeSize.value.height !== undefined && !toolFailed.value
                    ? `${iframeSize.value.height}px`
                    : "auto",
                minHeight: "100px",
                overflow: "hidden",
                background: "transparent",
                color: "inherit",
                ...borderStyle.value,
              },
        },
        [
          isFullscreen.value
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
          isLoading.value
            ? h(
                "div",
                { style: { padding: "1rem", color: "#666" } },
                "Loading...",
              )
            : null,
          error.value || contentError.value
            ? h(
                "div",
                { style: { color: "red", padding: "1rem" } },
                `Error: ${(error.value ?? contentError.value)!.message}`,
              )
            : null,
          toolFailureMessage.value
            ? h(
                "div",
                {
                  "data-testid": "copilot-mcp-apps-tool-error",
                  role: "alert",
                  style: {
                    color: "#b91c1c",
                    backgroundColor: "#fef2f2",
                    border: "1px solid #fecaca",
                    borderRadius: "8px",
                    padding: "0.75rem 1rem",
                    marginBottom: "0.5rem",
                    fontSize: "13px",
                    lineHeight: 1.45,
                    whiteSpace: "pre-wrap",
                  },
                },
                `Tool call failed: ${toolFailureMessage.value}`,
              )
            : null,
        ],
      );
  },
});

export default MCPAppsActivityRenderer;
