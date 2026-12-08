import { isRecord } from "../../is-record";
import type {
  GenerativeUIComponentManifest,
  GenerativeUIFunctionManifest,
} from "../../types";

/** The keys of `schema.properties`, in order. None when it is not an object. */
function propertyKeys(schema: Record<string, unknown>) {
  return isRecord(schema.properties) ? Object.keys(schema.properties) : [];
}

/**
 * The names of the positional arguments of a component, in order: the
 * names of `parameterOrder` first, then the props, the slots and the
 * events. A name is kept at its first place only. A `parameterOrder` name
 * that is not a prop, a slot or an event is dropped, as the catalog
 * exporters do.
 *
 * @experimental
 * @param entry - The catalog entry of the component.
 * @example
 * ```ts
 * argumentOrder({
 *   parameterOrder: ["children"],
 *   props: { type: "object", properties: { title: {} } },
 *   slots: { children: "multiple" },
 * });
 * // ["children", "title"]
 * ```
 */
export function argumentOrder(entry: GenerativeUIComponentManifest) {
  const fields = [
    ...propertyKeys(entry.props),
    ...Object.keys(entry.slots ?? {}),
    ...Object.keys(entry.events ?? {}),
  ];
  const known = new Set(fields);
  const declared = (entry.parameterOrder ?? []).filter((name) =>
    known.has(name),
  );
  return [...new Set([...declared, ...fields])];
}

/**
 * The names of the positional arguments of a function: the keys of its
 * `parameters.properties`, in order.
 *
 * @experimental
 * @param fn - The manifest entry of the function.
 * @example
 * ```ts
 * functionArgumentOrder({
 *   parameters: { type: "object", properties: { a: {}, b: {} } },
 * });
 * // ["a", "b"]
 * ```
 */
export function functionArgumentOrder(fn: GenerativeUIFunctionManifest) {
  return propertyKeys(fn.parameters);
}
