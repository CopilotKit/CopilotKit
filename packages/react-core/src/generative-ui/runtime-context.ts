import { createContext, useContext } from "react";
import type { ReactNode } from "react";
import type { GenerativeUIUserEvent } from "@copilotkit/shared";
import type { GenerativeUIAccessibility } from "./accessibility";
import type { GenerativeUI } from "./catalog";
import type {
  GenerativeUIDispatcher,
  GenerativeUIRenderer,
} from "@copilotkit/core/generative-ui";
import type {
  GenerativeUIErrorInfo,
  GenerativeUIInvokeResult,
} from "@copilotkit/shared/generative-ui";
import type { GenerativeUISurfaceManager } from "@copilotkit/core/generative-ui";
import type {
  GenerativeUI as SharedGenerativeUI,
  GenerativeUITheme,
} from "@copilotkit/shared/generative-ui";

export type { GenerativeUITheme };

export interface GenerativeUIErrorBoundaryConfig {
  /**
   * Replaces the host's fallback for a component that failed to render. It
   * is not used for invalid props, unknown types, cyclic references or a
   * failed surface: the host's `NodeFallback` shows those. If it throws,
   * the host's fallback stands in and the error is reported. `error` is
   * always an Error: a component that throws something else (a string,
   * `undefined`) gets an Error that describes it, with the value as its
   * `cause`.
   */
  fallback?: (props: {
    error: Error;
    retry: () => void;
    surfaceId: string;
    componentId: string;
  }) => ReactNode;
  /**
   * Called for render, props, operation, function and event failures. A
   * render or props failure that stays the same across new revisions of the
   * node or the surface is reported once, until the node or surface renders
   * again. A failed function or event is reported on every call.
   */
  onError?: (info: GenerativeUIErrorInfo) => void;
}

/** The options of every `generativeUI` config. */
interface GenerativeUISharedConfig {
  /**
   * The agents that get the generative UI. When omitted, every agent gets
   * it. Other agents get no envelope.
   */
  agentIds?: string[];
  /**
   * Send the component schemas of the catalog with each run, in
   * `forwardedProps.copilotkit.ui` (`components` of the inline catalog).
   * Default `true`.
   *
   * Set `false` when the backend has its own catalog and the request must
   * stay small. The envelope then keeps the catalog id, the functions, the
   * targets and the surfaces. On the tool transport, give the runtime a
   * format with its own catalog (a Standard UI adapter in
   * `generativeUI.format`). The default format builds its adapter from
   * this catalog: without it, the runtime warns and adds no `render_ui`
   * tool.
   *
   * To send no envelope at all to some agents, use `agentIds`.
   */
  includeCatalog?: boolean;
  /**
   * Web only. Values for the `--a2ui-*` CSS variables and the map style.
   * Top-level values apply in both modes. `dark` changes them in dark mode,
   * which is on under a `.dark` class, like the CopilotKit chat. React
   * Native ignores it.
   */
  theme?: GenerativeUITheme;
  /** Fallback UI and error reporting for generated UI. */
  errorBoundary?: GenerativeUIErrorBoundaryConfig;
}

/** Surfaces drawn with the components of `ui`, or of `standardUI`. */
interface GenerativeUIComponentsConfig extends GenerativeUISharedConfig {
  /**
   * The result of `createGenerativeUI`: the components the model can render,
   * the app state they read and the functions they call. Leave it out to
   * use `standardUI` when the runtime turns generative UI on; the other
   * options (such as `map` or `theme`) still apply.
   */
  ui?: GenerativeUI;
  /**
   * Web only. Loads `maplibre-gl` for the standard `Map` component. Pass
   * `loadMapLibre` from `@copilotkit/react-core/generative-ui/map` and
   * install `maplibre-gl`. Without it, Map shows its markers as a list, and
   * the app builds without `maplibre-gl`. React Native ignores it.
   */
  map?: GenerativeUILibraryLoader;
  /** Not with `ui` or `map`: a renderer draws the surfaces itself. */
  renderer?: never;
}

/** Surfaces drawn by an A2UI renderer, in place of the components. */
interface GenerativeUIRendererConfig extends GenerativeUISharedConfig {
  /**
   * Web only. Draws the surfaces with plain A2UI, for example
   * `a2uiRenderer()` from `@copilotkit/a2ui/dom`. The client sends the
   * renderer's A2UI catalog to the runtime, and the renderer draws every
   * surface: in the chat, in `<GenerativeUISurface id>` and in markdown
   * fences. `theme` reaches the renderer as flat `--a2ui-*` values, with
   * the `dark` values in dark mode.
   *
   * @example
   * ```tsx
   * import { a2uiRenderer } from "@copilotkit/a2ui/dom";
   *
   * const renderer = a2uiRenderer();
   *
   * <CopilotKitProvider generativeUI={{ renderer }} />
   * ```
   */
  renderer: GenerativeUIRenderer;
  /** Not with `renderer`: the renderer's catalog is the UI. */
  ui?: never;
  /** Not with `renderer`: it loads a library for a Standard UI component. */
  map?: never;
}

/** The options of the `generativeUI` config that are not about transport. */
type GenerativeUIBaseConfig =
  | GenerativeUIComponentsConfig
  | GenerativeUIRendererConfig;

/**
 * Loads an optional library for a standard component, such as
 * `loadMapLibre` from `@copilotkit/react-core/generative-ui/map`. The
 * library stays out of apps that do not pass a loader.
 */
export type GenerativeUILibraryLoader = () => Promise<unknown>;

interface GenerativeUIToolTransport {
  /** Leave it out, or set "tool". */
  transport?: "tool";
  // A markdown-only option. `never` makes it a type error here, also when
  // `transport` is left out.
  sendContext?: never;
}

interface GenerativeUIMarkdownTransport {
  transport: "markdown";
  /**
   * @deprecated It does nothing. The runtime gives the model the markdown
   * guide and the components on each run, so the client sends no context
   * entries.
   */
  sendContext?: boolean;
}

/**
 * The tool transport: the model calls the `render_ui` tool, and the runtime
 * validates each operation before it streams it to the client.
 */
export type GenerativeUIToolConfig = GenerativeUIBaseConfig &
  GenerativeUIToolTransport;

/**
 * The markdown transport: the model writes the UI in code fences in its
 * reply (```a2ui for A2UI). The runtime gives the model the guide, reads
 * the fences, and sends each one as a surface. With a `renderer`, the
 * client reads the ```a2ui fences itself.
 */
export type GenerativeUIMarkdownConfig = GenerativeUIBaseConfig &
  GenerativeUIMarkdownTransport;

/**
 * Experimental. The `generativeUI` prop of `CopilotKitProvider`. Set
 * `transport: "markdown"` to get the markdown options. Give `ui` (or
 * nothing, for `standardUI`) to draw the surfaces with React components, or
 * `renderer` to draw them with an A2UI renderer. `ui` and `map` are a type
 * error with `renderer`.
 *
 * @example
 * ```tsx
 * <CopilotKitProvider generativeUI={{ ui }} />
 * <CopilotKitProvider generativeUI={{ ui, transport: "markdown" }} />
 * <CopilotKitProvider generativeUI={{ renderer: a2uiRenderer() }} />
 * ```
 */
export type GenerativeUIConfig =
  | GenerativeUIToolConfig
  | GenerativeUIMarkdownConfig;

/**
 * True when the config gives the provider its own generative UI: a `ui` or
 * a `renderer`. Without one, the provider falls back to `standardUI` when
 * the runtime turns generative UI on.
 */
export function hasOwnGenerativeUI(config: GenerativeUIConfig | undefined) {
  return !!config?.ui || !!config?.renderer;
}

/**
 * What draws the surfaces: the React components of `ui`, or a renderer. With
 * a renderer, `ui` is built from its A2UI catalog: the manager checks the
 * operations with it, and its components draw nothing.
 */
export type GenerativeUIDrawing =
  | {
      /** The UI given as `generativeUI.ui`, or `standardUI`. */
      ui: GenerativeUI;
      renderer?: undefined;
    }
  | {
      /** The UI of the renderer catalog, from `generativeUIFromRenderer`. */
      ui: SharedGenerativeUI;
      /** The `generativeUI.renderer`. It draws every surface. */
      renderer: GenerativeUIRenderer;
    };

export type GenerativeUIRuntime = GenerativeUIDrawing &
  GenerativeUIRuntimeServices;

interface GenerativeUIRuntimeServices {
  manager: GenerativeUISurfaceManager;
  dispatcher: GenerativeUIDispatcher;
  /** How the model sends operations. "tool" when the config leaves it out. */
  transport: "tool" | "markdown";
  /** The latest `generativeUI` config of the provider. */
  readonly config: GenerativeUIConfig;
  /**
   * The latest `theme`. The host's surface root gets it: on the web it sets
   * the CSS variables; the React Native root ignores it.
   */
  theme?: GenerativeUITheme;
  forwardEvent: (
    event: GenerativeUIUserEvent,
    agentId: string | undefined,
  ) => Promise<GenerativeUIInvokeResult>;
  reportError: (info: GenerativeUIErrorInfo) => void;
  readonly errorFallback?: GenerativeUIErrorBoundaryConfig["fallback"];
}

export const GenerativeUIRuntimeContext =
  createContext<GenerativeUIRuntime | null>(null);

export function useGenerativeUIRuntime(): GenerativeUIRuntime | null {
  return useContext(GenerativeUIRuntimeContext);
}

export function useRequiredGenerativeUIRuntime(): GenerativeUIRuntime {
  const runtime = useContext(GenerativeUIRuntimeContext);
  if (!runtime) {
    throw new Error(
      "Generative UI components must be rendered inside a generative UI provider: <CopilotKitProvider generativeUI={{ ui }}> on the web, or <GenerativeUIProvider> from @copilotkit/react-native/generative-ui on React Native.",
    );
  }
  return runtime;
}

export { reportErrorSafely } from "@copilotkit/core/generative-ui";

export interface GenerativeUINodeContextValue {
  surfaceKey: string;
  surfaceId: string;
  componentId: string;
  /** The resolved `accessibility` of the component envelope, if any. */
  accessibility?: GenerativeUIAccessibility;
}

export const GenerativeUINodeContext =
  createContext<GenerativeUINodeContextValue | null>(null);
