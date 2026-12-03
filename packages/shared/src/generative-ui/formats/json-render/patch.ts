import { hasOwnKey, isRecord } from "../../is-record";
import { parseJsonPointer } from "../../json-pointer";

/**
 * One element of a json-render spec. The element renders one component of
 * the catalog.
 *
 * @experimental
 */
export interface JsonRenderElement {
  /** The component name in the catalog. */
  type: string;
  /** The props of the component. A value can be a json-render expression. */
  props?: Record<string, unknown>;
  /** The ids of the child elements, in order. */
  children?: string[];
  /** A condition. When it is false, the element does not render. */
  visible?: unknown;
  /** Actions by event name: `{ press: { action: "save", params: {} } }`. */
  on?: Record<string, unknown>;
  /** `{ statePath: "/items" }`: the children render once for each item. */
  repeat?: unknown;
  /** Actions by state path. An action runs when the value at its path changes. */
  watch?: Record<string, unknown>;
}

/**
 * A json-render spec: a flat map of elements, the id of the root element,
 * and the state.
 *
 * @experimental
 */
export interface JsonRenderSpec {
  /** The id of the element that the surface renders from. */
  root?: string;
  elements: Record<string, JsonRenderElement>;
  state?: Record<string, unknown>;
}

/**
 * One RFC 6902 patch of a json-render spec stream. Only `add`, `replace`
 * and `remove` are supported.
 *
 * @experimental
 */
export type JsonRenderPatch = {
  op: "add" | "replace" | "remove";
  path: string;
  value?: unknown;
};

const SUPPORTED_OPS = ["add", "replace", "remove"];

function isSupportedOp(op: string): op is JsonRenderPatch["op"] {
  return SUPPORTED_OPS.includes(op);
}

/**
 * Reads one patch that the model wrote. Throws an Error with the reason
 * when the value is not an `add`, `replace` or `remove` patch.
 *
 * @experimental
 * @param value - One parsed patch, for example one JSONL line.
 * @throws Error when the value is not a supported patch.
 * @example
 * ```ts
 * readJsonRenderPatch({ op: "add", path: "/root", value: "card-1" });
 * // { op: "add", path: "/root", value: "card-1" }
 * readJsonRenderPatch({ op: "move", from: "/a", path: "/b" }); // throws
 * ```
 */
export function readJsonRenderPatch(value: unknown) {
  if (!isRecord(value)) {
    throw new Error('a patch must be an object like {"op": "add", ...}');
  }
  const { op, path } = value;
  if (typeof op !== "string") throw new Error('a patch needs an "op"');
  if (!isSupportedOp(op)) {
    throw new Error(
      `op "${op}" is not supported; use "add", "replace" or "remove"`,
    );
  }
  if (typeof path !== "string") throw new Error('a patch needs a "path"');
  const needsValue = op !== "remove";
  if (needsValue && !hasOwnKey(value, "value")) {
    throw new Error(`op "${op}" needs a "value"`);
  }
  const patch: JsonRenderPatch = needsValue
    ? { op, path, value: value.value }
    : { op, path };
  return patch;
}

/**
 * Applies one patch to a json-render spec and returns the new spec. The
 * input spec is not changed: only the objects on the path of the patch are
 * copied.
 *
 * The path must start with `/root`, `/elements` or `/state`. An element
 * must stay valid after the patch: a string `type`, and `children` as a
 * list of ids. Under `/state`, an `add` or a `replace` makes the missing
 * parent objects.
 *
 * @experimental
 * @param spec - The spec before the patch.
 * @param patch - One `add`, `replace` or `remove` patch.
 * @throws Error with the reason when the patch cannot be applied.
 * @example
 * ```ts
 * let spec: JsonRenderSpec = { elements: {} };
 * spec = applyJsonRenderPatch(spec, {
 *   op: "add",
 *   path: "/elements/card-1",
 *   value: { type: "Card", props: { title: "Hello" }, children: [] },
 * });
 * spec = applyJsonRenderPatch(spec, { op: "add", path: "/root", value: "card-1" });
 * // { root: "card-1", elements: { "card-1": { type: "Card", ... } } }
 * ```
 */
export function applyJsonRenderPatch(
  spec: JsonRenderSpec,
  patch: JsonRenderPatch,
) {
  const { op, path } = patch;
  if (!isSupportedOp(op)) {
    throw new Error(
      `op "${String(op)}" is not supported; use "add", "replace" or "remove"`,
    );
  }
  const segments = parseJsonPointer(path);
  const [area, ...rest] = segments;
  switch (area) {
    case "root":
      return patchRoot(spec, patch, rest);
    case "elements":
      return patchElements(spec, patch, rest);
    case "state":
      return patchState(spec, patch, rest);
    default:
      throw new Error(
        `path "${path}" is not supported; a path starts with /root, /elements or /state`,
      );
  }
}

function patchRoot(
  spec: JsonRenderSpec,
  patch: JsonRenderPatch,
  rest: string[],
) {
  if (rest.length > 0) throw new Error("/root takes no deeper path");
  if (patch.op === "remove") {
    const withoutRoot: JsonRenderSpec = { ...spec };
    delete withoutRoot.root;
    return withoutRoot;
  }
  if (typeof patch.value !== "string" || patch.value === "") {
    throw new Error("/root must be the id of an element");
  }
  return { ...spec, root: patch.value };
}

function patchElements(
  spec: JsonRenderSpec,
  patch: JsonRenderPatch,
  rest: string[],
) {
  const [id, ...inside] = rest;
  if (id === undefined) {
    if (patch.op === "remove") return { ...spec, elements: {} };
    if (!isRecord(patch.value)) {
      throw new Error("/elements must be an object of elements by id");
    }
    const elements: Record<string, JsonRenderElement> = {};
    const entries = Object.entries(patch.value);
    for (const [elementId, value] of entries) {
      elements[elementId] = readElement(elementId, value);
    }
    return { ...spec, elements };
  }
  const elements = { ...spec.elements };
  const [key, ...deeper] = inside;
  if (key === undefined && patch.op === "remove") {
    if (!hasOwnKey(elements, id)) {
      throw new Error(`element "${id}" does not exist`);
    }
    delete elements[id];
    return { ...spec, elements };
  }
  if (key === undefined) {
    elements[id] = readElement(id, patch.value);
    return { ...spec, elements };
  }
  if (!hasOwnKey(elements, id)) {
    throw new Error(
      `element "${id}" is unknown here; send the whole element with "add" at /elements/${id}`,
    );
  }
  const patched = applyAt(elements[id], key, deeper, patch, false);
  elements[id] = readElement(id, patched);
  return { ...spec, elements };
}

function patchState(
  spec: JsonRenderSpec,
  patch: JsonRenderPatch,
  rest: string[],
) {
  const [key, ...deeper] = rest;
  if (key === undefined) {
    if (patch.op === "remove") {
      const withoutState: JsonRenderSpec = { ...spec };
      delete withoutState.state;
      return withoutState;
    }
    if (!isRecord(patch.value)) throw new Error("/state must be an object");
    return { ...spec, state: patch.value };
  }
  const state = applyAt(spec.state ?? {}, key, deeper, patch, true);
  if (!isRecord(state)) throw new Error("/state must be an object");
  return { ...spec, state };
}

/** Checks the shape of one element. Throws with the reason. */
function readElement(id: string, value: unknown) {
  const label = `element "${id}"`;
  if (!isRecord(value)) throw new Error(`${label} must be an object`);
  const { type, props, children, visible, on, repeat, watch } = value;
  if (typeof type !== "string" || type === "") {
    throw new Error(`${label} needs a "type"`);
  }
  const element: JsonRenderElement = { type };
  if (props !== undefined) {
    if (!isRecord(props))
      throw new Error(`${label}: "props" must be an object`);
    element.props = props;
  }
  if (children !== undefined) {
    const isIdList =
      Array.isArray(children) &&
      children.every((child): child is string => typeof child === "string");
    if (!isIdList) {
      throw new Error(`${label}: "children" must be a list of element ids`);
    }
    element.children = children;
  }
  if (on !== undefined) {
    if (!isRecord(on)) {
      throw new Error(`${label}: "on" must be an object of actions by event`);
    }
    element.on = on;
  }
  if (watch !== undefined) {
    if (!isRecord(watch)) {
      throw new Error(`${label}: "watch" must be an object of actions by path`);
    }
    element.watch = watch;
  }
  if (visible !== undefined) element.visible = visible;
  if (repeat !== undefined) element.repeat = repeat;
  return element;
}

/**
 * Applies the patch at `key`, then `rest`, inside `container`, and returns
 * the new container. Copies only the objects and lists on the path.
 */
// The return type is written because the function calls itself, and
// TypeScript cannot infer the type of a recursive function.
function applyAt(
  container: unknown,
  key: string,
  rest: string[],
  patch: JsonRenderPatch,
  createsParents: boolean,
): unknown {
  if (Array.isArray(container)) {
    return applyInList(container, key, rest, patch, createsParents);
  }
  if (!isRecord(container)) {
    throw new Error(`"${patch.path}": the parent is not an object or a list`);
  }
  const exists = hasOwnKey(container, key);
  const [next, ...deeper] = rest;
  if (next !== undefined) {
    const child = exists ? container[key] : undefined;
    const isMissingParent = child === undefined && createsParents;
    if (child === undefined && !isMissingParent) {
      throw new Error(`"${patch.path}": "${key}" does not exist`);
    }
    if (isMissingParent && patch.op === "remove") return container;
    const parent = isMissingParent ? {} : child;
    return {
      ...container,
      [key]: applyAt(parent, next, deeper, patch, createsParents),
    };
  }
  if (patch.op === "remove") {
    if (!exists) throw new Error(`"${patch.path}": nothing to remove`);
    const { [key]: _removed, ...remaining } = container;
    return remaining;
  }
  return { ...container, [key]: patch.value };
}

function applyInList(
  list: unknown[],
  key: string,
  rest: string[],
  patch: JsonRenderPatch,
  createsParents: boolean,
) {
  const [next, ...deeper] = rest;
  const isLast = next === undefined;
  const isAppend = key === "-" && isLast && patch.op === "add";
  const index = isAppend ? list.length : Number(key);
  // "add" may insert after the last item; the other ops need an item.
  const limit = patch.op === "add" && isLast ? list.length : list.length - 1;
  const isValidIndex = /^(0|[1-9]\d*)$/.test(key) && index <= limit;
  if (!isAppend && !isValidIndex) {
    throw new Error(`"${patch.path}": "${key}" is not a valid list index`);
  }
  const copy = [...list];
  if (next !== undefined) {
    copy[index] = applyAt(list[index], next, deeper, patch, createsParents);
    return copy;
  }
  switch (patch.op) {
    case "add":
      copy.splice(index, 0, patch.value);
      return copy;
    case "replace":
      copy[index] = patch.value;
      return copy;
    case "remove":
      copy.splice(index, 1);
      return copy;
  }
}
