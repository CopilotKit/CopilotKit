// The framework-neutral host shell around `bindMcpApp`: the iframe, its size,
// and the loading / error / content-error state every frontend renders. It is
// bridge-free (the bridge loads lazily through `loadMcpAppsRenderer`), so
// frontends can import it statically from the `/activity` entry.
import type { AbstractAgent } from "@ag-ui/client";
import type { ɵMcpAppSnapshot } from "./content-schema";
import { ɵlockBodyScroll, ɵwatchViewportResize } from "./display-mode";
import type {
  McpAppContainerDimensions,
  McpAppsDisplayMode,
} from "./display-mode";
import type { ɵMcpFollowUpHost } from "./follow-up";
import type {
  BindMcpAppOptions,
  FetchedResource,
  McpAppSession,
  McpAppSessionOptions,
} from "./session";

/** Handler presence changes the negotiated capabilities. Inline callbacks
 * with the same capabilities can be refreshed without replacing the view. */
export function sessionOptionsKey(options?: McpAppSessionOptions): string {
  return JSON.stringify(options ?? null, (_key, value: unknown) =>
    typeof value === "function" ? true : value,
  );
}

/** The part of the bridge module the host uses, loaded on demand. */
export interface McpAppsRendererModule {
  bindMcpApp(options: BindMcpAppOptions): McpAppSession;
}

/** Message shown when the bridge cannot be loaded. */
export const MCP_APPS_RENDERER_MISSING_MESSAGE =
  "MCP Apps require '@copilotkit/core/mcp-apps' and its " +
  "'@modelcontextprotocol/ext-apps' dependency. Reinstall your " +
  "dependencies if the bridge is missing.";

/** Error text when an MCP App renders without an agent to fetch it through. */
export const MCP_APPS_NO_AGENT_MESSAGE = "No agent available to fetch resource";

/** Tallest an MCP App iframe may grow, in pixels. */
export const MCP_APP_MAX_HEIGHT = 5000;

/** The height the iframe starts at before the widget reports its size. */
const INITIAL_HEIGHT_PX = 100;

/** Imports the bridge module; frontends pass `() => import("@copilotkit/core/mcp-apps")`. */
export type McpAppsRendererImporter = () => Promise<McpAppsRendererModule>;

/**
 * Loads the bridge (`bindMcpApp`) and MCP client when a widget mounts.
 * The `import()` itself stays in the frontend, where its bundler
 * can split it out. A failed load rethrows with what to install, since a raw
 * module-resolution error does not say.
 *
 * @param importRenderer - `() => import("@copilotkit/core/mcp-apps")`.
 */
export function loadMcpAppsRenderer(importRenderer: McpAppsRendererImporter) {
  return importRenderer().catch((importErr: unknown) => {
    throw new Error(MCP_APPS_RENDERER_MISSING_MESSAGE, { cause: importErr });
  });
}

/** What a frontend renders around the MCP App iframe. */
export interface McpAppHostState {
  loading: boolean;
  /** Fatal setup failure; shown until the host binds again. */
  error: string | null;
  /** Recoverable: the latest content was rejected and not forwarded. */
  contentError: string | null;
  /** The size the widget last reported inline. */
  size: { width?: number; height?: number };
  /** The resource asked the host for a border and background. */
  prefersBorder: boolean;
  /**
   * The display mode the session granted. The frontend renders the surface
   * for it: a closed `<dialog>` in normal flow for `inline`, the same dialog
   * opened modal for `fullscreen` (see `ɵshowDialogForMode`).
   */
  displayMode: McpAppsDisplayMode;
}

export interface McpAppHostOptions {
  /** The CopilotKit core, for `ui/message` follow-up runs. */
  host: ɵMcpFollowUpHost;
  /** Session options (host info, timeouts, `allowSameOriginFallback`). */
  sessionOptions?: McpAppSessionOptions;
  /**
   * Scope the session to the widget (Angular's contract): teardown cancels
   * its queued follow-up and releases running waits, the fetched resource URI
   * must match exactly, and a failed follow-up or setup error tears the
   * session down, blanks the iframe and shows the error.
   */
  scopeToWidget?: boolean;
  /** Attributes set on the iframe, such as a `data-testid` or `title`. */
  iframeAttributes?: Record<string, string>;
  /** `() => import("@copilotkit/core/mcp-apps")`; see {@link loadMcpAppsRenderer}. */
  importRenderer: McpAppsRendererImporter;
}

function identityOf(content: ɵMcpAppSnapshot | undefined) {
  if (!content) return "";
  return JSON.stringify([
    content.resourceUri,
    content.serverHash,
    content.serverId,
  ]);
}

const INITIAL_STATE: McpAppHostState = {
  loading: true,
  error: null,
  contentError: null,
  size: {},
  prefersBorder: false,
  displayMode: "inline",
};

/**
 * Hosts one MCP App: creates the sandbox iframe in a container, binds the
 * MCP session to it, sizes it as the widget reports, follows the display
 * mode the session grants, and keeps the state a frontend renders. It binds again (new iframe, new session) only when the
 * container, agent, message id or widget identity (resource URI, server)
 * changes; new tool input or results feed the existing session.
 *
 * @example
 * ```ts
 * const app = new ɵMcpAppHost({ host: core });
 * app.subscribe(() => render(app.getState()));
 * app.setContent(content);
 * app.setAgent(agent);
 * app.setMessageId(message.id);
 * app.setContainer(element); // on mount
 * app.destroy(); // on unmount
 * ```
 */
export class McpAppHost {
  readonly #options: McpAppHostOptions;
  readonly #listeners = new Set<() => void>();
  #container: HTMLElement | null = null;
  #content: ɵMcpAppSnapshot | undefined;
  #agent: AbstractAgent | undefined;
  #messageId: string | undefined;
  #bindKey = "";
  #iframe: HTMLIFrameElement | null = null;
  #session: McpAppSession | null = null;
  /** Bumped on every bind and on destroy; stale async work checks it. */
  #generation = 0;
  #state: McpAppHostState = INITIAL_STATE;
  /** Releases the page scroll lock and the viewport watch of fullscreen. */
  #releaseFullscreen: (() => void) | null = null;
  /** The iframe size last applied inline, restored when leaving fullscreen. */
  #inlineSize: { width?: number; height?: number } = {};

  constructor(options: McpAppHostOptions) {
    const session = options.sessionOptions;
    this.#options = session?.handlers
      ? {
          ...options,
          sessionOptions: { ...session, handlers: { ...session.handlers } },
        }
      : options;
  }

  /** Refresh callbacks in place so the active bridge sees the latest render. */
  setHandlers(handlers: McpAppSessionOptions["handlers"]) {
    const active = this.#options.sessionOptions?.handlers;
    if (!active) return;
    active.ondownloadfile = handlers?.ondownloadfile;
    active.oncreatesamplingmessage = handlers?.oncreatesamplingmessage;
    active.onsetviewstate = handlers?.onsetviewstate;
  }

  /** The current state. The same object until something changes. */
  getState = () => this.#state;

  /** Calls `listener` when the state changes. Returns the unsubscribe function. */
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /** Sets the element the iframe goes into. `null` removes it. */
  setContainer(container: HTMLElement | null) {
    this.#container = container;
    this.#rebindIfNeeded();
  }

  /** Sets the latest activity content. */
  setContent(content: ɵMcpAppSnapshot) {
    this.#content = content;
    if (!this.#rebindIfNeeded()) this.#session?.syncContent(content);
  }

  /** Sets the agent the widget's requests go through. */
  setAgent(agent: AbstractAgent | undefined) {
    this.#agent = agent;
    this.#rebindIfNeeded();
  }

  /** Sets the id of the activity message, so the session follows the store. */
  setMessageId(messageId: string | undefined) {
    this.#messageId = messageId;
    this.#rebindIfNeeded();
  }

  /**
   * Host-initiated display-mode change, such as the fullscreen exit button or
   * Escape (`"inline"`). Goes through the session, so the widget is told
   * through its host context exactly like for a change it asked for. Does
   * nothing before the session is bound.
   */
  setDisplayMode(
    mode: McpAppsDisplayMode,
    containerDimensions?: Partial<McpAppContainerDimensions>,
  ) {
    this.#session?.setDisplayMode(mode, containerDimensions);
  }

  /** Tears the session down and removes the iframe. A later setter binds again. */
  destroy() {
    this.#unbind();
    this.#bindKey = "";
  }

  #rebindIfNeeded() {
    const key = JSON.stringify([
      identityOf(this.#content),
      this.#messageId ?? null,
      this.#container !== null,
      this.#agent !== undefined,
    ]);
    const agentChanged =
      this.#session !== null && this.#boundAgent !== this.#agent;
    const containerChanged = this.#boundContainer !== this.#container;
    if (key === this.#bindKey && !agentChanged && !containerChanged) {
      return false;
    }
    this.#bindKey = key;
    this.#bind();
    return true;
  }

  #boundAgent: AbstractAgent | undefined;
  #boundContainer: HTMLElement | null = null;

  #bind() {
    this.#unbind();
    const container = this.#container;
    const content = this.#content;
    const agent = this.#agent;
    this.#boundAgent = agent;
    this.#boundContainer = container;
    if (!content || !container) return;
    if (!agent) {
      this.#setState({
        ...INITIAL_STATE,
        loading: false,
        error: MCP_APPS_NO_AGENT_MESSAGE,
      });
      return;
    }

    const generation = this.#generation;
    const isCurrent = () => generation === this.#generation;
    this.#inlineSize = {};
    this.#setState(INITIAL_STATE);

    const iframe = document.createElement("iframe");
    for (const [name, value] of Object.entries(
      this.#options.iframeAttributes ?? {},
    )) {
      iframe.setAttribute(name, value);
    }
    iframe.style.width = "100%";
    iframe.style.height = `${String(INITIAL_HEIGHT_PX)}px`;
    iframe.style.border = "none";
    iframe.style.backgroundColor = "transparent";
    iframe.style.display = "block";
    container.appendChild(iframe);
    this.#iframe = iframe;

    const scoped = this.#options.scopeToWidget === true;
    const fail = (err: Error) => {
      if (!isCurrent()) return;
      if (scoped) this.#unbind();
      this.#setState({ ...this.#state, loading: false, error: err.message });
    };
    loadMcpAppsRenderer(this.#options.importRenderer)
      .then((mod) => {
        if (!isCurrent()) return;
        const session = mod.bindMcpApp({
          iframe,
          getContent: () => this.#content ?? content,
          getAgent: () => this.#agent,
          host: this.#options.host,
          messageId: this.#messageId,
          options: this.#options.sessionOptions,
          cancelFollowUpsOnTeardown: scoped,
          requireExactResourceUri: scoped,
          cancelRunningWaitOnTeardown: scoped,
          hooks: {
            onResource: (resource: FetchedResource) => {
              if (!isCurrent()) return;
              this.#setState({
                ...this.#state,
                loading: false,
                prefersBorder: resource._meta?.ui?.prefersBorder === true,
              });
            },
            onRequestTeardown: () => {
              if (!isCurrent()) return;
              this.#unbind();
              this.#setState({ ...INITIAL_STATE, loading: false });
            },
            onInitialized: () => {
              if (isCurrent()) {
                iframe.setAttribute("data-mcp-app-initialized", "true");
              }
            },
            onSizeChanged: (size) => {
              // A size reported while fullscreen describes the fullscreen
              // layout, not the inline height to restore on exit.
              if (isCurrent() && this.#state.displayMode === "inline") {
                this.#applySize(iframe, size);
              }
            },
            onDisplayModeChange: (mode) => {
              if (isCurrent()) this.#applyDisplayMode(iframe, mode);
            },
            onContentError: (err) => {
              if (!isCurrent()) return;
              this.#setState({
                ...this.#state,
                contentError: err?.message ?? null,
              });
            },
            onError: fail,
            ...(scoped ? { onFollowUpError: fail } : {}),
          },
        });
        this.#session = session;
        // Seed the content: an activity rendered from an external message
        // list is not in the agent's store, so nothing else would send it.
        session.syncContent(this.#content ?? content);
      })
      .catch((err: unknown) => {
        console.error("[MCPAppsRenderer] Setup error:", err);
        fail(err instanceof Error ? err : new Error(String(err)));
      });
  }

  #applySize(
    iframe: HTMLIFrameElement,
    size: { width?: number; height?: number },
  ) {
    const next: McpAppHostState["size"] = {};
    if (typeof size.width === "number" && Number.isFinite(size.width)) {
      next.width = size.width;
      this.#inlineSize.width = size.width;
      // Allow expansion but cap at the container width.
      iframe.style.minWidth = `min(${String(size.width)}px, 100%)`;
      iframe.style.width = "100%";
    }
    const height = size.height;
    if (typeof height === "number" && Number.isFinite(height) && height > 0) {
      next.height = Math.ceil(Math.min(height, MCP_APP_MAX_HEIGHT));
      this.#inlineSize.height = next.height;
      iframe.style.height = `${String(next.height)}px`;
    }
    this.#setState({ ...this.#state, size: next });
  }

  /**
   * Size the iframe for a granted mode. Fullscreen fills the surface, locks
   * the page scroll behind it (shared with the other widgets on the page) and
   * re-advertises the viewport when it resizes. Inline goes back to the size
   * the widget last reported inline, or to the initial height.
   */
  #applyDisplayMode(iframe: HTMLIFrameElement, mode: McpAppsDisplayMode) {
    if (mode === "fullscreen") {
      iframe.style.minWidth = "100%";
      iframe.style.width = "100%";
      iframe.style.height = "100%";
      if (!this.#releaseFullscreen) {
        const stopWatchingViewport = ɵwatchViewportResize((dimensions) =>
          this.#session?.setDisplayMode("fullscreen", dimensions),
        );
        const releaseScrollLock = ɵlockBodyScroll();
        this.#releaseFullscreen = () => {
          stopWatchingViewport();
          releaseScrollLock();
        };
      }
    } else {
      this.#releaseFullscreen?.();
      this.#releaseFullscreen = null;
      const { width, height } = this.#inlineSize;
      if (width !== undefined) {
        iframe.style.minWidth = `min(${String(width)}px, 100%)`;
      } else {
        iframe.style.removeProperty("min-width");
      }
      iframe.style.width = "100%";
      iframe.style.height = `${String(height ?? INITIAL_HEIGHT_PX)}px`;
    }
    this.#setState({ ...this.#state, displayMode: mode });
  }

  #unbind() {
    this.#releaseFullscreen?.();
    this.#releaseFullscreen = null;
    this.#generation += 1;
    const iframe = this.#iframe;
    const closing = this.#session?.teardown();
    this.#session = null;
    this.#iframe = null;
    if (!iframe) return;
    const remove = () => {
      iframe.remove();
      iframe.removeAttribute("src");
      iframe.removeAttribute("srcdoc");
      iframe.removeAttribute("data-mcp-app-initialized");
    };
    if (closing) {
      // Keep the retiring frame connected only for its teardown response.
      // A new bind may already have installed another iframe by then.
      iframe.style.display = "none";
      iframe.removeAttribute("data-testid");
      // Atomic moves preserve the browsing context while the framework removes
      // its container. appendChild would reload the frame and lose the reply.
      const body = iframe.ownerDocument.body;
      if (
        iframe.isConnected &&
        "moveBefore" in body &&
        typeof body.moveBefore === "function"
      ) {
        body.moveBefore(iframe, null);
      }
      void closing.then(remove, remove);
    } else {
      remove();
    }
  }

  #setState(state: McpAppHostState) {
    this.#state = state;
    for (const listener of this.#listeners) listener();
  }
}
