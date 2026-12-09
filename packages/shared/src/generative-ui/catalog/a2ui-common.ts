import type { GenerativeUIJSONSchema } from "../base";
import { hasOwnKey, isRecord } from "../is-record";

// The A2UI common types that a catalog refers to, and a walker for JSON
// Schema, and a JSON compare. The catalog export and the catalog import
// use them.

export const COMMON = "common_types.json#/$defs/";
export const DATA_BINDING_REF = `${COMMON}DataBinding`;
export const FUNCTION_CALL_REF = `${COMMON}FunctionCall`;
export const ACTION_REF = `${COMMON}Action`;
export const CHECKABLE_REF = `${COMMON}Checkable`;
export const DYNAMIC_REFS: Record<string, string> = {
  string: `${COMMON}DynamicString`,
  number: `${COMMON}DynamicNumber`,
  boolean: `${COMMON}DynamicBoolean`,
  "string[]": `${COMMON}DynamicStringList`,
  unknown: `${COMMON}DynamicValue`,
};

/** Keywords whose value is data, not a schema. */
export const LITERAL_KEYWORDS = new Set([
  "default",
  "const",
  "enum",
  "examples",
]);

/** Keywords whose value is a map from a name to a schema. */
export const SCHEMA_MAP_KEYWORDS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
]);

/**
 * Walks a JSON Schema and rebuilds each schema node with `transform`, the
 * children first. The names in `properties` and the definition maps are
 * names, not keywords: a prop called `default` is a schema, while the
 * `default` of a schema is data and stays as it is.
 */
export function mapSchema(
  schema: GenerativeUIJSONSchema,
  transform: (node: Record<string, unknown>) => Record<string, unknown>,
): GenerativeUIJSONSchema {
  const visitValue = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(visitValue);
    return isRecord(value) ? visitNode(value) : value;
  };
  const visitNode = (
    node: Record<string, unknown>,
  ): Record<string, unknown> => {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      if (LITERAL_KEYWORDS.has(key)) result[key] = value;
      else if (SCHEMA_MAP_KEYWORDS.has(key) && isRecord(value)) {
        result[key] = Object.fromEntries(
          Object.entries(value).map(([name, entry]) => [
            name,
            isRecord(entry) ? visitNode(entry) : entry,
          ]),
        );
      } else result[key] = visitValue(value);
    }
    return transform(result);
  };
  return visitNode(schema);
}

/** A name as a JSON Pointer segment in a URI fragment: `acme/Card` is `acme~1Card`. */
export function pointerSegment(name: string) {
  return encodeURIComponent(name.replace(/~/g, "~0").replace(/\//g, "~1"));
}

/**
 * The params of an event that takes none. The export writes no event params
 * for it, and the import gives it to an event with no stated params.
 */
export const NO_EVENT_PARAMS: GenerativeUIJSONSchema = {
  type: "object",
  properties: {},
};

/** True when two JSON values are equal, whatever the order of the keys. */
export function isSameJson(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => isSameJson(item, b[index]))
    );
  }
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every((key) => hasOwnKey(b, key) && isSameJson(a[key], b[key]))
    );
  }
  return a === b;
}
