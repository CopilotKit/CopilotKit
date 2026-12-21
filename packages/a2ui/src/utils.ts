/** True for a plain object: not null, not an array. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Segments that could reach `Object.prototype`. */
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Splits a JSON Pointer into its unescaped segments.
 *
 * `~1` reads as `/` and `~0` reads as `~`. Empty segments are ignored, so
 * `"/a//b/"` gives the same segments as `"/a/b"`, and the root (`""` or
 * `"/"`) gives no segments.
 *
 * @param path - The JSON Pointer, for example `"/items/0/name"`.
 * @throws Error when a segment is `__proto__`, `constructor` or `prototype`.
 * @example
 * ```ts
 * parseJsonPointer("/a~1b/0"); // ["a/b", "0"]
 * ```
 */
export function parseJsonPointer(path: string) {
  return path
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((raw) => {
      const segment = raw.replace(/~([01])/g, (_, digit) =>
        digit === "1" ? "/" : "~",
      );
      if (FORBIDDEN_SEGMENTS.has(segment)) {
        throw new Error(
          `Forbidden path segment '${segment}' in path '${path}'.`,
        );
      }
      return segment;
    });
}

/**
 * Removes the empty segments of a JSON Pointer. Escapes stay as they are.
 * The root is `"/"`. Use it to compare paths or as a map key.
 *
 * @param path - The JSON Pointer, for example `"/a//b/"`.
 * @example
 * ```ts
 * normalizeJsonPointer("/a//b/"); // "/a/b"
 * ```
 */
export function normalizeJsonPointer(path: string) {
  const segments = path.split("/").filter((segment) => segment.length > 0);
  return segments.length === 0 ? "/" : `/${segments.join("/")}`;
}

/**
 * Escapes one key for use as a JSON Pointer segment: `~` becomes `~0` and
 * `/` becomes `~1`.
 *
 * @param segment - The raw key, for example `"a/b"`.
 */
export function escapeJsonPointerSegment(segment: string) {
  return segment.replace(/~/g, "~0").replace(/\//g, "~1");
}

/**
 * Resolves `path` against `base`. An absolute `path` (it starts with `/`)
 * wins; a relative one is appended to `base`. The result is normalized.
 *
 * @param base - The base JSON Pointer, for example `"/items/0"`.
 * @param path - An absolute or relative path, for example `"name"`.
 * @example
 * ```ts
 * joinJsonPointer("/items/0", "name"); // "/items/0/name"
 * joinJsonPointer("/items/0", "/title"); // "/title"
 * ```
 */
export function joinJsonPointer(base: string, path: string) {
  const isAbsolute = path.startsWith("/");
  return normalizeJsonPointer(isAbsolute ? path : `${base}/${path}`);
}

/**
 * A deep copy of a JSON value, with `JSON.stringify` + `JSON.parse`
 * semantics: `toJSON` is called, object keys whose value is `undefined`, a
 * function or a symbol are left out, those values become `null` in arrays,
 * and non-finite numbers become `null`. A `__proto__` key is dropped, so the
 * copy cannot get a different prototype.
 *
 * @param value - The value to copy.
 * @throws TypeError when the value has a cycle.
 */
export function cloneJson<T>(value: T) {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a JSON copy has the shape of its source
  return cloneInto(value, new Set()) as T;
}

function cloneInto(input: unknown, ancestors: Set<object>): unknown {
  const value = hasToJSON(input) ? input.toJSON() : input;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "object" || value === null) return value;
  if (ancestors.has(value)) {
    throw new TypeError("Cannot clone a value with a cycle.");
  }
  ancestors.add(value);
  const copy = Array.isArray(value)
    ? value.map((item) => (isOmitted(item) ? null : cloneInto(item, ancestors)))
    : cloneObject(value, ancestors);
  ancestors.delete(value);
  return copy;
}

function cloneObject(value: object, ancestors: Set<object>) {
  const copy: Record<string, unknown> = {};
  const entries = Object.entries(value);
  for (const [key, item] of entries) {
    if (key === "__proto__" || isOmitted(item)) continue;
    copy[key] = cloneInto(item, ancestors);
  }
  return copy;
}

function isOmitted(value: unknown) {
  return (
    value === undefined ||
    typeof value === "function" ||
    typeof value === "symbol"
  );
}

function hasToJSON(value: unknown): value is { toJSON(): unknown } {
  return (
    typeof value === "object" &&
    value !== null &&
    "toJSON" in value &&
    typeof value.toJSON === "function"
  );
}

/**
 * Deep equality of JSON values. A key that holds `undefined` counts as
 * absent, as it does after `JSON.stringify`.
 */
// The return type is explicit because the function calls itself (TS7023).
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => jsonEqual(item, b[i]));
  }
  if (!isRecord(a) || !isRecord(b)) return false;
  const keysA = Object.keys(a).filter((key) => a[key] !== undefined);
  const keysB = Object.keys(b).filter((key) => b[key] !== undefined);
  return (
    keysA.length === keysB.length &&
    keysA.every((key) => Object.hasOwn(b, key) && jsonEqual(a[key], b[key]))
  );
}
