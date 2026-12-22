import { A2uiError, A2uiRecursionError } from "../errors";
import type { Subscription } from "../events";
import { coerceToString } from "../functions/basic-functions";
import {
  ComponentContext,
  subscribeChecks,
  type ChecksResult,
} from "../resolution/component-context";
import type { DataContext } from "../resolution/data-context";
import type { ComponentModel } from "../state/component-model";
import { MAX_GLOBAL_DEPTH } from "../state/surface-components-model";
import type { SurfaceModel } from "../state/surface-model";
import type { Action, ChildTemplate } from "../types";
import { isRecord, joinJsonPointer } from "../utils";
import { el, setAttr } from "./bind";

/** Where {@link DomRenderContext.renderChild} renders a child in the data model. */
export interface ChildOptions {
  /** The child's data path, relative to this component's data path. Defaults to the same path. */
  path?: string;
  /** The template item index, for `@index`. */
  index?: number;
}

/**
 * What a {@link DomComponentRenderer} gets. Every subscription made through
 * it (`bind`, `prop`, `checks`, template lists) ends when the component
 * re-renders or is removed; add your own cleanup with `onDispose`.
 */
export interface DomRenderContext {
  readonly componentId: string;
  /** The component type, for example `"Text"`. */
  readonly type: string;
  /** The stored props, unresolved: literals, bindings and calls. */
  readonly props: Readonly<Record<string, unknown>>;
  readonly componentContext: ComponentContext;
  /** Resolves this component's dynamic values; scoped to its template item. */
  readonly dataContext: DataContext;
  readonly surface: SurfaceModel;
  /** The document to create elements in. */
  readonly document: Document;
  /**
   * Resolves `value` (literal, binding or call), calls `onValue` with it now
   * and again whenever it changes.
   */
  bind(value: unknown, onValue: (value: unknown) => void): void;
  /** `bind(props[name])`, using the catalog schema `default` when the prop is absent. */
  prop(name: string, onValue: (value: unknown) => void): void;
  /** Writes `value` to the data path of `binding` when it is a data binding; else does nothing. */
  write(binding: unknown, value: unknown): void;
  /** The element of child component `id`. It is reused across re-renders of this component. */
  renderChild(id: string, options?: ChildOptions): HTMLElement;
  /**
   * The elements of a `ChildList`: an array of ids, or a template
   * `{componentId, path}` with one child per item of the array at `path`.
   * A template re-renders this component when the array length changes.
   */
  renderChildList(list: unknown): HTMLElement[];
  /** Dispatches an action as a user gesture. The promise never rejects: errors are reported. */
  dispatch(action: unknown): Promise<void>;
  /** Calls `onResult` with the result of this component's `checks` / `@checks`, now and on change. */
  checks(onResult: (result: ChecksResult) => void): void;
  /** Runs `cleanup` when the component re-renders or is removed. */
  onDispose(cleanup: () => void): void;
  /** Reports an error on the surface's `onError`. */
  reportError(error: unknown): void;
  /** An id unique on the page, the same for the same `suffix` on every render of this component. */
  uniqueId(suffix: string): string;
  /**
   * The element that gets `aria-label` / `aria-description` from the
   * `accessibility` prop, for example the `<input>` inside a wrapper.
   * Defaults to the returned element.
   */
  setAccessibilityTarget(element: HTMLElement): void;
}

/** Renders one component type to a DOM element. */
export type DomComponentRenderer = (ctx: DomRenderContext) => HTMLElement;

/** DOM renderers keyed by component type. */
export type DomCatalog = Readonly<Record<string, DomComponentRenderer>>;

/** Options of {@link renderSurface}. */
export interface RenderSurfaceOptions {
  /** The renderer of each component type. */
  components: DomCatalog;
  /** Renders a type that `components` lacks. Defaults to a short `a2ui-unknown` note. */
  fallback?: DomComponentRenderer;
}

/** One rendered instance of a component at one data path. */
interface RenderNode {
  readonly componentId: string;
  readonly key: string;
  readonly dataPath: string;
  readonly index: number | undefined;
  readonly parent: RenderNode | undefined;
  readonly depth: number;
  readonly idBase: string;
  element: HTMLElement;
  dataContext: DataContext | undefined;
  model: ComponentModel | undefined;
  modelSubscription: Subscription | undefined;
  cleanups: Array<() => void>;
  children: Map<string, RenderNode>;
  previous: Map<string, RenderNode>;
  disposed: boolean;
}

const LIVE_VALUES = new Set(["off", "polite", "assertive"]);
const GENERIC_TAGS = new Set(["DIV", "SPAN"]);

let idSequence = 0;

const unknownComponent: DomComponentRenderer = (ctx) =>
  el(ctx.document, "div", { class: "a2ui-unknown", role: "note" }, [
    `Unknown component: ${ctx.type}`,
  ]);

function isAction(value: unknown): value is Action {
  return (
    isRecord(value) && (isRecord(value.event) || isRecord(value.functionCall))
  );
}

function isTemplate(value: unknown): value is ChildTemplate {
  return (
    isRecord(value) &&
    typeof value.componentId === "string" &&
    typeof value.path === "string"
  );
}

function lengthOf(value: unknown) {
  return Array.isArray(value) ? value.length : 0;
}

function detach(node: RenderNode) {
  node.modelSubscription?.unsubscribe();
  node.modelSubscription = undefined;
  node.model = undefined;
}

function runCleanups(node: RenderNode) {
  const cleanups = node.cleanups;
  node.cleanups = [];
  for (const cleanup of cleanups) cleanup();
}

/** Whether `node` renders the same component at the same data path as one of its ancestors. */
function isCycle(node: RenderNode) {
  for (let up = node.parent; up; up = up.parent) {
    const isSame =
      up.componentId === node.componentId && up.dataPath === node.dataPath;
    if (isSame) return true;
  }
  return false;
}

/**
 * Renders a surface into `container` with plain DOM, and keeps it in step
 * with the surface: the root appears when it is created, a component that
 * changes is re-rendered in place (its children elements are kept), a
 * deleted one is removed, and data changes reach only the `bind`
 * subscriptions that read them.
 *
 * Elements are created with `createElement` and text nodes; agent data is
 * never parsed as HTML. A component type without a renderer shows the
 * `fallback`; a renderer that throws shows a `div.a2ui-error[role=alert]`
 * and reports the error on `surface.onError`; the rest keeps working.
 *
 * @param surface - The surface to render, for example from `MessageProcessor.getSurface(id)`.
 * @param container - The element to append the surface to.
 * @param options - The `components` renderers and an optional `fallback`.
 * @returns The surface `element` (`div.a2ui-surface[data-surface-id]`) and
 *   `dispose()`, which ends every subscription and removes the element.
 *   Call it when the surface is deleted.
 * @example
 * ```ts
 * const view = renderSurface(surface, document.body, { components: basicDomCatalog });
 * view.dispose();
 * ```
 */
export function renderSurface(
  surface: SurfaceModel,
  container: HTMLElement,
  options: RenderSurfaceOptions,
) {
  const doc = container.ownerDocument;
  const { components, fallback = unknownComponent } = options;
  const instances = new Map<string, Set<RenderNode>>();
  const wrapper = el(doc, "div", {
    class: "a2ui-surface",
    "data-surface-id": surface.id,
  });

  const reportError = (error: unknown) => {
    void surface.dispatchError({
      code: error instanceof A2uiError ? error.code : "RENDER_ERROR",
      message: error instanceof Error ? error.message : String(error),
    });
  };

  const pending = () =>
    el(doc, "span", { class: "a2ui-pending", hidden: true });

  const createNode = (
    componentId: string,
    key: string,
    dataPath: string,
    index: number | undefined,
    parent: RenderNode | undefined,
  ) => {
    const node: RenderNode = {
      componentId,
      key,
      dataPath,
      index,
      parent,
      depth: parent ? parent.depth + 1 : 0,
      idBase: `a2ui-${++idSequence}`,
      element: pending(),
      dataContext: undefined,
      model: undefined,
      modelSubscription: undefined,
      cleanups: [],
      children: new Map(),
      previous: new Map(),
      disposed: false,
    };
    let set = instances.get(componentId);
    if (!set) instances.set(componentId, (set = new Set()));
    set.add(node);
    attach(node);
    render(node);
    return node;
  };

  const attach = (node: RenderNode) => {
    node.model = surface.componentsModel.get(node.componentId);
    node.modelSubscription = node.model?.onUpdated.subscribe(() =>
      render(node),
    );
  };

  const disposeNode = (node: RenderNode) => {
    if (node.disposed) return;
    node.disposed = true;
    runCleanups(node);
    detach(node);
    for (const child of node.children.values()) disposeNode(child);
    instances.get(node.componentId)?.delete(node);
  };

  const render = (node: RenderNode) => {
    node.previous = node.children;
    node.children = new Map();
    runCleanups(node);
    let element: HTMLElement;
    try {
      element = node.model ? build(node, node.model) : pending();
    } catch (error) {
      reportError(error);
      runCleanups(node);
      for (const child of node.children.values()) disposeNode(child);
      node.children = new Map();
      element = el(doc, "div", { class: "a2ui-error", role: "alert" }, [
        `Could not render component "${node.componentId}".`,
      ]);
    }
    for (const child of node.previous.values()) {
      if (node.children.get(child.key) !== child) disposeNode(child);
    }
    node.previous = new Map();
    node.element.replaceWith(element);
    node.element = element;
  };

  const build = (node: RenderNode, model: ComponentModel) => {
    if (node.depth > MAX_GLOBAL_DEPTH || isCycle(node)) {
      throw new A2uiRecursionError(
        `Component '${node.componentId}' is nested in itself or too deep.`,
      );
    }
    const componentContext = new ComponentContext(
      surface,
      node.componentId,
      node.dataPath,
      node.parent?.dataContext,
      node.index,
    );
    const { dataContext } = componentContext;
    node.dataContext = dataContext;
    const props = model.properties;
    const cleanup = (fn: () => void) => void node.cleanups.push(fn);
    let target: HTMLElement | undefined;

    const bind = (value: unknown, onValue: (value: unknown) => void) => {
      const subscription = dataContext.subscribeDynamicValue(value, (next) => {
        try {
          onValue(next);
        } catch (error) {
          reportError(error);
        }
      });
      cleanup(subscription.unsubscribe);
      onValue(subscription.value);
    };

    const renderChild = (id: string, childOptions: ChildOptions = {}) => {
      const dataPath =
        childOptions.path === undefined
          ? dataContext.path
          : dataContext.resolvePath(childOptions.path);
      const baseKey = `${id}@${dataPath}`;
      let key = baseKey;
      for (let n = 2; node.children.has(key); n++) key = `${baseKey}#${n}`;
      const reused = node.previous.get(key);
      const child =
        reused && !reused.disposed
          ? reused
          : createNode(id, key, dataPath, childOptions.index, node);
      node.children.set(key, child);
      return child.element;
    };

    const renderChildList = (list: unknown) => {
      if (Array.isArray(list)) {
        const ids = list.filter((id): id is string => typeof id === "string");
        return ids.map((id) => renderChild(id));
      }
      if (!isTemplate(list)) return [];
      const path = dataContext.resolvePath(list.path);
      const length = lengthOf(surface.dataModel.get(path));
      const subscription = surface.dataModel.subscribe(path, (items) => {
        if (lengthOf(items) !== length) render(node);
      });
      cleanup(() => subscription.unsubscribe());
      return Array.from({ length }, (_, index) =>
        renderChild(list.componentId, {
          path: joinJsonPointer(path, String(index)),
          index,
        }),
      );
    };

    const ctx: DomRenderContext = {
      componentId: node.componentId,
      type: model.type,
      props,
      componentContext,
      dataContext,
      surface,
      document: doc,
      bind,
      prop: (name, onValue) => {
        const schema = surface.catalog.getComponent(model.type)?.schema;
        const value = Object.hasOwn(props, name)
          ? props[name]
          : schema?.properties?.[name]?.default;
        bind(value, onValue);
      },
      write: (binding, value) => {
        if (!isRecord(binding)) return;
        const path =
          surface.version === "v0.9" ? binding.path : binding["@path"];
        if (typeof path !== "string") return;
        try {
          dataContext.set(path, value);
        } catch (error) {
          reportError(error);
        }
      },
      renderChild,
      renderChildList,
      dispatch: (action) => {
        if (!isAction(action)) {
          void surface.dispatchError({
            code: "INVALID_ACTION",
            message: `Component '${node.componentId}' has no valid action.`,
          });
          return Promise.resolve();
        }
        const run = () => componentContext.dispatchAction(action);
        return dataContext.withUserActivation(run).catch(reportError);
      },
      checks: (onResult) => {
        const rules = props[surface.version === "v0.9" ? "checks" : "@checks"];
        const subscription = subscribeChecks(
          Array.isArray(rules) ? rules : undefined,
          dataContext,
          (result) => {
            try {
              onResult(result);
            } catch (error) {
              reportError(error);
            }
          },
        );
        cleanup(subscription.unsubscribe);
        onResult(subscription.value);
      },
      onDispose: cleanup,
      reportError,
      uniqueId: (suffix) => `${node.idBase}-${suffix}`,
      setAccessibilityTarget: (element) => {
        target = element;
      },
    };

    const renderer = Object.hasOwn(components, model.type)
      ? components[model.type]
      : undefined;
    const element = (renderer ?? fallback)(ctx);
    if (typeof props.weight === "number") {
      element.style.flexGrow = String(props.weight);
    }
    applyAccessibility(element, target ?? element, props, bind);
    return element;
  };

  const onCreated = surface.componentsModel.onCreated.subscribe((model) => {
    const nodes = [...(instances.get(model.id) ?? [])];
    for (const node of nodes) {
      if (node.model) continue;
      attach(node);
      render(node);
    }
  });
  const onDeleted = surface.componentsModel.onDeleted.subscribe((id) => {
    const nodes = [...(instances.get(id) ?? [])];
    for (const node of nodes) {
      detach(node);
      render(node);
    }
  });

  const root = createNode(
    surface.rootId,
    surface.rootId,
    "/",
    undefined,
    undefined,
  );
  wrapper.append(root.element);
  container.append(wrapper);

  let disposed = false;
  return {
    element: wrapper,
    dispose() {
      if (disposed) return;
      disposed = true;
      onCreated.unsubscribe();
      onDeleted.unsubscribe();
      disposeNode(root);
      wrapper.remove();
    },
  };
}

function applyAccessibility(
  element: HTMLElement,
  target: HTMLElement,
  props: Readonly<Record<string, unknown>>,
  bind: DomRenderContext["bind"],
) {
  const attributes = props["@accessibility"] ?? props.accessibility;
  if (!isRecord(attributes)) return;
  const isNamed = "label" in attributes || "description" in attributes;
  const needsRole =
    isNamed &&
    target === element &&
    GENERIC_TAGS.has(element.tagName) &&
    !element.hasAttribute("role");
  if (needsRole) element.setAttribute("role", "group");
  if ("label" in attributes) {
    bind(attributes.label, (label) =>
      setAttr(target, "aria-label", coerceToString(label) || null),
    );
  }
  if ("description" in attributes) {
    bind(attributes.description, (description) =>
      setAttr(target, "aria-description", coerceToString(description) || null),
    );
  }
  const { live } = attributes;
  if (typeof live === "string" && LIVE_VALUES.has(live)) {
    element.setAttribute("aria-live", live);
  }
  if ("hidden" in attributes) {
    bind(attributes.hidden, (hidden) => {
      setAttr(element, "aria-hidden", hidden === true ? "true" : null);
      setAttr(element, "inert", hidden === true);
    });
  }
}
