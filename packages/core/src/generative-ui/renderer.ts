import { getOperationKind } from "@copilotkit/shared";
import type { GenerativeUIUserEvent } from "@copilotkit/shared";
import {
  catalogIdsOf,
  createGenerativeUI,
  importA2UICatalog,
  isRecord,
  toError,
} from "@copilotkit/shared/generative-ui";
import type {
  GenerativeUI,
  GenerativeUIDefinitions,
  GenerativeUIErrorInfo,
  GenerativeUIInvokeResult,
  ImportedA2UICatalog,
  ResolvedGenerativeUIComponent,
} from "@copilotkit/shared/generative-ui";
import type { ManagedSurface } from "./surface-manager";

/** A user action of a renderer. The host adds the surface id and the time. */
export interface GenerativeUIRendererAction {
  name: string;
  /** The id of the component that the user acted on. */
  sourceComponentId: string;
  context?: Record<string, unknown>;
  /** The first line of the user message that the action adds, if any. */
  userMessage?: string;
}

/** An error of a renderer: a validation failure or an unknown component. */
export interface GenerativeUIRendererError {
  code: string;
  message: string;
  componentId?: string;
}

/** What a renderer gets for one surface, on mount and on each update. */
export interface GenerativeUIRendererProps {
  surfaceId: string;
  /** Every A2UI 1.0 operation of the surface so far (cumulative). */
  operations: readonly unknown[];
  /** The resolved `generativeUI.theme` (CSS variable values), if any. */
  theme?: Record<string, unknown>;
  /** Sends a user action to the agent. */
  sendAction(action: GenerativeUIRendererAction): void;
  /** Reports an error of the renderer to `errorBoundary.onError`. */
  reportError(error: GenerativeUIRendererError): void;
}

/** One mounted surface of a renderer. */
export interface GenerativeUIRendererView {
  /** Same surface, more operations: apply only the new ones. */
  update(props: GenerativeUIRendererProps): void;
  dispose(): void;
}

/**
 * Draws generative UI surfaces with plain A2UI, in place of the Standard UI
 * components. Give one as `generativeUI={{ renderer }}`. The
 * `@copilotkit/a2ui` renderer (`a2uiRenderer()` from `@copilotkit/a2ui/dom`)
 * is one.
 *
 * - `catalog`: the A2UI 1.0 catalog JSON (`{ catalogId, components,
 *   functions? }`). The client sends it to the runtime, and checks the
 *   operations of each surface with it.
 * - `mount`: draws one surface in `element`. When the surface is rebuilt,
 *   the host calls `dispose` and then `mount` again, so `update` only ever
 *   gets a longer list of operations.
 */
export interface GenerativeUIRenderer {
  readonly kind: "a2ui";
  readonly catalog: unknown;
  mount(
    element: HTMLElement,
    props: GenerativeUIRendererProps,
  ): GenerativeUIRendererView;
}

/**
 * True when `value` has the shape of a {@link GenerativeUIRenderer}: `kind`
 * `"a2ui"`, a `mount` function and a `catalog` object. Use it to tell a
 * renderer from a `createGenerativeUI` catalog.
 *
 * @param value - Any value, for example the `catalog` of the deprecated
 *   `a2ui` prop.
 *
 * @example
 * ```ts
 * if (isGenerativeUIRenderer(a2ui.catalog)) config.renderer = a2ui.catalog;
 * ```
 */
export function isGenerativeUIRenderer(
  value: unknown,
): value is GenerativeUIRenderer {
  return (
    isRecord(value) &&
    value.kind === "a2ui" &&
    typeof value.mount === "function" &&
    isRecord(value.catalog)
  );
}

/**
 * The ids of the A2UI basic catalog. The A2UI renderer draws a surface
 * created with one of them with its own catalog, so the client accepts
 * them too. The components are still checked against the renderer catalog.
 */
const A2UI_BASIC_CATALOG_IDS = [
  "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
  "https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json",
  "https://a2ui.org/specification/v0_9/basic_catalog.json",
];

/**
 * The `GenerativeUI` of a renderer. The renderer draws its components, so
 * they have no framework component (`never`). That makes it a
 * `GenerativeUI` of React, Vue and Angular components alike.
 */
type RendererGenerativeUI = GenerativeUI<GenerativeUIDefinitions, never>;

interface RendererCatalog {
  imported: ImportedA2UICatalog;
  ui: RendererGenerativeUI;
}

const rendererCatalogs = new WeakMap<GenerativeUIRenderer, RendererCatalog>();
const rendererCatalogIds = new WeakMap<object, readonly string[]>();

/**
 * The catalog that stands in for a renderer catalog that is not valid. It
 * has no components, so every surface that names a component is rejected.
 */
const INVALID_CATALOG: ImportedA2UICatalog = {
  catalogId: "copilotkit/invalid-renderer-catalog",
  components: {},
  functions: {},
};

/**
 * Stands in for the component of each renderer catalog entry while
 * `createGenerativeUI` resolves it. The renderer UI drops it.
 */
function drawnByRenderer() {
  return null;
}

/**
 * A resolved component of a renderer UI. Its `component` throws when it is
 * read: no host renders it, because the renderer draws the surfaces.
 */
function withoutComponent(
  name: string,
  { component: _drawnByRenderer, ...resolved }: ResolvedGenerativeUIComponent,
) {
  return {
    ...resolved,
    get component(): never {
      throw new Error(
        `[generativeUI] The renderer draws "${name}": it has no framework component.`,
      );
    },
  };
}

function buildRendererCatalog(imported: ImportedA2UICatalog) {
  const built = createGenerativeUI({
    id: imported.catalogId,
    components: Object.fromEntries(
      Object.entries(imported.components).map(([name, manifest]) => [
        name,
        { component: drawnByRenderer, description: manifest.description },
      ]),
    ),
  });
  const builtComponents = [...built.components];
  const ui: RendererGenerativeUI = {
    id: built.id,
    state: built.state,
    functions: built.functions,
    components: new Map(
      builtComponents.map(([name, resolved]) => [
        name,
        withoutComponent(name, resolved),
      ]),
    ),
    // The operations are checked against the catalog as the runtime gets
    // it, not as `createGenerativeUI` would describe the entries.
    manifestComponents: imported.components,
    omit: () => {
      throw new Error(
        `[generativeUI] The UI of a renderer cannot omit components: leave them out of the renderer catalog "${imported.catalogId}".`,
      );
    },
  };
  rendererCatalogIds.set(ui, [
    ...new Set([imported.catalogId, ...A2UI_BASIC_CATALOG_IDS]),
  ]);
  return { imported, ui };
}

function rendererCatalog(renderer: GenerativeUIRenderer) {
  const cached = rendererCatalogs.get(renderer);
  if (cached) return cached;
  const entry = buildRendererCatalog(importA2UICatalog(renderer.catalog));
  rendererCatalogs.set(renderer, entry);
  return entry;
}

/**
 * The `GenerativeUI` of a renderer, built from its A2UI catalog. The surface
 * manager checks operations with it, and the envelope describes the catalog
 * with it. Its components draw nothing: the renderer draws the surfaces.
 * Its type fits the `GenerativeUI` of each framework package.
 *
 * The result is cached for each renderer object, so a host can call it on
 * every render.
 *
 * @param renderer - The renderer of `generativeUI.renderer`.
 * @throws {GenerativeUIError} With code `"invalid_arguments"` when the
 *   renderer catalog is not a valid A2UI catalog (see `importA2UICatalog`),
 *   unless a host already reported that error (see
 *   {@link ɵgenerativeUIForHost}).
 *
 * @example
 * ```ts
 * const manager = new GenerativeUISurfaceManager(
 *   generativeUIFromRenderer(renderer),
 * );
 * ```
 */
export function generativeUIFromRenderer(renderer: GenerativeUIRenderer) {
  return rendererCatalog(renderer).ui;
}

/**
 * The `GenerativeUI` of a renderer, for the root of a framework host. It
 * never throws. When the renderer catalog is not valid, it reports the
 * error to `reportError` as a render error with no surface (`surfaceId`
 * `""`), and gives the UI of an empty catalog in its place: the client then
 * rejects every surface, and the model gets no components. The empty UI is
 * kept for the renderer, so the error is reported once and later calls,
 * `generativeUIFromRenderer` included, give the same UI.
 *
 * @param renderer - The renderer of `generativeUI.renderer`.
 * @param reportError - Gets the catalog error: the root's `reportError`.
 */
export function ɵgenerativeUIForHost(
  renderer: GenerativeUIRenderer,
  reportError: (info: GenerativeUIErrorInfo) => void,
) {
  try {
    return generativeUIFromRenderer(renderer);
  } catch (error) {
    reportError({ kind: "render", surfaceId: "", error: toError(error) });
    const fallback = buildRendererCatalog(INVALID_CATALOG);
    rendererCatalogs.set(renderer, fallback);
    return fallback.ui;
  }
}

/** The functions of the renderer catalog, as manifest entries. */
export function ɵrendererCatalogFunctions(renderer: GenerativeUIRenderer) {
  return rendererCatalog(renderer).imported.functions;
}

/**
 * The catalog ids that an operation on a surface of `ui` can name. For the
 * `GenerativeUI` of a renderer: its catalog id, then the A2UI basic catalog
 * ids.
 */
export function ɵacceptedCatalogIds(ui: Pick<GenerativeUI, "id">) {
  return [...(rendererCatalogIds.get(ui) ?? catalogIdsOf(ui))];
}

/** What {@link createRendererSurfaceHost} needs. */
export interface RendererSurfaceHostOptions {
  /** The element that the renderer draws the surface in. */
  element: HTMLElement;
  renderer: GenerativeUIRenderer;
  /**
   * The current surface, for example `() => manager.getSurface(threadId,
   * surfaceId)`. `undefined` while it does not exist or after it is
   * deleted.
   */
  getSurface: () => ManagedSurface | undefined;
  /**
   * Calls the listener when a surface may have changed, for example
   * `manager.subscribe`. Left out, the host checks for changes only when
   * `update` is called.
   */
  subscribe?: (listener: () => void) => () => void;
  /** Sends a user event to the agent: `GenerativeUIRuntime.forwardEvent`. */
  forwardEvent: (
    event: GenerativeUIUserEvent,
    agentId: string | undefined,
  ) => Promise<GenerativeUIInvokeResult>;
  /** Reports an error: `GenerativeUIRuntime.reportError`. */
  reportError: (info: GenerativeUIErrorInfo) => void;
  /** The resolved `generativeUI.theme`. */
  theme?: GenerativeUIRendererProps["theme"];
  /** The agent that gets the user events. */
  agentId: string | undefined;
}

/**
 * The options that `update` of a renderer surface host can change. The
 * element and the renderer stay: make a new host for new ones.
 */
export type RendererSurfaceHostUpdate = Partial<
  Pick<
    RendererSurfaceHostOptions,
    "getSurface" | "forwardEvent" | "reportError" | "theme" | "agentId"
  >
>;

/** The operations that a renderer draws: not the agent function calls. */
function drawnOperations(operations: readonly unknown[]) {
  return operations.filter(
    (operation) => getOperationKind(operation) !== "callRendererFunction",
  );
}

/**
 * Draws one generative UI surface with a renderer, in any framework. The
 * framework host gives it an element and a way to read the surface, and
 * calls `update` when its options change.
 *
 * - Mounts the renderer when the surface exists.
 * - Calls the renderer's `update` when the surface has more operations, or
 *   when `update` changes the theme.
 * - Disposes the view and mounts again when the surface is rebuilt (a new
 *   `ManagedSurface` object), and disposes it when the surface is gone.
 * - Leaves out the `callRendererFunction` operations: the root runs them.
 * - Sends a renderer action to `forwardEvent` as a `GenerativeUIUserEvent`,
 *   with the surface id, the time and `agentId`.
 * - Never throws for the renderer: when `mount` or `update` throws, it
 *   reports a render error of the surface to `reportError`. A surface whose
 *   mount threw is mounted again only when it is rebuilt.
 *
 * @param options - The element, the renderer, the surface and the runtime
 *   callbacks.
 * @returns `update(next?)`, which takes changed options and checks the
 *   surface again, and `dispose()`, which removes the view and stops
 *   listening.
 *
 * @example
 * ```ts
 * const host = createRendererSurfaceHost({
 *   element,
 *   renderer,
 *   getSurface: () => manager.getSurface(threadId, surfaceId),
 *   subscribe: manager.subscribe,
 *   forwardEvent: runtime.forwardEvent,
 *   reportError: runtime.reportError,
 *   theme: runtime.theme,
 *   agentId,
 * });
 * host.update({ theme: nextTheme });
 * host.dispose();
 * ```
 */
export function createRendererSurfaceHost(options: RendererSurfaceHostOptions) {
  let current = options;
  let surface: ManagedSurface | undefined;
  let view: GenerativeUIRendererView | undefined;
  let drawnCount = 0;
  let drawnTheme: GenerativeUIRendererProps["theme"];
  /** The surface whose mount threw: it is not mounted again. */
  let failedSurface: ManagedSurface | undefined;
  let disposed = false;

  const propsFor = (
    shown: ManagedSurface,
    operations: readonly unknown[],
  ): GenerativeUIRendererProps => ({
    surfaceId: shown.surfaceId,
    operations,
    theme: current.theme,
    sendAction: ({ name, sourceComponentId, context, userMessage }) => {
      const event: GenerativeUIUserEvent = {
        name,
        surfaceId: shown.surfaceId,
        componentId: sourceComponentId,
        context: context ?? {},
        ...(userMessage === undefined ? {} : { userMessage }),
        timestamp: new Date().toISOString(),
      };
      // `forwardEvent` reports its own failures.
      void current.forwardEvent(event, current.agentId);
    },
    reportError: ({ code, message, componentId }) => {
      current.reportError({
        kind: "render",
        surfaceId: shown.surfaceId,
        ...(componentId === undefined ? {} : { componentId }),
        error: new Error(`${code}: ${message}`),
      });
    },
  });

  const reportThrown = (shown: ManagedSurface, error: unknown) =>
    current.reportError({
      kind: "render",
      surfaceId: shown.surfaceId,
      error: toError(error),
    });

  const closeView = () => {
    view?.dispose();
    view = undefined;
  };

  const sync = () => {
    if (disposed) return;
    const next = current.getSurface();
    if (next !== surface) {
      closeView();
      surface = next;
    }
    if (!surface || surface === failedSurface) return;
    const operations = drawnOperations(surface.operations);
    if (!view) {
      try {
        view = current.renderer.mount(
          current.element,
          propsFor(surface, operations),
        );
      } catch (error) {
        failedSurface = surface;
        reportThrown(surface, error);
        return;
      }
    } else {
      const hasNewOperations = operations.length > drawnCount;
      const hasNewTheme = current.theme !== drawnTheme;
      if (!hasNewOperations && !hasNewTheme) return;
      try {
        view.update(propsFor(surface, operations));
      } catch (error) {
        // The operations count as drawn: the same update is not tried again.
        reportThrown(surface, error);
      }
    }
    drawnCount = operations.length;
    drawnTheme = current.theme;
  };

  const unsubscribe = options.subscribe?.(sync);
  sync();

  return {
    /** Takes the changed options, then checks the surface again. */
    update(next: RendererSurfaceHostUpdate = {}) {
      current = { ...current, ...next };
      sync();
    },
    /** Removes the view and stops listening. */
    dispose() {
      disposed = true;
      unsubscribe?.();
      closeView();
      surface = undefined;
    },
  };
}
