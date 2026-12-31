/**
 * Checks a model's tool arguments against the JSON Schema a client sent.
 *
 * The schema is the client's, so it must not decide how long the server works:
 * nothing is prepared up front, no regular expression or URL is built from it,
 * and one check takes at most MAX_STEPS steps. What this leaves undecided is
 * accepted, because the tool runs in the client that wrote the schema.
 */

/** Upper bound on the work of one check; about ten milliseconds. */
const MAX_STEPS = 100_000;
/** Upper bound on nesting, well inside the call stack. */
const MAX_DEPTH = 500;
/** A longer `$ref` is not looked up. */
const MAX_REF_LENGTH = 1_000;

/** Keywords that constrain a value and that this check does not evaluate. */
const UNDECIDED_KEYWORDS = [
  "pattern",
  "format",
  "patternProperties",
  "propertyNames",
  "dependencies",
  "dependentRequired",
  "dependentSchemas",
  "unevaluatedProperties",
  "unevaluatedItems",
  "contains",
  "uniqueItems",
  "if",
  "$dynamicRef",
  "$recursiveRef",
] as const;

type JsonObject = Record<string, unknown>;

/** `undefined` means that the check cannot tell. */
type Verdict = boolean | undefined;

class LimitReached extends Error {}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function typeOf(value: unknown): string {
  if (value === null) return "null";
  return Array.isArray(value) ? "array" : typeof value;
}

/** Whether `limit` is a number that `isBroken` says the value goes past. */
function breaks(limit: unknown, isBroken: (limit: number) => boolean): boolean {
  return typeof limit === "number" && isBroken(limit);
}

function numberFits(schema: JsonObject, value: number): boolean {
  return !(
    breaks(schema.minimum, (limit) => value < limit) ||
    breaks(schema.maximum, (limit) => value > limit) ||
    breaks(schema.exclusiveMinimum, (limit) => value <= limit) ||
    breaks(schema.exclusiveMaximum, (limit) => value >= limit) ||
    breaks(schema.multipleOf, (step) => {
      // Tolerates floating point error, as in 0.3 with a step of 0.1.
      const remainder = Math.abs(value % step);
      return remainder >= 1e-7 && Math.abs(Math.abs(step) - remainder) >= 1e-7;
    })
  );
}

class ArgumentCheck {
  private steps = 0;

  constructor(private readonly root: unknown) {}

  evaluate(schema: unknown, value: unknown, depth = 0): Verdict {
    this.spend(1);
    if (depth > MAX_DEPTH) throw new LimitReached();
    if (typeof schema === "boolean") return schema;
    if (!isObject(schema)) return undefined;
    // References below a nested `$id` start from it instead of from the root.
    if (schema.$id !== undefined && schema !== this.root) return undefined;

    // As in draft 7, `$ref` replaces the keywords beside it.
    if (schema.$ref !== undefined) {
      return this.evaluate(this.resolve(schema.$ref), value, depth + 1);
    }

    if (!this.typeFits(schema.type, value)) return false;
    if (schema.const !== undefined && !this.equal(schema.const, value)) {
      return false;
    }
    if (
      Array.isArray(schema.enum) &&
      !schema.enum.some((option) => this.equal(option, value))
    ) {
      return false;
    }

    let own: Verdict = UNDECIDED_KEYWORDS.some(
      (keyword) => schema[keyword] !== undefined,
    )
      ? undefined
      : true;
    if (typeof value === "number") {
      if (!numberFits(schema, value)) return false;
    } else if (typeof value === "string") {
      if (!this.lengthFits(schema, value)) return false;
    } else if (Array.isArray(value)) {
      const items = this.arrayFits(schema, value, depth);
      if (items === false) return false;
      own = items && own;
    } else if (isObject(value)) {
      const properties = this.objectFits(schema, value, depth);
      if (properties === false) return false;
      own = properties && own;
    }

    const combined = this.combinationsFit(schema, value, depth);
    return combined === false ? false : combined && own;
  }

  private spend(steps: number): void {
    this.steps += steps;
    if (this.steps > MAX_STEPS) throw new LimitReached();
  }

  /** Follows a reference inside the same schema; others stay undecided. */
  private resolve(ref: unknown): unknown {
    if (typeof ref !== "string" || ref.length > MAX_REF_LENGTH)
      return undefined;
    if (ref === "#") return this.root;
    if (!ref.startsWith("#/")) return undefined;

    const path = ref.slice(2).split("/");
    this.spend(path.length);
    let target: unknown = this.root;
    for (const part of path) {
      let key: string;
      try {
        key = decodeURIComponent(part).replace(/~1/g, "/").replace(/~0/g, "~");
      } catch {
        return undefined;
      }
      if (typeof target !== "object" || target === null) return undefined;
      if (!hasOwn(target, key)) return undefined;
      target = (target as JsonObject)[key];
    }
    return target;
  }

  private typeFits(type: unknown, value: unknown): boolean {
    if (type === undefined) return true;
    const actual = typeOf(value);
    const fits = (expected: unknown) => {
      this.spend(1);
      return expected === "integer"
        ? Number.isInteger(value)
        : expected === actual;
    };
    return Array.isArray(type) ? type.some(fits) : fits(type);
  }

  private equal(a: unknown, b: unknown, depth = 0): boolean {
    this.spend(1 + (typeof a === "string" ? a.length >> 6 : 0));
    if (depth > MAX_DEPTH) throw new LimitReached();
    if (a === b) return true;
    if (Array.isArray(a) && Array.isArray(b)) {
      return (
        a.length === b.length &&
        a.every((item, i) => this.equal(item, b[i], depth + 1))
      );
    }
    if (!isObject(a) || !isObject(b)) return false;
    const keys = Object.keys(a);
    this.spend(keys.length);
    return (
      keys.length === Object.keys(b).length &&
      keys.every(
        (key) => hasOwn(b, key) && this.equal(a[key], b[key], depth + 1),
      )
    );
  }

  private lengthFits(schema: JsonObject, value: string): boolean {
    const { minLength, maxLength } = schema;
    if (minLength === undefined && maxLength === undefined) return true;
    this.spend(value.length >> 4);
    // JSON Schema counts characters, not UTF-16 units.
    let length = 0;
    for (const _character of value) length++;
    return !(
      breaks(minLength, (limit) => length < limit) ||
      breaks(maxLength, (limit) => length > limit)
    );
  }

  private arrayFits(
    schema: JsonObject,
    value: unknown[],
    depth: number,
  ): Verdict {
    if (breaks(schema.minItems, (limit) => value.length < limit)) return false;
    if (breaks(schema.maxItems, (limit) => value.length > limit)) return false;

    // Draft 2020-12 writes a tuple as `prefixItems` + `items`, older drafts as
    // an `items` array + `additionalItems`.
    const { prefixItems, items, additionalItems } = schema;
    const [tuple, rest]: [unknown[], unknown] = Array.isArray(prefixItems)
      ? [prefixItems, items]
      : Array.isArray(items)
        ? [items, additionalItems]
        : [[], items];
    if (tuple.length === 0 && rest === undefined) return true;

    let verdict: Verdict = true;
    for (let i = 0; i < value.length; i++) {
      const itemSchema = i < tuple.length ? tuple[i] : rest;
      if (itemSchema === undefined) break;
      const item = this.evaluate(itemSchema, value[i], depth + 1);
      if (item === false) return false;
      verdict = item && verdict;
    }
    return verdict;
  }

  private objectFits(
    schema: JsonObject,
    value: JsonObject,
    depth: number,
  ): Verdict {
    const keys = Object.keys(value);
    this.spend(keys.length);
    if (breaks(schema.minProperties, (limit) => keys.length < limit)) {
      return false;
    }
    if (breaks(schema.maxProperties, (limit) => keys.length > limit)) {
      return false;
    }
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        this.spend(1);
        if (typeof key === "string" && !hasOwn(value, key)) return false;
      }
    }

    const properties = isObject(schema.properties) ? schema.properties : {};
    // A `patternProperties` match would exempt a key from
    // `additionalProperties`, and patterns are never run.
    const additional =
      schema.patternProperties === undefined
        ? schema.additionalProperties
        : undefined;
    let verdict: Verdict = true;
    for (const key of keys) {
      const propertySchema = hasOwn(properties, key)
        ? properties[key]
        : additional;
      if (propertySchema === undefined) continue;
      const property = this.evaluate(propertySchema, value[key], depth + 1);
      if (property === false) return false;
      verdict = property && verdict;
    }
    return verdict;
  }

  private combinationsFit(
    schema: JsonObject,
    value: unknown,
    depth: number,
  ): Verdict {
    const { allOf, anyOf, oneOf, not } = schema;
    let verdict: Verdict = true;

    if (Array.isArray(allOf)) {
      for (const part of allOf) {
        const result = this.evaluate(part, value, depth + 1);
        if (result === false) return false;
        verdict = result && verdict;
      }
    }
    if (Array.isArray(anyOf)) {
      let any: Verdict = false;
      for (const part of anyOf) {
        const result = this.evaluate(part, value, depth + 1);
        if (result !== false) any = result;
        if (any) break;
      }
      if (any === false) return false;
      verdict = any && verdict;
    }
    if (Array.isArray(oneOf)) {
      let matches = 0;
      let undecided = false;
      for (const part of oneOf) {
        const result = this.evaluate(part, value, depth + 1);
        if (result) matches++;
        if (result === undefined) undecided = true;
        if (matches > 1) return false;
      }
      if (undecided) verdict = undefined;
      else if (matches === 0) return false;
    }
    if (not !== undefined) {
      const result = this.evaluate(not, value, depth + 1);
      if (result) return false;
      if (result === undefined) verdict = undefined;
    }
    return verdict;
  }
}

/** Returns false only for arguments that certainly break the schema. */
export function toolArgumentsFit(schema: unknown, value: unknown): boolean {
  try {
    return new ArgumentCheck(schema).evaluate(schema, value) !== false;
  } catch (error) {
    if (error instanceof LimitReached) return true;
    throw error;
  }
}
