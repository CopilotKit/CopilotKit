import { createElement, useLayoutEffect, useRef } from "react";
import type { FC, ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { z } from "zod";
import { Catalog, commonTypeRef } from "../catalog/catalog";
import { basicCatalog } from "../catalogs/basic/catalog";
import { basicDomCatalog } from "../dom/basic-catalog";
import { a2uiRenderer } from "../dom/generative-ui-renderer";
import type {
  A2uiGenerativeUIRenderer,
  A2uiRendererOptions,
  A2uiRendererProps,
} from "../dom/generative-ui-renderer";
import type {
  DomCatalog,
  DomComponentRenderer,
  DomRenderContext,
} from "../dom/renderer";
import type {
  ComponentApi,
  FunctionImplementation,
  JsonSchema,
} from "../types";
import { isRecord, joinJsonPointer } from "../utils";
import { a2uiCommonTypes } from "./schemas";

/** The catalog id of {@link createCatalog} when `catalogId` is not given. */
const DEFAULT_CATALOG_ID = "copilotkit://custom-catalog";

// Definitions: what the agent may write.

/** One component: its props as a Zod object, and a description for the agent. */
export interface CatalogComponentDefinition<
  T extends z.core.$ZodShape = z.core.$ZodShape,
> {
  /** The props. Use the `Dynamic*Schema` helpers for props the agent may bind. */
  props: z.ZodObject<T, z.core.$ZodObjectConfig>;
  /** What the component is for. The agent reads it in the catalog. */
  description?: string;
}

/** Component name to its definition. */
export type CatalogDefinitions = Record<string, CatalogComponentDefinition>;

/** The props of component `K`, as its Zod schema declares them. */
export type PropsOf<D extends CatalogDefinitions, K extends keyof D> = z.infer<
  D[K]["props"]
>;

// Resolved props: what a renderer gets.

type DynamicTypes =
  | { path: string }
  | { "@path": string }
  | { call: string }
  | { "@call": string };
type ActionLike = { event: { name: string } } | { functionCall: unknown };
type ChildTemplateLike = { componentId: string; path: string };

/** One child of a template child list. Pass both fields to `children`. */
export interface ResolvedChildRef {
  id: string;
  /** The data path of this item, for the child's relative bindings. */
  basePath: string;
}

type IsDynamic<T> = [Extract<NonNullable<T>, DynamicTypes>] extends [never]
  ? false
  : true;
type IsChildList<T> = [Extract<NonNullable<T>, ChildTemplateLike>] extends [
  never,
]
  ? false
  : true;
type IsAction<T> = [NonNullable<T>] extends [never]
  ? false
  : [NonNullable<T>] extends [ActionLike]
    ? true
    : false;
type IsSettable<T> = IsChildList<T> extends true ? false : IsDynamic<T>;
type LiteralOf<T> = [Exclude<NonNullable<T>, DynamicTypes>] extends [never]
  ? unknown
  : Exclude<NonNullable<T>, DynamicTypes>;

/**
 * One prop as a renderer gets it: an action becomes a function that
 * dispatches it, a child list becomes ids and {@link ResolvedChildRef}
 * items, and a bindable value becomes its current value. Lists and objects
 * resolve item by item.
 */
export type ResolveA2uiProp<T> =
  IsAction<T> extends true
    ? (() => Promise<void>) | Extract<T, undefined>
    : IsChildList<T> extends true
      ? (string | ResolvedChildRef)[] | Extract<T, undefined>
      : IsDynamic<T> extends true
        ? LiteralOf<T> | Extract<T, undefined>
        : ResolveNested<T>;

type ResolveNested<T> = T extends readonly (infer Item)[]
  ? ResolveA2uiProp<Item>[]
  : T extends (...args: never[]) => unknown
    ? T
    : T extends object
      ? string extends keyof T
        ? T
        : ResolvedObject<T>
      : T;

type Setters<T> = {
  [K in keyof T as IsSettable<T[K]> extends true
    ? `set${Capitalize<string & K>}`
    : never]-?: (value: LiteralOf<T[K]>) => void;
};

type ResolvedObject<T> = { [K in keyof T]: ResolveA2uiProp<T[K]> } & Setters<T>;

/**
 * The props of a component as its renderer gets them: each prop resolved
 * (see {@link ResolveA2uiProp}), a `set<Prop>` setter for each bindable prop
 * that writes the data model, and the result of the component's `checks`.
 */
export type ResolveA2uiProps<T> = ResolvedObject<T> & {
  /** False when an error-severity check of the component fails. */
  isValid?: boolean;
  /** The messages of the failed checks. */
  validationErrors?: string[];
};

/** What a renderer of a {@link createCatalog} component gets. */
export interface RendererProps<T = Record<string, unknown>> {
  /**
   * The resolved props: bound values arrive as their current value, action
   * props as functions that dispatch the action, and each bindable prop also
   * gets a `set<Prop>` setter that writes the data model.
   */
  props: T;
  /**
   * Renders the child component `id`. For an item of a template child list,
   * pass its `basePath` too, so the child's relative bindings read that item.
   */
  children: (id: string, basePath?: string) => ReactNode;
  /** Dispatches an A2UI action, for example `{ event: { name: "save" } }`. */
  dispatch?: (action: unknown) => void;
}

/** A React component that renders one catalog component. */
export type ComponentRenderer<T = Record<string, unknown>> = FC<
  RendererProps<T>
>;

/** A renderer for each component of the definitions, with typed props. */
export type CatalogRenderers<D extends CatalogDefinitions> = {
  [K in keyof D]: ComponentRenderer<ResolveA2uiProps<z.infer<D[K]["props"]>>>;
};

/** Options for {@link createCatalog}. */
export interface CreateCatalogOptions {
  /** The catalog id. Defaults to `"copilotkit://custom-catalog"`. */
  catalogId?: string;
  /**
   * Adds the basic components (Text, Button, Row, ...) and the basic
   * functions. A custom component with the same name wins. Defaults to `false`.
   */
  includeBasicCatalog?: boolean;
  /**
   * Kept so 1.x call sites compile. Surfaces render A2UI 1.0, and the
   * catalog accepts the bindings and calls of both versions.
   */
  protocolVersion?: "v0.9" | "1.0";
}

// Zod props to A2UI JSON Schema.

const COMMON_REF = /^common_types\.json#\/\$defs\/([A-Za-z]+)$/;
const LOCAL_REF = /^#\/\$defs\/(.+)$/;
const BINDING_KEYS = new Set(["path", "@path"]);
const CALL_KEYS = new Set(["call", "@call"]);
const CALL_FIELDS = new Set([...CALL_KEYS, "args", "returnType", "catalogId"]);
const MAX_DEPTH = 32;

/** The common type of a binding-shaped object written by hand, such as `{ path }`. */
function handWrittenType(schema: JsonSchema) {
  const keys = Object.keys(schema.properties ?? {});
  if (keys.length === 0) return undefined;
  if (keys.every((key) => BINDING_KEYS.has(key))) return "DataBinding";
  const isCall =
    keys.some((key) => CALL_KEYS.has(key)) &&
    keys.every((key) => CALL_FIELDS.has(key));
  return isCall ? "FunctionCall" : undefined;
}

/**
 * Writes each hand-written binding or call object as a `$ref` to its common
 * type, which accepts both the v0.9 and the 1.0 form.
 */
function withCommonTypes(schema: JsonSchema): JsonSchema {
  const common = handWrittenType(schema);
  if (common) return commonTypeRef(common);
  const mapAll = (list: readonly JsonSchema[] | undefined) =>
    list?.map(withCommonTypes);
  const mapValues = (record: Record<string, JsonSchema> | undefined) =>
    record &&
    Object.fromEntries(
      Object.entries(record).map(([key, value]) => [
        key,
        withCommonTypes(value),
      ]),
    );
  const { additionalProperties } = schema;
  return {
    ...schema,
    ...(schema.properties && { properties: mapValues(schema.properties) }),
    ...(schema.$defs && { $defs: mapValues(schema.$defs) }),
    ...(schema.items && { items: withCommonTypes(schema.items) }),
    ...(schema.anyOf && { anyOf: mapAll(schema.anyOf) }),
    ...(schema.oneOf && { oneOf: mapAll(schema.oneOf) }),
    ...(schema.allOf && { allOf: mapAll(schema.allOf) }),
    ...(isRecord(additionalProperties) && {
      additionalProperties: withCommonTypes(additionalProperties),
    }),
  };
}

/** The JSON Schema of a component's props. The A2UI helper schemas become common-type refs. */
function propsSchema(props: z.ZodType, description: string | undefined) {
  const json = z.toJSONSchema(props, {
    io: "input",
    unrepresentable: "any",
    override: ({ zodSchema, jsonSchema }) => {
      const common = a2uiCommonTypes.get(zodSchema);
      if (!common) return;
      const { description: own } = jsonSchema;
      for (const key of Object.keys(jsonSchema)) delete jsonSchema[key];
      Object.assign(
        jsonSchema,
        commonTypeRef(common.name),
        own === undefined ? {} : { description: own },
      );
    },
  });
  // A plain JSON copy, typed as the catalog's schema subset.
  // react-doctor-disable-next-line react-doctor/no-json-parse-stringify-clone -- converts zod's output (which carries a hidden `~standard` key) to plain JSON once per component, not in a render
  const parsed: JsonSchema & { $schema?: string } = JSON.parse(
    JSON.stringify(json),
  );
  delete parsed.$schema;
  const schema = withCommonTypes(parsed);
  return description === undefined ? schema : { ...schema, description };
}

// How each prop resolves, read from its JSON Schema.

type PropKind =
  | { type: "static" | "dynamic" | "action" | "child" | "childList" }
  | { type: "object"; shape: ReadonlyMap<string, PropKind> }
  | { type: "array"; element: PropKind };

type UnionKind = "action" | "dynamic" | "childList" | "child";

const STATIC: PropKind = { type: "static" };
const UNION_ORDER: readonly UnionKind[] = [
  "action",
  "dynamic",
  "childList",
  "child",
];

function commonKind(schema: JsonSchema): UnionKind | undefined {
  const name =
    schema.$ref === undefined ? undefined : COMMON_REF.exec(schema.$ref)?.[1];
  switch (name) {
    case "Action":
      return "action";
    case "ChildList":
      return "childList";
    case "ComponentId":
    case "Child":
      return "child";
    case "DataBinding":
    case "FunctionCall":
    case "DynamicValue":
    case "DynamicString":
    case "DynamicNumber":
    case "DynamicBoolean":
    case "DynamicStringList":
      return "dynamic";
    case undefined:
    default:
      return undefined;
  }
}

/** How a union member resolves: by its common type, else by its keys. */
function variantKind(variant: JsonSchema): UnionKind | undefined {
  const common = commonKind(variant);
  if (common) return common;
  const keys = Object.keys(variant.properties ?? {});
  if (keys.includes("event") || keys.includes("functionCall")) return "action";
  if (keys.includes("componentId")) return "childList";
  return undefined;
}

function classify(
  schema: JsonSchema,
  defs: Readonly<Record<string, JsonSchema>>,
  depth = 0,
): PropKind {
  if (depth > MAX_DEPTH) return STATIC;
  const common = commonKind(schema);
  if (common) return { type: common };
  const local = schema.$ref && LOCAL_REF.exec(schema.$ref)?.[1];
  const target = local && Object.hasOwn(defs, local) ? defs[local] : undefined;
  if (target) return classify(target, defs, depth + 1);
  const variants = [...(schema.anyOf ?? []), ...(schema.oneOf ?? [])];
  const kinds = variants.map(variantKind);
  const found = UNION_ORDER.find((kind) => kinds.includes(kind));
  if (found) return { type: found };
  if (schema.items) {
    const element = classify(schema.items, defs, depth + 1);
    return element.type === "static" ? STATIC : { type: "array", element };
  }
  const shape = new Map<string, PropKind>();
  const properties = Object.entries(schema.properties ?? {});
  for (const [key, property] of properties) {
    const kind = classify(property, defs, depth + 1);
    if (kind.type !== "static") shape.set(key, kind);
  }
  return shape.size === 0 ? STATIC : { type: "object", shape };
}

/** The kind of each top-level prop. A `child` string prop is a child id, as in the basic catalog. */
function topLevelShape(schema: JsonSchema) {
  const defs = schema.$defs ?? {};
  const shape = new Map<string, PropKind>();
  const properties = Object.entries(schema.properties ?? {});
  for (const [key, property] of properties) {
    const kind = classify(property, defs);
    const isChildId =
      kind.type === "static" && key === "child" && property.type === "string";
    if (isChildId) shape.set(key, { type: "child" });
    else if (kind.type !== "static") shape.set(key, kind);
  }
  return { type: "object", shape } satisfies PropKind;
}

// React inside the DOM renderer.

function isTemplate(value: unknown): value is ChildTemplateLike {
  return (
    isRecord(value) &&
    typeof value.componentId === "string" &&
    typeof value.path === "string"
  );
}

function setterName(key: string) {
  return `set${key.charAt(0).toUpperCase()}${key.slice(1)}`;
}

function slotKey(id: string, basePath: string | undefined) {
  return `${id}\u0000${basePath ?? ""}`;
}

/** Puts a child's DOM element into the React tree. */
function DomSlot({ slot }: { slot: HTMLElement }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const host = ref.current;
    if (!host) return undefined;
    host.append(slot);
    return () => slot.remove();
  }, [slot]);
  return createElement("span", { ref, style: { display: "contents" } });
}

type ChildSlots = ReturnType<typeof childSlots>;

/**
 * The child elements of one render of a component. Each child sits in its
 * own `span`, so the renderer can swap the child's element in place before
 * React mounts it.
 */
function childSlots(ctx: DomRenderContext) {
  const slots = new Map<string, HTMLElement>();
  const wrap = (key: string, element: HTMLElement) => {
    const slot = ctx.document.createElement("span");
    slot.style.display = "contents";
    slot.append(element);
    slots.set(key, slot);
    return slot;
  };
  const slotFor = (id: string, basePath?: string) =>
    slots.get(slotKey(id, basePath)) ??
    wrap(
      slotKey(id, basePath),
      ctx.renderChild(id, basePath === undefined ? {} : { path: basePath }),
    );
  const list = (value: unknown) => {
    if (Array.isArray(value)) {
      const ids = value.filter((id): id is string => typeof id === "string");
      for (const id of ids) slotFor(id);
      return ids;
    }
    if (!isTemplate(value)) return [];
    const path = ctx.dataContext.resolvePath(value.path);
    const elements = ctx.renderChildList(value);
    return elements.map((element, index) => {
      const basePath = joinJsonPointer(path, String(index));
      wrap(slotKey(value.componentId, basePath), element);
      return { id: value.componentId, basePath };
    });
  };
  const render = (id: string, basePath?: string) =>
    createElement(DomSlot, {
      key: slotKey(id, basePath),
      slot: slotFor(id, basePath),
    });
  return { slotFor, list, render };
}

/**
 * Resolves `value` as `kind` says and calls `onValue` with the result, now
 * and again whenever a bound value in it changes.
 */
function bindValue(
  ctx: DomRenderContext,
  slots: ChildSlots,
  value: unknown,
  kind: PropKind,
  onValue: (value: unknown) => void,
) {
  switch (kind.type) {
    case "static":
      onValue(value);
      return;
    case "dynamic":
      ctx.bind(value, onValue);
      return;
    case "action":
      onValue(value === undefined ? undefined : () => ctx.dispatch(value));
      return;
    case "child":
      if (typeof value === "string") slots.slotFor(value);
      onValue(value);
      return;
    case "childList":
      onValue(value === undefined ? undefined : slots.list(value));
      return;
    case "array": {
      if (!Array.isArray(value)) {
        onValue(value);
        return;
      }
      const items: unknown[] = [...value];
      let ready = false;
      value.forEach((item, index) => {
        bindValue(ctx, slots, item, kind.element, (next) => {
          items[index] = next;
          if (ready) onValue([...items]);
        });
      });
      ready = true;
      onValue([...items]);
      return;
    }
    case "object": {
      if (!isRecord(value)) {
        onValue(value);
        return;
      }
      const fields: Record<string, unknown> = { ...value };
      let ready = false;
      for (const [key, child] of kind.shape) {
        if (child.type === "dynamic") {
          fields[setterName(key)] = (next: unknown) =>
            ctx.write(value[key], next);
        }
        bindValue(ctx, slots, value[key], child, (next) => {
          fields[key] = next;
          if (ready) onValue({ ...fields });
        });
      }
      ready = true;
      onValue({ ...fields });
      return;
    }
  }
}

/**
 * A renderer of any catalog component. Method syntax makes its parameter
 * bivariant, as in React's own types, so a renderer with the typed props of
 * its definition fits: the binder builds those props from the data.
 */
type HostedRenderer = {
  bivarianceHack(props: RendererProps): ReturnType<FC>;
}["bivarianceHack"];

/**
 * A DOM renderer that hosts the React component `Render` in a `div` with
 * its own React root. The root re-renders when a prop changes and unmounts
 * when the component is removed or rendered again.
 */
function hostComponent(Render: HostedRenderer, schema: JsonSchema) {
  const shape = topLevelShape(schema);
  const defaults = Object.fromEntries(
    Object.entries(schema.properties ?? {})
      .filter(([, property]) => property.default !== undefined)
      .map(([key, property]) => [key, property.default]),
  );
  const renderer: DomComponentRenderer = (ctx) => {
    const host = ctx.document.createElement("div");
    host.className = "a2ui-react";
    const root = createRoot(host);
    const slots = childSlots(ctx);
    const dispatch = (action: unknown) => void ctx.dispatch(action);
    let props: Record<string, unknown> = {};
    let validation = {};
    let ready = false;
    let disposed = false;
    const draw = () => {
      if (!ready || disposed) return;
      root.render(
        createElement(Render, {
          props: { ...props, ...validation },
          // oxlint-disable-next-line react/no-children-prop -- the renderer API names its child render function `children`
          children: slots.render,
          dispatch,
        }),
      );
    };
    bindValue(ctx, slots, { ...defaults, ...ctx.props }, shape, (value) => {
      if (isRecord(value)) props = value;
      draw();
    });
    const rules = ctx.props.checks ?? ctx.props["@checks"];
    if (Array.isArray(rules)) {
      ctx.checks((result) => {
        validation = {
          isValid: result.valid,
          validationErrors: result.messages,
        };
        draw();
      });
    }
    ready = true;
    draw();
    ctx.onDispose(() => {
      disposed = true;
      // Later, so a removal that happens while React renders does not
      // unmount a root in the middle of that render.
      queueMicrotask(() => root.unmount());
    });
    return host;
  };
  return renderer;
}

// The catalog.

/**
 * An A2UI catalog of React components, made by {@link createCatalog}. It is
 * a `Catalog`, it carries the DOM renderers that host the React components,
 * and it is a CopilotKit `generativeUI.renderer` itself.
 */
export class ReactA2uiCatalog
  extends Catalog
  implements A2uiGenerativeUIRenderer
{
  readonly kind = "a2ui";
  /** The renderer of each component, for `a2uiRenderer` and `mountA2ui`. */
  readonly domComponents: DomCatalog;
  #renderer: A2uiGenerativeUIRenderer | undefined;

  /**
   * @param id - The catalog id.
   * @param components - The component types.
   * @param functions - The functions.
   * @param domComponents - The renderer of each component type.
   */
  constructor(
    id: string,
    components: readonly ComponentApi[],
    functions: readonly FunctionImplementation[],
    domComponents: DomCatalog,
  ) {
    super(id, components, functions);
    this.domComponents = domComponents;
  }

  /**
   * A renderer for `generativeUI.renderer` with more options, such as a
   * `theme` or `onError`.
   *
   * @param options - The `a2uiRenderer` options, without `catalog`.
   * @example
   * ```tsx
   * <CopilotKitProvider generativeUI={{ renderer: catalog.renderer({ theme }) }} />
   * ```
   */
  renderer(options: Omit<A2uiRendererOptions, "catalog"> = {}) {
    return a2uiRenderer({ ...options, catalog: this });
  }

  /** The catalog JSON the agent gets. */
  get catalog() {
    return this.#defaultRenderer().catalog;
  }

  /** Draws one surface into `element`, as `a2uiRenderer({ catalog })` does. */
  mount(element: HTMLElement, props: A2uiRendererProps) {
    return this.#defaultRenderer().mount(element, props);
  }

  #defaultRenderer() {
    this.#renderer ??= this.renderer();
    return this.#renderer;
  }
}

/**
 * Makes an A2UI catalog from your React components. The definitions say
 * what the agent may write (Zod props and a description); the renderers
 * draw each component. TypeScript checks that every definition has a
 * renderer, and types each renderer's props as they arrive resolved.
 *
 * Use the result as `generativeUI={{ renderer: catalog }}`, in
 * `a2uiRenderer({ catalog })`, or anywhere a `Catalog` goes.
 *
 * @param definitions - Component name to `{ props, description }`.
 * @param renderers - Component name to a React component that gets `{ props, children, dispatch }`.
 * @param options - `catalogId`, and `includeBasicCatalog` to add the basic components.
 * @example
 * ```tsx
 * const catalog = createCatalog(
 *   { Greeting: { props: z.object({ name: DynamicStringSchema }) } },
 *   { Greeting: ({ props }) => <p>Hello, {props.name}</p> },
 *   { includeBasicCatalog: true },
 * );
 * ```
 */
export function createCatalog<D extends CatalogDefinitions>(
  definitions: D,
  renderers: CatalogRenderers<D>,
  options: CreateCatalogOptions = {},
) {
  const components: ComponentApi[] = [];
  const domComponents: Record<string, DomComponentRenderer> = {};
  for (const name in definitions) {
    const definition: CatalogComponentDefinition | undefined =
      definitions[name];
    if (!definition) continue;
    const { props, description } = definition;
    const schema = propsSchema(props, description);
    components.push({ name, schema });
    domComponents[name] = hostComponent(renderers[name], schema);
  }
  const catalogId = options.catalogId ?? DEFAULT_CATALOG_ID;
  if (options.includeBasicCatalog !== true) {
    return new ReactA2uiCatalog(catalogId, components, [], domComponents);
  }
  return new ReactA2uiCatalog(
    catalogId,
    [...basicCatalog.components.values(), ...components],
    [...basicCatalog.functions.values()],
    { ...basicDomCatalog, ...domComponents },
  );
}
