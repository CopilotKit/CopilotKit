/** Segments that could reach `Object.prototype`. */
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Splits a JSON Pointer into its unescaped segments.
 *
 * `~1` reads as `/` and `~0` reads as `~`. Empty segments are ignored, so
 * `"/a//b/"` gives the same segments as `"/a/b"`, and the root (`""` or
 * `"/"`) gives no segments.
 *
 * @experimental
 * @param path - The JSON Pointer, for example `"/items/0/name"`.
 * @throws Error when a segment is `__proto__`, `constructor` or `prototype`.
 * @example
 * ```ts
 * parseJsonPointer("/a~1b/0"); // ["a/b", "0"]
 * parseJsonPointer("/"); // []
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
 * The root is `"/"`.
 *
 * Use it to compare two paths, or as a map key for a path.
 *
 * @experimental
 * @param path - The JSON Pointer, for example `"/a//b/"`.
 * @example
 * ```ts
 * normalizeJsonPointer("/a//b/"); // "/a/b"
 * normalizeJsonPointer(""); // "/"
 * ```
 */
export function normalizeJsonPointer(path: string) {
  const segments = path.split("/").filter((segment) => segment.length > 0);
  return segments.length === 0 ? "/" : `/${segments.join("/")}`;
}
