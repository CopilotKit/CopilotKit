import type {
  ChildRef,
  ChildRefKind,
  ComponentApi,
  ComponentRefMap,
  FunctionImplementation,
  JsonSchema,
} from "../types";
import { validateJsonSchema, type JsonSchemaIssue } from "./json-schema";

const COMMON_TYPE_REF = /(?:^|\/)common_types\.json#\/\$defs\/([A-Za-z]+)$/;
const LOCAL_DEF_REF = /^#\/\$defs\/([^/]+)$/;
const MAX_REF_DEPTH = 32;

/** A `$ref` to the A2UI common type `name`, for example `"DynamicString"`. */
export const commonTypeRef = (name: string): JsonSchema => ({
  $ref: `common_types.json#/$defs/${name}`,
});

const dynamic = (literal: JsonSchema): JsonSchema => ({
  anyOf: [literal, commonTypeRef("DataBinding"), commonTypeRef("FunctionCall")],
});

const checkList: JsonSchema = {
  type: "array",
  items: commonTypeRef("CheckRule"),
};
const accessibility = commonTypeRef("AccessibilityAttributes");

const COMPONENT_COMMON: JsonSchema = {
  type: "object",
  properties: {
    id: commonTypeRef("ComponentId"),
    component: { type: "string" },
    "@catalogId": { type: "string" },
    "@metadata": { type: "object" },
    accessibility,
    "@accessibility": accessibility,
    weight: { type: "number" },
  },
};

/**
 * The A2UI common types, loose enough to accept both wire versions: a
 * binding is `{ path }` (v0.9) or `{ "@path" }` (v1.0), a call is
 * `{ call, args?, returnType? }` (v0.9) or `{ "@call", args?, catalogId? }`
 * (v1.0).
 */
const COMMON_TYPES: Record<string, JsonSchema> = {
  ComponentId: { type: "string" },
  Child: commonTypeRef("ComponentId"),
  ChildList: {
    oneOf: [
      { type: "array", items: commonTypeRef("ComponentId") },
      {
        type: "object",
        properties: {
          componentId: commonTypeRef("ComponentId"),
          path: { type: "string" },
        },
        required: ["componentId", "path"],
        additionalProperties: false,
      },
    ],
  },
  DataBinding: {
    anyOf: [
      {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: { "@path": { type: "string" } },
        required: ["@path"],
        additionalProperties: false,
      },
    ],
  },
  FunctionCall: {
    anyOf: [
      {
        type: "object",
        properties: {
          call: { type: "string" },
          args: { type: "object" },
          returnType: { type: "string" },
        },
        required: ["call"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: {
          "@call": { type: "string" },
          args: { type: "object" },
          catalogId: { type: "string" },
        },
        required: ["@call"],
        additionalProperties: false,
      },
    ],
  },
  DynamicValue: { type: ["string", "number", "boolean", "array", "object"] },
  DynamicString: dynamic({ type: "string" }),
  DynamicNumber: dynamic({ type: "number" }),
  DynamicBoolean: dynamic({ type: "boolean" }),
  DynamicStringList: dynamic({ type: "array", items: { type: "string" } }),
  CheckRule: {
    type: "object",
    properties: {
      condition: commonTypeRef("DynamicBoolean"),
      message: { type: "string" },
    },
    required: ["condition"],
    additionalProperties: false,
  },
  Checkable: {
    type: "object",
    properties: { checks: checkList, "@checks": checkList },
  },
  Action: {
    anyOf: [
      {
        type: "object",
        properties: {
          event: {
            type: "object",
            properties: {
              name: { type: "string" },
              context: {
                type: "object",
                additionalProperties: commonTypeRef("DynamicValue"),
              },
              userMessage: commonTypeRef("DynamicString"),
            },
            required: ["name"],
            additionalProperties: false,
          },
        },
        required: ["event"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: { functionCall: commonTypeRef("FunctionCall") },
        required: ["functionCall"],
        additionalProperties: false,
      },
    ],
  },
  AccessibilityAttributes: {
    type: "object",
    properties: {
      label: commonTypeRef("DynamicString"),
      description: commonTypeRef("DynamicString"),
      live: { enum: ["off", "polite", "assertive"] },
      hidden: commonTypeRef("DynamicBoolean"),
    },
  },
  ComponentCommon: COMPONENT_COMMON,
};

const COMMON_KEYS = COMPONENT_COMMON.properties ?? {};

function commonTypeName(ref: string | undefined) {
  return ref === undefined ? undefined : COMMON_TYPE_REF.exec(ref)?.[1];
}

function resolveCommonType(ref: string) {
  const name = commonTypeName(ref);
  return name !== undefined && Object.hasOwn(COMMON_TYPES, name)
    ? COMMON_TYPES[name]
    : undefined;
}

/** Options for a {@link Catalog}. */
export interface CatalogOptions {
  /** Usage guidelines for the agent that writes UI with this catalog. */
  instructions?: string;
  description?: string;
}

/** What {@link Catalog.copyWith} replaces. Omitted fields keep their value. */
export interface CopyWithCatalogOptions extends CatalogOptions {
  catalogId?: string;
  components?: readonly ComponentApi[];
  functions?: readonly FunctionImplementation[];
}

/**
 * A set of component types and functions, identified by `catalogId` in
 * `createSurface` messages.
 *
 * Component props schemas use a JSON Schema subset. A prop whose schema is
 * `{ $ref: "common_types.json#/$defs/<Name>" }` (or the full
 * `https://a2ui.org/specification/v0_9/` or `v1_0/` URI) gets the A2UI
 * common type `<Name>`: `ComponentId`, `Child`, `ChildList`, `DataBinding`,
 * `FunctionCall`, `DynamicValue`, `DynamicString`, `DynamicNumber`,
 * `DynamicBoolean`, `DynamicStringList`, `CheckRule`, `Checkable`, `Action`,
 * `AccessibilityAttributes` or `ComponentCommon`.
 *
 * @example
 * ```ts
 * const catalog = new Catalog("my-catalog", [
 *   {
 *     name: "Card",
 *     schema: {
 *       type: "object",
 *       properties: { child: { $ref: "common_types.json#/$defs/ComponentId" } },
 *       required: ["child"],
 *     },
 *   },
 * ]);
 * catalog.refMap.get("Card"); // [{ path: ["child"], kind: "single" }]
 * ```
 */
export class Catalog {
  readonly id: string;
  readonly components: ReadonlyMap<string, ComponentApi>;
  readonly functions: ReadonlyMap<string, FunctionImplementation>;
  /** The child references of each component type, from its props schema. */
  readonly refMap: ComponentRefMap;
  readonly instructions?: string;
  readonly description?: string;

  /**
   * @param id - The catalog id, for example `"https://a2ui.org/specification/v1_0/basic_catalog.json"`.
   * @param components - The component types. A later entry replaces an earlier one with the same name.
   * @param functions - The functions, as a list or keyed by name.
   * @param options - Instructions and description.
   */
  constructor(
    id: string,
    components: readonly ComponentApi[] = [],
    functions:
      | readonly FunctionImplementation[]
      | Readonly<Record<string, FunctionImplementation>> = [],
    options: CatalogOptions = {},
  ) {
    this.id = id;
    this.components = new Map(components.map((api) => [api.name, api]));
    const functionList = Array.isArray(functions)
      ? functions
      : Object.values(functions);
    this.functions = new Map(functionList.map((fn) => [fn.name, fn]));
    this.refMap = new Map(
      components.map((api) => [api.name, collectChildRefs(api.schema)]),
    );
    this.instructions = options.instructions;
    this.description = options.description;
  }

  getComponent(name: string) {
    return this.components.get(name);
  }

  hasComponent(name: string) {
    return this.components.has(name);
  }

  getFunction(name: string) {
    return this.functions.get(name);
  }

  /**
   * Checks the props of one component against its catalog schema. The
   * envelope keys (`id`, `component`, `@catalogId`, `@metadata`) and the
   * common keys (`accessibility`, `@accessibility`, `weight`) are checked
   * against the A2UI common types unless the schema declares them itself,
   * so a schema with `additionalProperties: false` does not report them.
   *
   * @param componentName - The component type, for example `"Text"`.
   * @param props - The component as sent, with or without its envelope keys.
   * @returns The issues, empty when the props are valid. An unknown
   * component type gives one issue at `"/"`.
   */
  validateProps(
    componentName: string,
    props: Readonly<Record<string, unknown>>,
  ) {
    const api = this.components.get(componentName);
    if (!api) {
      const message = `Unknown component '${componentName}' in catalog '${this.id}'.`;
      return [{ path: "/", message }] satisfies JsonSchemaIssue[];
    }
    const declared = api.schema.properties ?? {};
    const envelope: Record<string, unknown> = {};
    const own: Record<string, unknown> = {};
    const entries = Object.entries(props);
    for (const [key, value] of entries) {
      const isEnvelopeKey =
        Object.hasOwn(COMMON_KEYS, key) && !Object.hasOwn(declared, key);
      (isEnvelopeKey ? envelope : own)[key] = value;
    }
    const options = { resolveRef: resolveCommonType };
    return [
      ...validateJsonSchema(COMPONENT_COMMON, envelope, options),
      ...validateJsonSchema(api.schema, own, options),
    ];
  }

  /**
   * A new catalog with some fields replaced.
   *
   * @param options - The fields to replace.
   * @example
   * ```ts
   * const mine = basicCatalog.copyWith({
   *   catalogId: "my-catalog",
   *   components: [...basicCatalog.components.values(), myChart],
   * });
   * ```
   */
  copyWith(options: CopyWithCatalogOptions = {}) {
    return new Catalog(
      options.catalogId ?? this.id,
      options.components ?? [...this.components.values()],
      options.functions ?? [...this.functions.values()],
      {
        instructions: options.instructions ?? this.instructions,
        description: options.description ?? this.description,
      },
    );
  }
}

function refKind(schema: JsonSchema): ChildRefKind | undefined {
  switch (commonTypeName(schema.$ref)) {
    case "ComponentId":
    case "Child":
      return "single";
    case "ChildList":
      return "list";
    case undefined:
    default:
      return undefined;
  }
}

function refKey(ref: ChildRef) {
  return `${ref.kind}\u0000${ref.path.join("\u0000")}`;
}

function under(key: string, refs: readonly ChildRef[]) {
  return refs.map((ref) => ({ path: [key, ...ref.path], kind: ref.kind }));
}

function canHoldString(schema: JsonSchema | boolean | undefined) {
  if (schema === true) return true;
  return typeof schema === "object" && (schema.type ?? "string") === "string";
}

function canHoldStringArray(schema: JsonSchema | boolean | undefined) {
  if (schema === true) return true;
  if (typeof schema !== "object") return false;
  if (schema.type === undefined) return true;
  return (
    schema.type === "array" &&
    (schema.items === undefined || canHoldString(schema.items))
  );
}

function conventionalRef(key: string, schema: JsonSchema): ChildRef[] {
  if (key === "child" && schema.type === "string") {
    return [{ path: [key], kind: "single" }];
  }
  const isStringArray = schema.type === "array" && canHoldStringArray(schema);
  if (key === "children" && isStringArray) {
    return [{ path: [key], kind: "list" }];
  }
  return [];
}

/**
 * The child references of a props schema. A prop is a reference when its
 * schema is a `$ref` to the common type `ComponentId` / `Child` (one id)
 * or `ChildList`; an array of ids counts as a list. Walks `properties`,
 * `items` (as `"*"`), `allOf`, local `#/$defs/` refs, and `anyOf` / `oneOf`
 * (a reference counts only when every alternative has it). As in web_core,
 * a `child` string prop and a `children` string-array prop count too, and
 * so do `child` / `children` under an open `additionalProperties`.
 */
function collectChildRefs(root: JsonSchema) {
  const walk = (schema: JsonSchema, stack: readonly JsonSchema[]) => {
    if (stack.includes(schema) || stack.length > MAX_REF_DEPTH) return [];
    const kind = refKind(schema);
    if (kind) return [{ path: [], kind }];
    const next = [...stack, schema];
    const refs: ChildRef[] = [];
    const defName = schema.$ref && LOCAL_DEF_REF.exec(schema.$ref)?.[1];
    const target =
      defName && root.$defs && Object.hasOwn(root.$defs, defName)
        ? root.$defs[defName]
        : undefined;
    if (target) refs.push(...walk(target, next));
    const unions = [schema.anyOf, schema.oneOf];
    for (const variants of unions) {
      if (!variants?.length) continue;
      const perVariant = variants.map((variant) => walk(variant, next));
      const [first = []] = perVariant;
      const shared = first.filter((ref) =>
        perVariant.every((list) => list.some((r) => refKey(r) === refKey(ref))),
      );
      refs.push(...shared);
    }
    const allOf = schema.allOf ?? [];
    for (const variant of allOf) refs.push(...walk(variant, next));
    const properties = Object.entries(schema.properties ?? {});
    for (const [key, property] of properties) {
      const found = walk(property, next);
      refs.push(
        ...(found.length ? under(key, found) : conventionalRef(key, property)),
      );
    }
    if (schema.items) {
      const itemRefs = walk(schema.items, next);
      const [only] = itemRefs;
      const isIdArray =
        itemRefs.length === 1 &&
        only?.kind === "single" &&
        only.path.length === 0;
      refs.push(
        ...(isIdArray
          ? [{ path: [], kind: "list" as const }]
          : under("*", itemRefs)),
      );
    }
    return refs;
  };
  const refs = walk(root, []);
  const declared = root.properties ?? {};
  const extra = root.additionalProperties;
  if (!Object.hasOwn(declared, "child") && canHoldString(extra)) {
    refs.push({ path: ["child"], kind: "single" });
  }
  if (!Object.hasOwn(declared, "children") && canHoldStringArray(extra)) {
    refs.push({ path: ["children"], kind: "list" });
  }
  return [...new Map(refs.map((ref) => [refKey(ref), ref])).values()];
}
