import type { Catalog } from "../catalog/catalog";
import { basicCatalog } from "../catalogs/basic/catalog";
import { MessageProcessor } from "../processing/message-processor";
import type { A2uiErrorPayload } from "../state/surface-model";
import type {
  A2uiMessage,
  FunctionImplementation,
  FunctionReturnType,
  JsonSchema,
} from "../types";
import { isRecord } from "../utils";
import {
  basicCatalogThemeVariables,
  basicDomCatalog,
  injectBasicCatalogStyles,
} from "./basic-catalog";
import { renderSurface } from "./renderer";
import type { DomCatalog } from "./renderer";

/** An A2UI catalog as JSON: what an agent may write, for the request envelope. */
export interface A2uiCatalogJson {
  catalogId: string;
  /** Component name to the JSON Schema of the component, `component` included. */
  components: Record<string, JsonSchema>;
  /** Function name to the JSON Schema of a call of the function. */
  functions?: Record<string, A2uiCatalogFunctionJson>;
}

/** One function of an {@link A2uiCatalogJson}: the schema of a call. */
export interface A2uiCatalogFunctionJson {
  type: "object";
  returnType: FunctionReturnType;
  /** The renderer runs the catalog's functions; the agent cannot call them. */
  allowedCallers: "rendererOnly";
  requiresUserActivation: boolean;
  properties: { "@call": { const: string }; args: JsonSchema };
  required: readonly string[];
}

/** A user action, as the renderer hands it to the host. */
export interface A2uiRendererAction {
  name: string;
  /** The component that dispatched the action. */
  sourceComponentId: string;
  /** The resolved action context. */
  context?: Record<string, unknown>;
}

/** An error of the renderer, as it hands it to the host. */
export interface A2uiRendererError {
  /** A machine-readable code, for example `"VALIDATION_FAILED"`. */
  code: string;
  message: string;
  /** The component the error is about, when there is one. */
  componentId?: string;
}

/** What the host passes to {@link A2uiGenerativeUIRenderer.mount} and to `update`. */
export interface A2uiRendererProps {
  surfaceId: string;
  /** Every A2UI 1.0 operation of the surface so far. Other operations are skipped. */
  operations: readonly unknown[];
  /** CSS variable values, such as a CopilotKit `generativeUI.theme`. */
  theme?: Readonly<Record<string, unknown>>;
  /** Called with each user action. */
  sendAction(action: A2uiRendererAction): void;
  /** Called with each validation, processing and render error. */
  reportError(error: A2uiRendererError): void;
}

/** One mounted surface. */
export interface A2uiRendererView {
  /**
   * Applies the operations past the ones already applied. A shorter list
   * than before draws the surface again from the start.
   */
  update(props: A2uiRendererProps): void;
  /** Removes the surface and stops the renderer. The element is left empty. */
  dispose(): void;
}

/**
 * A renderer that draws A2UI surfaces into DOM elements. It has the shape of
 * CopilotKit's `generativeUI.renderer`.
 */
export interface A2uiGenerativeUIRenderer {
  readonly kind: "a2ui";
  /** The catalog the agent should use. */
  readonly catalog: A2uiCatalogJson;
  /** Draws one surface into `element`. */
  mount(element: HTMLElement, props: A2uiRendererProps): A2uiRendererView;
}

/**
 * A catalog that may bring the DOM renderers of its components, such as the
 * result of `createCatalog` from `@copilotkit/a2ui/react-catalog`.
 */
export interface A2uiRendererCatalog extends Catalog {
  /** Renderers for this catalog's components. They win over `components`. */
  readonly domComponents?: DomCatalog;
}

/** Options for {@link a2uiRenderer}. */
export interface A2uiRendererOptions {
  /**
   * The catalogs surfaces can use. Defaults to the A2UI 1.0 basic catalog.
   * The agent gets one catalog: the id of the first one, with the components
   * and functions of all of them. A later catalog's component or function
   * replaces an earlier one with the same name.
   */
  catalogs?: readonly A2uiRendererCatalog[];
  /** One catalog. It goes before the `catalogs`. */
  catalog?: A2uiRendererCatalog;
  /**
   * The DOM renderers, by component type. Defaults to `basicDomCatalog`.
   * The `domComponents` of the catalogs go over them.
   */
  components?: DomCatalog;
  /** Adds the basic catalog's styles to the document. Defaults to `true`. */
  styles?: boolean;
  /**
   * CSS variable values for every surface, for example
   * `{ "--a2ui-color-accent": "#5057cc" }`. The `theme` the host passes
   * wins over it. Keys that are not `--a2ui-*` variables are ignored, so a
   * 1.x theme object is accepted. See `basicCatalogThemeVariables`.
   */
  theme?: Readonly<Record<string, unknown>>;
  /** Called with each error, next to the host's `reportError`. */
  onError?: (error: A2uiErrorPayload) => void;
}

const MESSAGE_KEYS = [
  "createSurface",
  "updateComponents",
  "updateDataModel",
  "deleteSurface",
];

/** True for an A2UI message; the processor checks the rest of it. */
function isA2uiMessage(operation: unknown): operation is A2uiMessage {
  return (
    isRecord(operation) &&
    MESSAGE_KEYS.some((key) => Object.hasOwn(operation, key))
  );
}

/** One catalog with the id of the first and the components and functions of all. */
function mergeCatalogs(catalogs: readonly Catalog[]) {
  const [first = basicCatalog, ...rest] = catalogs;
  if (rest.length === 0) return first;
  return first.copyWith({
    components: catalogs.flatMap((catalog) => [...catalog.components.values()]),
    functions: catalogs.flatMap((catalog) => [...catalog.functions.values()]),
  });
}

/** A catalog component as A2UI catalog JSON: `component` is its name. */
function componentEntry(name: string, schema: JsonSchema) {
  const entry: JsonSchema = {
    ...schema,
    type: "object",
    properties: { component: { const: name }, ...schema.properties },
    required: ["component", ...(schema.required ?? [])],
  };
  // The envelope keys (`id`, `@catalogId`, ...) are not in the props schema,
  // so the entry stays open to them.
  delete entry.additionalProperties;
  return entry;
}

/** A catalog function as A2UI catalog JSON: `@call` is its name. */
function functionEntry(fn: FunctionImplementation) {
  const entry: A2uiCatalogFunctionJson = {
    type: "object",
    returnType: fn.returnType,
    allowedCallers: "rendererOnly",
    requiresUserActivation: fn.requiresUserActivation === true,
    properties: {
      "@call": { const: fn.name },
      args: fn.schema ?? { type: "object" },
    },
    required: ["@call"],
  };
  return entry;
}

function catalogJson(catalog: Catalog) {
  const components = [...catalog.components.values()];
  const functions = [...catalog.functions.values()];
  const json: A2uiCatalogJson = {
    catalogId: catalog.id,
    components: Object.fromEntries(
      components.map(({ name, schema }) => [
        name,
        componentEntry(name, schema),
      ]),
    ),
    functions: Object.fromEntries(
      functions.map((fn) => [fn.name, functionEntry(fn)]),
    ),
  };
  return json;
}

/** The `componentId` of an error's details, when it has one. */
function componentIdOf(error: A2uiErrorPayload) {
  const componentId = error.details?.componentId;
  return typeof componentId === "string" ? { componentId } : {};
}

/**
 * A renderer for CopilotKit's `generativeUI.renderer`: it draws the A2UI
 * surfaces of the chat with the vanilla-DOM basic catalog, or with your own
 * catalogs and DOM renderers. It sends the merged catalog to the agent,
 * applies each surface's operations as they stream, and passes user
 * actions and errors back to the host.
 *
 * @param options - Catalogs, DOM renderers, styles, theme and `onError`.
 *
 * @example
 * ```ts
 * import { a2uiRenderer } from "@copilotkit/a2ui/dom";
 *
 * <CopilotKitProvider
 *   generativeUI={{ renderer: a2uiRenderer({ theme: { "--a2ui-radius-md": "12px" } }) }}
 * />
 * ```
 */
export function a2uiRenderer(options: A2uiRendererOptions = {}) {
  const listed = [
    ...(options.catalog ? [options.catalog] : []),
    ...(options.catalogs ?? []),
  ];
  const catalog = mergeCatalogs(listed);
  // The merged catalog comes first so its id finds it; the others keep
  // their own ids for agents that name them.
  const catalogs = [catalog, ...listed.filter((c) => c.id !== catalog.id)];
  const components = listed.reduce<DomCatalog>(
    (all, c) => ({ ...all, ...c.domComponents }),
    options.components ?? basicDomCatalog,
  );

  const mount = (element: HTMLElement, props: A2uiRendererProps) => {
    const doc = element.ownerDocument;
    if (options.styles !== false) injectBasicCatalogStyles(doc);
    const root = doc.createElement("div");
    root.className = "a2ui-client-surface";
    element.append(root);
    let current = props;
    let applied = 0;
    let themed = new Map<string, string>();
    let disposed = false;

    const report = (error: A2uiErrorPayload) => {
      current.reportError({
        code: error.code,
        message: error.message,
        ...componentIdOf(error),
      });
      options.onError?.(error);
    };

    const start = () => {
      const processor = new MessageProcessor(catalogs, (action) => {
        const { name, sourceComponentId, context } = action;
        current.sendAction({ name, sourceComponentId, context });
      });
      const views = new Map<string, { dispose(): void }>();
      const subscriptions = [
        processor.onSurfaceCreated((surface) => {
          views.set(surface.id, renderSurface(surface, root, { components }));
        }),
        processor.onSurfaceDeleted((id) => {
          views.get(id)?.dispose();
          views.delete(id);
        }),
        processor.model.onError.subscribe(report),
      ];
      return {
        processor,
        dispose() {
          for (const subscription of subscriptions) subscription.unsubscribe();
          for (const view of views.values()) view.dispose();
          processor.dispose();
        },
      };
    };
    let session = start();

    const applyTheme = () => {
      const next = basicCatalogThemeVariables({
        ...options.theme,
        ...current.theme,
      });
      for (const name of themed.keys()) {
        if (!next.has(name)) root.style.removeProperty(name);
      }
      for (const [name, value] of next) root.style.setProperty(name, value);
      themed = next;
    };

    const applyOperations = () => {
      const { operations } = current;
      if (operations.length < applied) {
        session.dispose();
        session = start();
        applied = 0;
      }
      const messages = operations
        .slice(applied)
        .filter(isA2uiMessage)
        .map((message) =>
          "createSurface" in message &&
          message.createSurface.catalogId === undefined
            ? {
                ...message,
                createSurface: {
                  ...message.createSurface,
                  catalogId: catalog.id,
                },
              }
            : message,
        );
      applied = operations.length;
      session.processor.processMessages(messages);
    };

    applyTheme();
    applyOperations();

    const view: A2uiRendererView = {
      update(next) {
        if (disposed) return;
        current = next;
        applyTheme();
        applyOperations();
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        session.dispose();
        root.remove();
      },
    };
    return view;
  };

  const renderer: A2uiGenerativeUIRenderer = {
    kind: "a2ui",
    catalog: catalogJson(catalog),
    mount,
  };
  return renderer;
}
