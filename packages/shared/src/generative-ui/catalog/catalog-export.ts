import {
  A2UI_CHILD_LIST_REF,
  A2UI_COMPONENT_ID_REF,
  GENERATIVE_UI_FUNCTIONS,
  childRefKind,
  functionCallers,
} from "../base";
import type {
  A2UIAllowedCallers,
  A2UIBasicFunctionInfo,
  A2UIFunctionPermissions,
  GenerativeUIComponentManifest,
  GenerativeUIFunctionManifest,
  GenerativeUIJSONSchema,
  GenerativeUIManifest,
} from "../base";
import type { GenerativeUI } from "./catalog";
import { toJsonSchema } from "./json-schema";
import { hasOwnKey, isRecord } from "../is-record";
import {
  ACTION_REF,
  DATA_BINDING_REF,
  DYNAMIC_REFS,
  FUNCTION_CALL_REF,
  isSameJson,
  mapSchema,
  CHECKABLE_REF,
  NO_EVENT_PARAMS,
  pointerSegment,
} from "./a2ui-common";

/** What `exportA2UICatalog` adds at the top of the catalog. */
export interface ExportA2UICatalogOptions {
  /** The title of the catalog. */
  title?: string;
  /** What the catalog is for. */
  description?: string;
  /** Markdown design guidelines for a model that writes this catalog. */
  instructions?: string;
}

/**
 * The A2UI 1.0 catalog definition of a generative UI, as a JSON value that
 * follows `catalog_definition.json`: one `components` entry per component,
 * with `component` as a `const`, `functions` for the built-ins and the
 * declared functions, and `$defs.anyComponent` / `$defs.anyFunction`. Other
 * A2UI tools (a validator, another renderer, a prompt builder) read it.
 *
 * - A prop that `child()` or `childList()` marks is a `ComponentId` or a
 *   `ChildList` reference; so is a slot. An event prop is an `Action`.
 * - Every other value, at any depth of a prop or of the args of a declared
 *   function, takes its literal schema, a `DataBinding` or a `FunctionCall`,
 *   because the renderer resolves dynamic values at any depth.
 * - Every function states `returnType` and `allowedCallers`: the built-ins
 *   are `rendererOnly`, and so is a declared function without
 *   `allowedCallers`, as in A2UI 1.0.
 * - A component with `parameterOrder` also writes its prop order to
 *   `metadata.extensions.standard_ui.order`, for tools that do not keep
 *   the JSON property order. An event with params writes their schema to
 *   `metadata.extensions.standard_ui.events.<event>.params`, because an
 *   `Action` ref does not carry it.
 *
 * @param ui - The generative UI to describe.
 * @param options - The title, description and instructions of the catalog.
 *
 * @example
 * ```ts
 * const catalog = exportA2UICatalog(shopUI, { title: "Acme shop" });
 * fs.writeFileSync("shop-catalog.json", JSON.stringify(catalog, null, 2));
 * ```
 */
export function exportA2UICatalog(
  ui: GenerativeUI,
  options: ExportA2UICatalogOptions = {},
) {
  return writeA2UICatalog(manifestDataOf(ui), options);
}

/**
 * The A2UI 1.0 catalog definition of a manifest: the catalog that a client
 * sends to the runtime. It is the catalog of {@link exportA2UICatalog} for
 * the same components and functions, made from their JSON Schema.
 *
 * A built-in function whose `parameters` is its short signature
 * (`{ type: "object", description: "<signature>" }`), as the client sends
 * it, gets typed args. Every other function is an app function, also when
 * it has the name of a built-in.
 *
 * @param manifest - The catalog id, the components and the functions of
 *   the manifest.
 * @param options - The title, description and instructions of the catalog.
 *
 * @example
 * ```ts
 * const catalog = exportA2UICatalogFromManifest(manifest);
 * const adapter = createA2uiAdapter({ catalogs: [toA2uiCatalog(catalog)] });
 * ```
 */
export function exportA2UICatalogFromManifest(
  manifest: Pick<
    GenerativeUIManifest,
    "catalogId" | "components" | "functions"
  >,
  options: ExportA2UICatalogOptions = {},
) {
  return writeA2UICatalog(manifest, options);
}

/** The catalog of {@link exportA2UICatalog}, from the catalog part of a manifest. */
function writeA2UICatalog(
  data: Pick<GenerativeUIManifest, "catalogId" | "components" | "functions">,
  options: ExportA2UICatalogOptions,
) {
  const components = Object.fromEntries(
    Object.entries(data.components).map(([name, manifest]) => [
      name,
      componentEntry(name, manifest),
    ]),
  );
  const functions: Record<string, GenerativeUIJSONSchema> = {};
  const functionManifests = Object.entries(data.functions);
  for (const [name, fn] of functionManifests) {
    const signature = builtInSignature(name, fn);
    functions[name] = functionEntry(name, fn, {
      description: fn.description,
      returnType: fn.returnType ?? "any",
      args:
        signature === null
          ? toDraft2020(
              rebaseRefs(
                dynamicArgs(fn.parameters),
                `#/functions/${pointerSegment(name)}/properties/args`,
              ),
            )
          : argsSchemaFromSignature(signature),
    });
  }
  const { title, description, instructions } = options;
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    protocolVersion: "1.0",
    catalogId: data.catalogId,
    ...(title === undefined ? {} : { title }),
    ...(description === undefined ? {} : { description }),
    ...(instructions === undefined ? {} : { instructions }),
    components,
    functions,
    $defs: {
      anyComponent: {
        ...oneOfRefs("components", Object.keys(components)),
        discriminator: { propertyName: "component" },
      },
      anyFunction: oneOfRefs("functions", Object.keys(functions)),
    },
  };
}

/**
 * The catalog part of the manifest of a generative UI, as a client sends
 * it: the components the model sees, the built-in functions (minus the
 * names that the app declares), then the declared functions. A declared
 * function with the name of a built-in replaces the built-in.
 */
function manifestDataOf(ui: GenerativeUI) {
  const functions: Record<string, GenerativeUIFunctionManifest> = {};
  const builtIns = Object.entries(GENERATIVE_UI_FUNCTIONS);
  for (const [name, info] of builtIns) {
    if (ui.functions.has(name)) continue;
    functions[name] = builtInManifest(info);
  }
  for (const [name, fn] of ui.functions) {
    functions[name] = {
      description: fn.description,
      parameters: toJsonSchema(fn.parameters),
      returnType: fn.returnType,
      allowedCallers: fn.allowedCallers,
      requiresUserActivation: fn.requiresUserActivation,
    };
  }
  return {
    catalogId: ui.id,
    components: ui.manifestComponents,
    functions,
  };
}

/**
 * A built-in function as a manifest entry: its args are the short
 * signature in `parameters.description`, not a full JSON Schema. The
 * client writes the same entry.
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

/**
 * The short signature of a built-in function, when the manifest entry
 * states its args as that signature and nothing else. Else `null`: the
 * entry is an app function with a JSON Schema for its args.
 */
function builtInSignature(name: string, fn: GenerativeUIFunctionManifest) {
  if (!hasOwnKey(GENERATIVE_UI_FUNCTIONS, name)) return null;
  const signature = GENERATIVE_UI_FUNCTIONS[name]!.parameters;
  const { type, description, ...rest } = fn.parameters;
  const isSignatureOnly =
    type === "object" &&
    description === signature &&
    Object.keys(rest).length === 0;
  return isSignatureOnly ? signature : null;
}

/**
 * One `components` entry. The `standard_ui` extension of the entry states
 * what an A2UI `Action` ref cannot, and what a JSON tool can lose:
 *
 * - `order`: the prop order (without `component`), when the component has
 *   `parameterOrder`.
 * - `events`: the params schema of each event that has params.
 */
function componentEntry(name: string, manifest: GenerativeUIComponentManifest) {
  const definition = toDraft2020(
    rebaseRefs(
      componentDefinition(name, manifest),
      `#/components/${pointerSegment(name)}`,
    ),
  );
  // A2UI 1.0 makes a component with `value` and `checks` a Checkable input.
  // A renderer reads the `allOf` to bind its `value` both ways.
  const entry = isCheckable(manifest)
    ? { ...definition, allOf: [{ $ref: CHECKABLE_REF }] }
    : definition;
  const extension: Record<string, unknown> = {};
  if (manifest.parameterOrder !== undefined) {
    const properties = isRecord(entry.properties) ? entry.properties : {};
    extension.order = Object.keys(properties).filter(
      (key) => key !== "component",
    );
  }
  const events = Object.fromEntries(
    Object.entries(manifest.events ?? {})
      .filter(([, event]) => !isSameJson(event.parameters, NO_EVENT_PARAMS))
      .map(([key, event]) => [key, { params: toDraft2020(event.parameters) }]),
  );
  if (Object.keys(events).length > 0) extension.events = events;
  if (Object.keys(extension).length === 0) return entry;
  return {
    ...entry,
    metadata: { extensions: { standard_ui: extension } },
  };
}

/** True when the props of a component have both `value` and `checks`. */
function isCheckable(manifest: GenerativeUIComponentManifest): boolean {
  const { properties } = manifest.props;
  return (
    isRecord(properties) &&
    hasOwnKey(properties, "value") &&
    hasOwnKey(properties, "checks")
  );
}

/**
 * `oneOf` over the entries of a section. JSON Schema wants at least one
 * variant, so an empty section (a UI with no components) matches nothing.
 */
function oneOfRefs(section: string, names: string[]) {
  if (names.length === 0) return { not: {} };
  return {
    oneOf: names.map((name) => ({
      $ref: `#/${section}/${pointerSegment(name)}`,
    })),
  };
}

/**
 * A schema in the draft 2020-12 dialect that the catalog declares. The
 * converter writes draft-07, where a tuple is `items: [...]` with
 * `additionalItems`; 2020-12 spells that `prefixItems` and `items`.
 */
function toDraft2020(schema: GenerativeUIJSONSchema): GenerativeUIJSONSchema {
  return mapSchema(schema, (node) => {
    const { items, additionalItems, ...rest } = node;
    if (!Array.isArray(items)) return node;
    return {
      ...rest,
      prefixItems: items,
      ...(additionalItems === undefined ? {} : { items: additionalItems }),
    };
  });
}

/** One `components` entry: the props as the model sets them, with the A2UI common types. */
function componentDefinition(
  name: string,
  manifest: GenerativeUIComponentManifest,
): GenerativeUIJSONSchema {
  const { properties, required, description, $defs, definitions } =
    manifest.props;
  const props = Object.fromEntries(
    Object.entries(isRecord(properties) ? properties : {}).map(
      ([key, schema]) => [key, dynamicProp(schema)],
    ),
  );
  const events = Object.fromEntries(
    Object.entries(manifest.events ?? {}).map(([key, event]) => [
      key,
      {
        $ref: ACTION_REF,
        ...(event.description ? { description: event.description } : {}),
      },
    ]),
  );
  const slots = Object.fromEntries(
    Object.entries(manifest.slots ?? {}).map(([key, kind]) => [
      key,
      { $ref: kind === "single" ? A2UI_COMPONENT_ID_REF : A2UI_CHILD_LIST_REF },
    ]),
  );
  const fields = { ...props, ...events, ...slots };
  const orderedFields =
    manifest.parameterOrder === undefined
      ? fields
      : Object.fromEntries(
          [...new Set([...manifest.parameterOrder, ...Object.keys(fields)])]
            .filter((key) => hasOwnKey(fields, key))
            .map((key) => [key, fields[key]]),
        );
  const text = manifest.description ?? description;
  return {
    type: "object",
    ...(typeof text === "string" ? { description: text } : {}),
    properties: { component: { const: name }, ...orderedFields },
    required: [
      "component",
      ...(Array.isArray(required) ? required.filter(isString) : []),
    ],
    // The definitions of the props schema, when its converter made some:
    // their values are dynamic like the props, and the references to them
    // are rebased onto this entry.
    ...withDynamicChildren({
      ...(isRecord($defs) ? { $defs } : {}),
      ...(isRecord(definitions) ? { definitions } : {}),
    }),
  };
}

/**
 * The schema with its local references (`#/...`) pointing into the place
 * it is embedded at. A converter that writes `$defs` refers to them from
 * the root of its own document; inside the catalog, that root is `base`.
 */
function rebaseRefs(
  schema: GenerativeUIJSONSchema,
  base: string,
): GenerativeUIJSONSchema {
  return mapSchema(schema, (node) => {
    const ref = node.$ref;
    // "#" is the root of the embedded schema (a recursive one refers to it).
    if (ref === "#") return { ...node, $ref: base };
    if (typeof ref === "string" && ref.startsWith("#/")) {
      return { ...node, $ref: `${base}${ref.slice(1)}` };
    }
    return node;
  });
}

const isString = (value: unknown): value is string => typeof value === "string";

/**
 * A prop as the catalog states it. A component reference stays one. Any
 * other value takes its literal schema, a data binding or a function call,
 * and so does every value inside it: the properties of an object, the
 * values of a record and the items of a list, because the renderer
 * resolves dynamic values at any depth. The variants of a union are
 * transformed in place.
 */
function dynamicProp(schema: unknown): GenerativeUIJSONSchema {
  if (!isRecord(schema)) return { $ref: DYNAMIC_REFS.unknown };
  if (childRefKind(schema)) return schema;
  const { description, ...literal } = withDynamicChildren(schema);
  return {
    ...(typeof description === "string" ? { description } : {}),
    anyOf: [literal, { $ref: DATA_BINDING_REF }, { $ref: FUNCTION_CALL_REF }],
  };
}

/** The schema with its nested values made dynamic, itself unchanged. */
function withDynamicChildren(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  const result = { ...schema };
  if (isRecord(schema.properties)) {
    result.properties = Object.fromEntries(
      Object.entries(schema.properties).map(([key, value]) => [
        key,
        dynamicProp(value),
      ]),
    );
  }
  if (isRecord(schema.items)) result.items = dynamicProp(schema.items);
  // A tuple, as the converter writes it; the catalog spells it prefixItems.
  if (Array.isArray(schema.items)) {
    result.items = schema.items.map((item) =>
      isRecord(item) ? dynamicProp(item) : item,
    );
  }
  if (isRecord(schema.additionalItems)) {
    result.additionalItems = dynamicProp(schema.additionalItems);
  }
  // The definitions a converter wrote: referenced from value positions.
  for (const key of ["$defs", "definitions"] as const) {
    const defs = schema[key];
    if (isRecord(defs)) {
      result[key] = Object.fromEntries(
        Object.entries(defs).map(([name, def]) => [
          name,
          isRecord(def) ? withDynamicChildren(def) : def,
        ]),
      );
    }
  }
  if (Array.isArray(schema.allOf)) {
    result.allOf = schema.allOf.map((part) =>
      isRecord(part) ? withDynamicChildren(part) : part,
    );
  }
  // The values of a record, by any key or by key pattern.
  if (isRecord(schema.additionalProperties)) {
    result.additionalProperties = dynamicProp(schema.additionalProperties);
  }
  if (isRecord(schema.patternProperties)) {
    result.patternProperties = Object.fromEntries(
      Object.entries(schema.patternProperties).map(([pattern, value]) => [
        pattern,
        dynamicProp(value),
      ]),
    );
  }
  for (const key of ["anyOf", "oneOf"] as const) {
    const variants = schema[key];
    if (Array.isArray(variants)) {
      result[key] = variants.map((variant) =>
        isRecord(variant) && !childRefKind(variant)
          ? withDynamicChildren(variant)
          : variant,
      );
    }
  }
  return result;
}

/**
 * The args of a declared function as the catalog states them: the object
 * stays an object, each arg takes a value, a binding or a function call.
 */
function dynamicArgs(schema: GenerativeUIJSONSchema): GenerativeUIJSONSchema {
  return withDynamicChildren(schema);
}

/** One `functions` entry, in the A2UI `FunctionDefinition` shape. */
function functionEntry(
  name: string,
  permissions: A2UIFunctionPermissions,
  parts: {
    description: string | undefined;
    returnType: string;
    args: GenerativeUIJSONSchema;
  },
): GenerativeUIJSONSchema {
  const callers = functionCallers(permissions);
  const allowedCallers: A2UIAllowedCallers =
    callers.renderer && callers.agent
      ? "rendererOrAgent"
      : callers.agent
        ? "agentOnly"
        : "rendererOnly";
  // The metaschema's activation rule has no `required`, so it also matches
  // an entry without the key: the value is always written out.
  // `args` is required only when an arg is.
  const argsRequired = hasRequiredArgs(parts.args);
  return {
    type: "object",
    ...(parts.description ? { description: parts.description } : {}),
    returnType: parts.returnType,
    allowedCallers,
    requiresUserActivation: permissions.requiresUserActivation === true,
    properties: { "@call": { const: name }, args: parts.args },
    required: argsRequired ? ["@call", "args"] : ["@call"],
  };
}

/**
 * True when an empty args object fails the schema: a key is required at
 * its top, in an `allOf` part, or in every variant of an `anyOf` / `oneOf`.
 */
function hasRequiredArgs(schema: unknown): boolean {
  if (!isRecord(schema)) return false;
  if (Array.isArray(schema.required) && schema.required.length > 0) return true;
  if (Array.isArray(schema.allOf) && schema.allOf.some(hasRequiredArgs)) {
    return true;
  }
  for (const key of ["anyOf", "oneOf"] as const) {
    const variants = schema[key];
    if (Array.isArray(variants) && variants.length > 0) {
      if (variants.every(hasRequiredArgs)) return true;
    }
  }
  return false;
}

/**
 * The JSON Schema of the args of a built-in function, from its short
 * TypeScript-like signature (`{ value: number; decimals?: number }`). Each
 * arg takes a literal, a binding or a function call, so a type maps to the
 * A2UI dynamic type; `[name: string]: T` becomes `additionalProperties`.
 *
 * @example
 * ```ts
 * argsSchemaFromSignature("{ value: string; min?: number }");
 * // { type: "object", properties: { value: { $ref: ".../DynamicString" }, min: { $ref: ".../DynamicNumber" } }, required: ["value"], additionalProperties: false }
 * ```
 */
export function argsSchemaFromSignature(
  signature: string,
): GenerativeUIJSONSchema {
  const body = signature.trim().replace(/^\{/, "").replace(/\}$/, "");
  const properties: Record<string, GenerativeUIJSONSchema> = {};
  const required: string[] = [];
  let additionalProperties: GenerativeUIJSONSchema | false = false;
  for (const part of body.split(";")) {
    const field = part.trim();
    if (field === "") continue;
    const index = field.match(/^\[\w+: string\]:\s*(.+)$/);
    if (index) {
      additionalProperties = typeSchema(index[1]!);
      continue;
    }
    const named = field.match(/^(\w+)(\?)?:\s*(.+)$/);
    if (!named) continue;
    properties[named[1]!] = typeSchema(named[3]!);
    if (!named[2]) required.push(named[1]!);
  }
  return {
    type: "object",
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties,
  };
}

/** The signature types that are one JSON type. */
const PLAIN_TYPES = new Set(["string", "number", "boolean"]);

function typeSchema(type: string): GenerativeUIJSONSchema {
  const trimmed = type.trim();
  const alternatives = trimmed.split("|").map((part) => part.trim());
  if (alternatives.length > 1) return unionSchema(alternatives);
  if (trimmed in DYNAMIC_REFS) return { $ref: DYNAMIC_REFS[trimmed] };
  if (trimmed.endsWith("[]")) {
    // The whole list can be bound or computed, like any other arg.
    return {
      anyOf: [
        { type: "array", items: typeSchema(trimmed.slice(0, -2)) },
        { $ref: DATA_BINDING_REF },
        { $ref: FUNCTION_CALL_REF },
      ],
    };
  }
  return { $ref: DYNAMIC_REFS.unknown };
}

/**
 * A union (`string | number`): the literal schema of each alternative, then
 * one binding and one function call, as a prop has them. It takes the same
 * values as an `anyOf` of the dynamic types. The A2UI validator of
 * `@standard_ui/a2ui` rejects every literal of an `anyOf` of dynamic types:
 * each dynamic type that does not match reports an error.
 */
function unionSchema(alternatives: string[]): GenerativeUIJSONSchema {
  const literals = alternatives.map((alternative) => {
    if (PLAIN_TYPES.has(alternative)) return { type: alternative };
    const schema = typeSchema(alternative);
    // A list: its literal form, without its own binding and call.
    return Array.isArray(schema.anyOf) ? schema.anyOf[0] : schema;
  });
  return {
    anyOf: [
      ...literals,
      { $ref: DATA_BINDING_REF },
      { $ref: FUNCTION_CALL_REF },
    ],
  };
}
