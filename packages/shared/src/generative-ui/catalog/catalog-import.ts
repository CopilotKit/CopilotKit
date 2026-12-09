import {
  A2UI_CHILD_LIST_REF,
  A2UI_COMPONENT_ID_REF,
  GENERATIVE_UI_FUNCTIONS,
  childRefKind,
} from "../base";
import type {
  A2UIAllowedCallers,
  A2UIBasicFunctionInfo,
  A2UIFunctionReturnType,
  GenerativeUIComponentManifest,
  GenerativeUIJSONSchema,
  GenerativeUIManifest,
} from "../base";
import { hasOwnKey, isRecord } from "../is-record";
import {
  ACTION_REF,
  COMMON,
  DATA_BINDING_REF,
  FUNCTION_CALL_REF,
  isSameJson,
  mapSchema,
  NO_EVENT_PARAMS,
  pointerSegment,
} from "./a2ui-common";
import { argsSchemaFromSignature } from "./catalog-export";
import { GenerativeUIError } from "./errors";

/** The catalog part of a manifest: what an A2UI catalog definition holds. */
export type ImportedA2UICatalog = Pick<
  GenerativeUIManifest,
  "catalogId" | "components" | "functions"
>;

type ComponentEvent = NonNullable<
  GenerativeUIComponentManifest["events"]
>[string];
type SlotKind = NonNullable<GenerativeUIComponentManifest["slots"]>[string];

// Standard UI writes a single child as a `Child` ref, not `ComponentId`.
const CHILD_REF = `${COMMON}Child`;

// The key of the Standard UI extension in the `metadata` of a component.
const STANDARD_UI_EXTENSION = "standard_ui";

// The plain schema of each A2UI dynamic type, by its ref.
const PLAIN_TYPES: Record<string, GenerativeUIJSONSchema> = {
  [`${COMMON}DynamicString`]: { type: "string" },
  [`${COMMON}DynamicNumber`]: { type: "number" },
  [`${COMMON}DynamicBoolean`]: { type: "boolean" },
  [`${COMMON}DynamicStringList`]: { type: "array", items: { type: "string" } },
  [`${COMMON}DynamicValue`]: {},
};

const RETURN_TYPES: Record<A2UIFunctionReturnType, true> = {
  string: true,
  number: true,
  boolean: true,
  array: true,
  object: true,
  validationResult: true,
  any: true,
  void: true,
};

const ALLOWED_CALLERS: Record<A2UIAllowedCallers, true> = {
  rendererOnly: true,
  agentOnly: true,
  rendererOrAgent: true,
};

/**
 * Reads an A2UI 1.0 catalog definition and gives back the catalog part of a
 * `GenerativeUIManifest`: `catalogId`, `components` and `functions`. It is
 * the reverse of `exportA2UICatalogFromManifest`. Add `targets` and `surfaces` to get a
 * full manifest.
 *
 * - A component prop that is a `ComponentId` or `Child` ref is a `single`
 *   slot. A `ChildList` ref is a `multiple` slot. An `Action` ref is an
 *   event. Every other prop goes in `props`.
 * - A value that takes a literal, a `DataBinding` or a `FunctionCall` gives
 *   back its literal schema, at any depth. A `Dynamic*` ref gives back its
 *   plain type, for example `DynamicString` gives `{ type: "string" }`.
 * - `parameterOrder` comes from `metadata.extensions.standard_ui.order`.
 *   With no such list, it comes from the property order, but only when that
 *   order is not props, then events, then slots.
 * - A function with a built-in name and the built-in args gives back the
 *   built-in manifest.
 *
 * @param catalog - The catalog definition, for example the parsed JSON of a
 *   `catalog.json` file.
 * @throws {GenerativeUIError} With code `"invalid_arguments"` when the
 *   catalog is not an object with a string `catalogId` and a `components`
 *   object, or when an entry is not valid. The message names the entry.
 *
 * @example
 * ```ts
 * const { catalogId, components, functions } = importA2UICatalog(
 *   JSON.parse(fs.readFileSync("shop-catalog.json", "utf8")),
 * );
 * ```
 */
export function importA2UICatalog(catalog: unknown) {
  if (!isRecord(catalog)) throw catalogError("the catalog must be an object.");
  const { catalogId, components, functions = {} } = catalog;
  if (typeof catalogId !== "string") {
    throw catalogError("the catalog must have a string catalogId.");
  }
  if (!isRecord(components)) {
    throw catalogError(`catalog "${catalogId}" must have a components object.`);
  }
  if (!isRecord(functions)) {
    throw catalogError(
      `the functions of catalog "${catalogId}" must be an object.`,
    );
  }
  const result: ImportedA2UICatalog = {
    catalogId,
    components: Object.fromEntries(
      Object.entries(components).map(([name, entry]) => [
        name,
        importComponent(name, entry),
      ]),
    ),
    functions: Object.fromEntries(
      Object.entries(functions).map(([name, entry]) => [
        name,
        importFunction(name, entry),
      ]),
    ),
  };
  return result;
}

function catalogError(message: string) {
  return new GenerativeUIError(
    "invalid_arguments",
    `[generativeUI] importA2UICatalog: ${message}`,
  );
}

/** One `components` entry as a component manifest. */
function importComponent(name: string, entry: unknown) {
  const where = `component "${name}"`;
  if (!isRecord(entry)) throw catalogError(`${where} must be an object.`);
  const properties = entry.properties;
  const hasComponentConst =
    isRecord(properties) &&
    isRecord(properties.component) &&
    properties.component.const === name;
  if (!hasComponentConst) {
    throw catalogError(
      `${where} must have properties.component with const "${name}".`,
    );
  }
  const extension = standardUIExtension(entry);
  const schema = toLocalSchema(entry, `#/components/${pointerSegment(name)}`);
  const fields = Object.entries(
    isRecord(schema.properties) ? schema.properties : {},
  ).filter(([key]) => key !== "component");
  const propEntries: [string, unknown][] = [];
  const eventEntries: [string, ComponentEvent][] = [];
  const slotEntries: [string, SlotKind][] = [];
  for (const [key, value] of fields) {
    const ref = isRecord(value) ? value.$ref : undefined;
    switch (ref) {
      case A2UI_COMPONENT_ID_REF:
      case CHILD_REF:
        slotEntries.push([key, "single"]);
        break;
      case A2UI_CHILD_LIST_REF:
        slotEntries.push([key, "multiple"]);
        break;
      case ACTION_REF:
        eventEntries.push([
          key,
          {
            ...descriptionOf(value),
            parameters: eventParameters(extension, key),
          },
        ]);
        break;
      default:
        propEntries.push([key, staticProp(value)]);
    }
  }
  const required = Array.isArray(schema.required)
    ? schema.required.filter(
        (key): key is string => typeof key === "string" && key !== "component",
      )
    : [];
  const { $defs, definitions } = schema;
  const parameterOrder = importParameterOrder(
    fields.map(([key]) => key),
    [propEntries, eventEntries, slotEntries].flatMap((group) =>
      group.map(([key]) => key),
    ),
    extension.order,
  );
  return {
    ...descriptionOf(schema),
    props: {
      type: "object",
      properties: Object.fromEntries(propEntries),
      ...(required.length > 0 ? { required } : {}),
      // The definitions of the props schema, back to plain values.
      ...withStaticChildren({
        ...(isRecord($defs) ? { $defs } : {}),
        ...(isRecord(definitions) ? { definitions } : {}),
      }),
    },
    ...(eventEntries.length > 0
      ? { events: Object.fromEntries(eventEntries) }
      : {}),
    ...(slotEntries.length > 0
      ? { slots: Object.fromEntries(slotEntries) }
      : {}),
    ...(parameterOrder === undefined ? {} : { parameterOrder }),
  };
}

/** `metadata.extensions.standard_ui` of a component entry, or an empty object. */
function standardUIExtension(entry: Record<string, unknown>) {
  const metadata = isRecord(entry.metadata) ? entry.metadata : {};
  const extensions = isRecord(metadata.extensions) ? metadata.extensions : {};
  const extension = extensions[STANDARD_UI_EXTENSION];
  return isRecord(extension) ? extension : {};
}

/**
 * The event parameters that the Standard UI extension states for `key`.
 * With none, the event takes an object with no keys.
 */
function eventParameters(
  extension: Record<string, unknown>,
  key: string,
): GenerativeUIJSONSchema {
  const events = isRecord(extension.events) ? extension.events : {};
  const event = hasOwnKey(events, key) ? events[key] : undefined;
  if (isRecord(event) && isRecord(event.params)) {
    return mapSchema(event.params, fromDraft2020);
  }
  // An event with no stated params takes none.
  return { ...NO_EVENT_PARAMS };
}

/**
 * The positional order of the props, slots and events, or `undefined` when
 * the catalog does not set one.
 *
 * @param fieldOrder - The keys of the entry, in JSON property order.
 * @param defaultOrder - The order that the export writes when a component
 *   has no `parameterOrder`: props, then events, then slots.
 * @param extensionOrder - `order` of the Standard UI extension, if any.
 */
function importParameterOrder(
  fieldOrder: string[],
  defaultOrder: string[],
  extensionOrder: unknown,
) {
  if (Array.isArray(extensionOrder)) {
    const known = new Set(fieldOrder);
    const order = [
      ...new Set(
        extensionOrder.filter(
          (key): key is string => typeof key === "string" && known.has(key),
        ),
      ),
    ];
    return order.length > 0 ? order : undefined;
  }
  const isDefaultOrder = fieldOrder.every(
    (key, index) => defaultOrder[index] === key,
  );
  return isDefaultOrder ? undefined : fieldOrder;
}

/** One `functions` entry as a function manifest. */
function importFunction(name: string, entry: unknown) {
  const where = `function "${name}"`;
  if (!isRecord(entry)) throw catalogError(`${where} must be an object.`);
  const properties = entry.properties;
  const call = isRecord(properties) ? properties["@call"] : undefined;
  const hasCallConst =
    isRecord(properties) && isRecord(call) && call.const === name;
  if (!hasCallConst) {
    throw catalogError(
      `${where} must have properties["@call"] with const "${name}".`,
    );
  }
  const args = properties.args;
  const builtIn = hasOwnKey(GENERATIVE_UI_FUNCTIONS, name)
    ? GENERATIVE_UI_FUNCTIONS[name]
    : undefined;
  // An app function can take the name and the args of a built-in, with
  // other caller rules. It is the built-in only when those match too.
  const isBuiltIn =
    builtIn !== undefined &&
    isSameJson(args, argsSchemaFromSignature(builtIn.parameters)) &&
    entry.returnType === builtIn.returnType &&
    entry.allowedCallers === builtIn.allowedCallers &&
    (entry.requiresUserActivation === true) ===
      (builtIn.requiresUserActivation === true);
  if (isBuiltIn) return builtInManifest(builtIn);
  const { returnType, allowedCallers } = entry;
  return {
    ...descriptionOf(entry),
    parameters: isRecord(args)
      ? withStaticChildren(
          toLocalSchema(
            args,
            `#/functions/${pointerSegment(name)}/properties/args`,
          ),
        )
      : { type: "object", properties: {} },
    ...(isReturnType(returnType) ? { returnType } : {}),
    ...(isAllowedCallers(allowedCallers) ? { allowedCallers } : {}),
    ...(entry.requiresUserActivation === true
      ? { requiresUserActivation: true }
      : {}),
  };
}

/**
 * The manifest of a built-in function, in the shape that the manifest
 * builder writes: `parameters` holds the short signature as `description`.
 */
function builtInManifest(info: A2UIBasicFunctionInfo) {
  return {
    description: info.description,
    parameters: { type: "object", description: info.parameters },
    returnType: info.returnType,
    allowedCallers: info.allowedCallers,
    ...(info.requiresUserActivation ? { requiresUserActivation: true } : {}),
  };
}

function isReturnType(value: unknown): value is A2UIFunctionReturnType {
  return typeof value === "string" && hasOwnKey(RETURN_TYPES, value);
}

function isAllowedCallers(value: unknown): value is A2UIAllowedCallers {
  return typeof value === "string" && hasOwnKey(ALLOWED_CALLERS, value);
}

/** `{ description }` when the schema has a string description, else `{}`. */
function descriptionOf(schema: unknown) {
  return isRecord(schema) && typeof schema.description === "string"
    ? { description: schema.description }
    : {};
}

/**
 * The schema as it was before the export put it in the catalog: a tuple is
 * `items: [...]` with `additionalItems` again (draft-07, not 2020-12), and
 * a local ref points to the root of the schema, not to `base` in the
 * catalog.
 */
function toLocalSchema(schema: GenerativeUIJSONSchema, base: string) {
  return mapSchema(schema, (node) => {
    const local = fromDraft2020(node);
    const ref = local.$ref;
    if (ref === base) return { ...local, $ref: "#" };
    if (typeof ref === "string" && ref.startsWith(`${base}/`)) {
      return { ...local, $ref: `#${ref.slice(base.length)}` };
    }
    return local;
  });
}

/**
 * A tuple node as the manifest states it: `items: [...]` with
 * `additionalItems` (draft-07), not `prefixItems` with `items` (2020-12).
 */
function fromDraft2020(node: GenerativeUIJSONSchema): GenerativeUIJSONSchema {
  const { prefixItems, items, ...rest } = node;
  if (!Array.isArray(prefixItems)) return node;
  return {
    ...rest,
    items: prefixItems,
    ...(items === undefined ? {} : { additionalItems: items }),
  };
}

/**
 * A prop as the props schema states it. A component ref stays one. A value
 * that takes a literal, a binding or a function call gives back the
 * literal, with the description of the value. The values inside it are
 * made plain too.
 */
function staticProp(schema: unknown): unknown {
  if (!isRecord(schema) || childRefKind(schema)) return schema;
  const literal = dynamicLiteral(schema);
  if (literal === undefined) return withStaticChildren(schema);
  return { ...withStaticChildren(literal), ...descriptionOf(schema) };
}

/**
 * The literal schema of a dynamic value: `{ description?, anyOf: [literal,
 * DataBinding, FunctionCall] }`. `undefined` for any other schema.
 */
function dynamicLiteral(schema: Record<string, unknown>) {
  const variants = schema.anyOf;
  const hasOnlyWrapperKeys = Object.keys(schema).every(
    (key) => key === "anyOf" || key === "description",
  );
  if (!hasOnlyWrapperKeys || !Array.isArray(variants)) return undefined;
  if (variants.length !== 3) return undefined;
  const [literal, binding, call] = variants;
  const isWrapper =
    isRecord(literal) &&
    isRecord(binding) &&
    binding.$ref === DATA_BINDING_REF &&
    isRecord(call) &&
    call.$ref === FUNCTION_CALL_REF;
  return isWrapper ? literal : undefined;
}

/**
 * The schema with its nested values made plain: the reverse of the export's
 * `withDynamicChildren`. A `Dynamic*` ref becomes its plain type.
 */
function withStaticChildren(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  const { $ref, ...rest } = schema;
  if (typeof $ref === "string" && hasOwnKey(PLAIN_TYPES, $ref)) {
    return { ...PLAIN_TYPES[$ref], ...rest };
  }
  const result = { ...schema };
  if (isRecord(schema.properties)) {
    result.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([key, value]) => [
        key,
        staticProp(value),
      ]),
    );
  }
  if (isRecord(schema.items)) result.items = staticProp(schema.items);
  if (Array.isArray(schema.items)) result.items = schema.items.map(staticProp);
  if (isRecord(schema.additionalItems)) {
    result.additionalItems = staticProp(schema.additionalItems);
  }
  for (const key of ["$defs", "definitions"] as const) {
    const defs = schema[key];
    if (isRecord(defs)) {
      result[key] = Object.fromEntries(
        Object.entries(defs).map(([name, def]) => [
          name,
          isRecord(def) ? withStaticChildren(def) : def,
        ]),
      );
    }
  }
  if (Array.isArray(schema.allOf)) {
    result.allOf = schema.allOf.map((part) =>
      isRecord(part) ? withStaticChildren(part) : part,
    );
  }
  if (isRecord(schema.additionalProperties)) {
    result.additionalProperties = staticProp(schema.additionalProperties);
  }
  if (isRecord(schema.patternProperties)) {
    result.patternProperties = Object.fromEntries(
      Object.entries(schema.patternProperties).map(([pattern, value]) => [
        pattern,
        staticProp(value),
      ]),
    );
  }
  for (const key of ["anyOf", "oneOf"] as const) {
    const variants = schema[key];
    if (Array.isArray(variants)) {
      result[key] = variants.map((variant) =>
        isRecord(variant) && !childRefKind(variant)
          ? withStaticChildren(variant)
          : variant,
      );
    }
  }
  return result;
}
