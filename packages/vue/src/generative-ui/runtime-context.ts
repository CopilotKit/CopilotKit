import { computed, inject } from "vue";
import type { Component, InjectionKey, Ref } from "vue";
import type { GenerativeUIUserEvent } from "@copilotkit/shared";
import type {
  GenerativeUIDispatcher,
  GenerativeUIRenderer,
  GenerativeUISurfaceManager,
} from "@copilotkit/core/generative-ui";
import type {
  GenerativeUIErrorInfo,
  GenerativeUIInvokeResult,
  GenerativeUITheme,
} from "@copilotkit/shared/generative-ui";
import type { GenerativeUIAccessibility } from "./accessibility";
import type { GenerativeUI } from "./catalog";

export type { GenerativeUITheme };

/** The props that the `errorBoundary.fallback` component gets. */
export interface GenerativeUIErrorFallbackProps {
  error: Error;
  /** Renders the failed component again. */
  retry: () => void;
  surfaceId: string;
  componentId: string;
}

export interface GenerativeUIErrorBoundaryConfig {
  /**
   * Replaces the default per-component fallback. A Vue component that gets
   * the props of `GenerativeUIErrorFallbackProps`.
   */
  fallback?: Component;
  /** Called for render, props, operation, function and event failures. */
  onError?: (info: GenerativeUIErrorInfo) => void;
}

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
   * Values for the `--a2ui-*` CSS variables and the map style. Top-level
   * values apply in both modes. `dark` changes them in dark mode, which is
   * on under a `.dark` class, like the CopilotKit chat.
   */
  theme?: GenerativeUITheme;
  /** Fallback UI and error reporting for generated UI. */
  errorBoundary?: GenerativeUIErrorBoundaryConfig;
}

/** The surfaces are drawn by the components of `ui`. */
interface GenerativeUIComponentsConfig extends GenerativeUISharedConfig {
  /**
   * The result of `createGenerativeUI`: the components the model can render,
   * the app state they read and the functions they call.
   */
  ui: GenerativeUI;
  renderer?: never;
}

/** The surfaces are drawn with plain A2UI by `renderer`. */
interface GenerativeUIRendererConfig extends GenerativeUISharedConfig {
  /**
   * Draws the surfaces with plain A2UI, in place of the components of a
   * `ui`, for example `a2uiRenderer()` from `@copilotkit/a2ui/dom`. The
   * client sends its A2UI catalog to the runtime. `theme` reaches it as
   * flat `--a2ui-*` values: the `dark` values are applied under a `.dark`
   * class. `errorBoundary.onError` gets its errors.
   */
  renderer: GenerativeUIRenderer;
  /** Not with `renderer`: the renderer brings its own catalog. */
  ui?: never;
}

type GenerativeUIBaseConfig =
  | GenerativeUIComponentsConfig
  | GenerativeUIRendererConfig;

/** The options of the tool transport. */
interface GenerativeUIToolOptions {
  /** Leave it out, or set "tool". */
  transport?: "tool";
  // A markdown-only option. `never` makes it a type error here, also when
  // `transport` is left out.
  sendContext?: never;
}

/** The options of the markdown transport. */
interface GenerativeUIMarkdownOptions {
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
  GenerativeUIToolOptions;

/**
 * The markdown transport: the model writes the UI in code fences in its
 * reply (```a2ui for A2UI). The runtime gives the model the guide. With a
 * `ui`, the runtime reads the fences and sends each one as a surface. With
 * a `renderer`, the client reads the ```a2ui fences.
 */
export type GenerativeUIMarkdownConfig = GenerativeUIBaseConfig &
  GenerativeUIMarkdownOptions;

/**
 * Experimental. The `generativeUI` prop of `CopilotKitProvider`. Set
 * `transport: "markdown"` to get the markdown options.
 *
 * Give `ui` to draw the surfaces with your Vue components, or `renderer`
 * to draw them with plain A2UI. Not both.
 *
 * @example
 * ```vue
 * <CopilotKitProvider :generativeUI="{ ui }" />
 * <CopilotKitProvider :generativeUI="{ ui, transport: 'markdown' }" />
 * <CopilotKitProvider :generativeUI="{ renderer: a2uiRenderer() }" />
 * ```
 */
export type GenerativeUIConfig =
  | GenerativeUIToolConfig
  | GenerativeUIMarkdownConfig;

export interface GenerativeUIRuntime {
  manager: GenerativeUISurfaceManager;
  dispatcher: GenerativeUIDispatcher;
  /**
   * The generative UI given to the provider as `:generativeUI="{ ui }"`.
   * With a `renderer`, the UI built from its A2UI catalog: the manager
   * checks the operations with it, and its components draw nothing.
   */
  ui: GenerativeUI;
  /**
   * The `generativeUI.renderer`, if any. Each surface view then draws its
   * surface with it, in place of the components of `ui`.
   */
  renderer?: GenerativeUIRenderer;
  /** How the model sends operations. "tool" when the config leaves it out. */
  transport: "tool" | "markdown";
  /** The latest `generativeUI` config of the provider. */
  readonly config: GenerativeUIConfig;
  /** The latest `theme`. Each surface root sets its CSS variables. */
  theme?: GenerativeUITheme;
  forwardEvent: (
    event: GenerativeUIUserEvent,
    agentId: string | undefined,
  ) => Promise<GenerativeUIInvokeResult>;
  reportError: (info: GenerativeUIErrorInfo) => void;
  /** The latest `errorBoundary.fallback` component. */
  readonly errorFallback?: Component;
}

/**
 * The runtime that the provider gives its children. It is a ref, not a plain
 * object: the provider replaces the runtime object when the `ui`, the theme,
 * or the transport changes, and a component that reads `.value` in its render
 * or in a watcher runs again. The value is `null` while the provider has no
 * `generativeUI` config.
 */
export const GenerativeUIRuntimeKey: InjectionKey<
  Readonly<Ref<GenerativeUIRuntime | null>>
> = Symbol("GenerativeUIRuntime");

const noRuntime = computed<GenerativeUIRuntime | null>(() => null);

/**
 * Experimental. The generative UI runtime of the nearest `CopilotKitProvider`,
 * as a read-only ref. Its value is `null` outside a provider, or while the
 * provider has no `generativeUI` config.
 *
 * @example
 * ```ts
 * const runtime = useGenerativeUIRuntime();
 * const transport = computed(() => runtime.value?.transport ?? "tool");
 * ```
 */
export function useGenerativeUIRuntime() {
  return inject(GenerativeUIRuntimeKey, noRuntime);
}

const MISSING_RUNTIME_MESSAGE =
  'Generative UI components must be rendered inside <CopilotKitProvider :generativeUI="{ ui }">.';

/**
 * The generative UI runtime of the nearest provider, as a read-only ref
 * whose value is never `null`.
 *
 * @throws Error when it is called outside a provider with a `generativeUI`
 *   config. Reading `.value` throws the same error after the provider loses
 *   its config.
 */
export function useRequiredGenerativeUIRuntime() {
  const runtime = useGenerativeUIRuntime();
  if (!runtime.value) throw new Error(MISSING_RUNTIME_MESSAGE);
  return computed(() => {
    const current = runtime.value;
    if (!current) throw new Error(MISSING_RUNTIME_MESSAGE);
    return current;
  });
}

export { reportErrorSafely } from "@copilotkit/core/generative-ui";

export interface GenerativeUINodeContextValue {
  surfaceKey: string;
  surfaceId: string;
  componentId: string;
  /** The resolved `accessibility` of the component envelope, if any. */
  accessibility?: GenerativeUIAccessibility;
}

/**
 * The node being rendered, which each generated component's renderer
 * provides. A ref, because the resolved `accessibility` can change while the
 * node stays mounted.
 */
export const GenerativeUINodeKey: InjectionKey<
  Readonly<Ref<GenerativeUINodeContextValue>>
> = Symbol("GenerativeUINode");
