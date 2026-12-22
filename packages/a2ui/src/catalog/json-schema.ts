import type { JsonSchema, JsonSchemaType } from "../types";
import {
  escapeJsonPointerSegment,
  isRecord,
  jsonEqual,
  parseJsonPointer,
} from "../utils";

/** One place where a value breaks its schema. */
export interface JsonSchemaIssue {
  /** JSON Pointer of the value, `"/"` for the root. */
  path: string;
  message: string;
}

/** Options for {@link validateJsonSchema}. */
export interface JsonSchemaOptions {
  /**
   * Resolves a `$ref` that is not found in the root schema, for example
   * `"common_types.json#/$defs/DynamicString"`. Return `undefined` when the
   * ref is unknown; the validator then reports an issue.
   */
  resolveRef?: (ref: string) => JsonSchema | undefined;
  /** Stop after this many issues. Defaults to 20. */
  maxIssues?: number;
}

const MAX_DEPTH = 64;
const MAX_PATTERN_LENGTH = 512;
const DEFAULT_MAX_ISSUES = 20;

interface Run {
  root: JsonSchema;
  issues: JsonSchemaIssue[];
  maxIssues: number;
  resolveRef?: (ref: string) => JsonSchema | undefined;
}

/**
 * Validates a value against a JSON Schema subset: `type`, `enum`, `const`,
 * `properties`, `required`, `additionalProperties`, `items`, `oneOf`,
 * `anyOf`, `allOf`, `minimum`, `maximum`, `minLength`, `maxLength`
 * (in code points), `pattern` and `$ref`. Other keywords are ignored.
 *
 * A `$ref` starting with `#` resolves against `schema` (for example
 * `"#/$defs/Name"`); other refs, and local refs that are not found, go to
 * `options.resolveRef`. Schemas nested deeper than 64 levels (a recursive
 * `$ref`) give an issue, not a stack overflow.
 *
 * @param schema - The root schema.
 * @param value - The value to check.
 * @param options - Ref resolution and the issue limit.
 * @returns The issues, empty when the value is valid. A missing required
 * property is reported at the path of that property.
 * @example
 * ```ts
 * validateJsonSchema({ type: "object", required: ["label"] }, {});
 * // [{ path: "/label", message: "Required property is missing." }]
 * ```
 */
export function validateJsonSchema(
  schema: JsonSchema,
  value: unknown,
  options: JsonSchemaOptions = {},
) {
  const run: Run = {
    root: schema,
    issues: [],
    maxIssues: options.maxIssues ?? DEFAULT_MAX_ISSUES,
    resolveRef: options.resolveRef,
  };
  check(schema, value, "", 0, run);
  return run.issues;
}

/**
 * True when `value` matches `schema`. Stops at the first issue.
 *
 * @param schema - The root schema.
 * @param value - The value to check.
 * @param options - Same as {@link validateJsonSchema}.
 */
export function isValid(
  schema: JsonSchema,
  value: unknown,
  options: JsonSchemaOptions = {},
) {
  return (
    validateJsonSchema(schema, value, { ...options, maxIssues: 1 }).length === 0
  );
}

function report(run: Run, path: string, message: string) {
  if (run.issues.length < run.maxIssues) {
    run.issues.push({ path: path || "/", message });
  }
}

function check(
  schema: JsonSchema,
  value: unknown,
  path: string,
  depth: number,
  run: Run,
) {
  if (run.issues.length >= run.maxIssues) return;
  if (depth > MAX_DEPTH) {
    report(run, path, `Schema nesting exceeds ${MAX_DEPTH} levels.`);
    return;
  }
  if (schema.$ref !== undefined) {
    const target = resolveRef(schema.$ref, run);
    if (target) check(target, value, path, depth + 1, run);
    else report(run, path, `Cannot resolve $ref '${schema.$ref}'.`);
  }
  if (schema.type !== undefined && !matchesType(schema.type, value)) {
    const expected =
      typeof schema.type === "string" ? schema.type : schema.type.join(" or ");
    report(run, path, `Expected type ${expected}, got ${typeName(value)}.`);
    return;
  }
  if (schema.const !== undefined && !jsonEqual(schema.const, value)) {
    report(run, path, `Expected ${JSON.stringify(schema.const)}.`);
  }
  const isInEnum = schema.enum?.some((option) => jsonEqual(option, value));
  if (isInEnum === false) {
    report(run, path, `Expected one of ${JSON.stringify(schema.enum)}.`);
  }
  const allOf = schema.allOf ?? [];
  for (const sub of allOf) check(sub, value, path, depth + 1, run);
  const anyOf = schema.anyOf;
  if (anyOf && !anyOf.some((sub) => passes(sub, value, path, depth, run))) {
    report(run, path, "Value matches none of the anyOf schemas.");
  }
  const oneOf = schema.oneOf;
  if (oneOf) {
    const count = oneOf.filter((sub) =>
      passes(sub, value, path, depth, run),
    ).length;
    if (count !== 1) {
      report(run, path, `Value matches ${count} oneOf schemas, expected 1.`);
    }
  }
  if (typeof value === "string") checkString(schema, value, path, run);
  else if (typeof value === "number") checkNumber(schema, value, path, run);
  else if (Array.isArray(value) && schema.items) {
    const items = schema.items;
    value.forEach((item, index) =>
      check(items, item, `${path}/${index}`, depth + 1, run),
    );
  } else if (isRecord(value)) checkObject(schema, value, path, depth, run);
}

function passes(
  schema: JsonSchema,
  value: unknown,
  path: string,
  depth: number,
  run: Run,
) {
  const branch: Run = { ...run, issues: [], maxIssues: 1 };
  check(schema, value, path, depth + 1, branch);
  return branch.issues.length === 0;
}

function checkString(
  schema: JsonSchema,
  value: string,
  path: string,
  run: Run,
) {
  const hasLengthRule =
    schema.minLength !== undefined || schema.maxLength !== undefined;
  const length = hasLengthRule ? Array.from(value).length : 0;
  if (schema.minLength !== undefined && length < schema.minLength) {
    report(run, path, `Expected at least ${schema.minLength} characters.`);
  }
  if (schema.maxLength !== undefined && length > schema.maxLength) {
    report(run, path, `Expected at most ${schema.maxLength} characters.`);
  }
  if (schema.pattern === undefined) return;
  const regex = compilePattern(schema.pattern);
  if (!regex) report(run, path, `Invalid pattern '${schema.pattern}'.`);
  else if (!regex.test(value)) {
    report(run, path, `Expected to match pattern '${schema.pattern}'.`);
  }
}

function compilePattern(pattern: string) {
  if (pattern.length > MAX_PATTERN_LENGTH) return null;
  try {
    return new RegExp(pattern, "u");
  } catch {
    return null;
  }
}

function checkNumber(
  schema: JsonSchema,
  value: number,
  path: string,
  run: Run,
) {
  if (schema.minimum !== undefined && value < schema.minimum) {
    report(run, path, `Expected at least ${schema.minimum}.`);
  }
  if (schema.maximum !== undefined && value > schema.maximum) {
    report(run, path, `Expected at most ${schema.maximum}.`);
  }
}

function checkObject(
  schema: JsonSchema,
  value: Record<string, unknown>,
  path: string,
  depth: number,
  run: Run,
) {
  const properties = schema.properties ?? {};
  const required = schema.required ?? [];
  for (const key of required) {
    if (!Object.hasOwn(value, key)) {
      report(run, childPath(path, key), "Required property is missing.");
    }
  }
  const additional = schema.additionalProperties;
  const entries = Object.entries(value);
  for (const [key, item] of entries) {
    const itemPath = childPath(path, key);
    const declared = Object.hasOwn(properties, key)
      ? properties[key]
      : undefined;
    if (declared) {
      check(declared, item, itemPath, depth + 1, run);
    } else if (additional === false) {
      report(run, itemPath, "Property is not allowed.");
    } else if (typeof additional === "object") {
      check(additional, item, itemPath, depth + 1, run);
    }
  }
}

function childPath(path: string, key: string) {
  return `${path}/${escapeJsonPointerSegment(key)}`;
}

function matchesType(
  type: JsonSchemaType | readonly JsonSchemaType[],
  value: unknown,
) {
  const types: readonly JsonSchemaType[] =
    typeof type === "string" ? [type] : type;
  return types.some((name) => isType(name, value));
}

function isType(type: JsonSchemaType, value: unknown) {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "object":
      return isRecord(value);
    case "array":
      return Array.isArray(value);
    case "null":
      return value === null;
  }
}

function typeName(value: unknown) {
  if (value === null) return "null";
  return Array.isArray(value) ? "array" : typeof value;
}

function resolveRef(ref: string, run: Run) {
  const local = ref.startsWith("#")
    ? resolveLocalRef(run.root, ref.slice(1))
    : undefined;
  return local ?? run.resolveRef?.(ref);
}

function resolveLocalRef(root: JsonSchema, pointer: string) {
  let segments: string[];
  try {
    segments = parseJsonPointer(pointer);
  } catch {
    return undefined;
  }
  let node: unknown = root;
  for (const segment of segments) {
    node =
      typeof node === "object" && node !== null
        ? Object.getOwnPropertyDescriptor(node, segment)?.value
        : undefined;
  }
  return isSchema(node) ? node : undefined;
}

function isSchema(value: unknown): value is JsonSchema {
  return isRecord(value);
}
