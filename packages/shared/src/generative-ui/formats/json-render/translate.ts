import { A2UI_INDEX_FUNCTION } from "../../basic-functions";
import type { GenerativeUIFormatOutput } from "../../format";
import { hasOwnKey, isRecord } from "../../is-record";
import { normalizeJsonPointer, parseJsonPointer } from "../../json-pointer";
import { toError } from "../../thrown";
import {
  A2UI_VERSION,
  GENERATIVE_UI_EXTENSION_KEY,
  GENERATIVE_UI_ROOT_ID,
} from "../../types";
import type {
  A2UIComponentNode,
  A2UIFunctionCall,
  GenerativeUIActionBinding,
  GenerativeUIComponentExtensions,
  GenerativeUIComponentManifest,
  GenerativeUIManifest,
} from "../../types";
import { applyJsonRenderPatch, readJsonRenderPatch } from "./patch";
import type { JsonRenderElement, JsonRenderSpec } from "./patch";

/** json-render comparison keys and the `calc` operators they become. */
const COMPARISONS = [
  ["eq", "=="],
  ["neq", "!="],
  ["gt", ">"],
  ["gte", ">="],
  ["lt", "<"],
  ["lte", "<="],
] as const;

/** The keys that name the value a condition tests. */
const CONDITION_SOURCES = ["$state", "$item", "$index"];

const CONDITION_REASON =
  'a condition must be true, false, a list, {"$state": "/path", "eq": value}, {"$and": [...]}, {"$or": [...]} or {"not": condition}';

/**
 * Translates the json-render patches of one surface into A2UI 1.0
 * operations. The translator keeps a copy of the spec, so a patch deep
 * inside an element translates to the whole element again.
 *
 * - The first accepted patch also gives a `createSurface`, unless `exists`
 *   is true.
 * - Each element becomes one component node with the same id, sent whole
 *   in its own `updateComponents`.
 * - The element that `/root` names is sent with the id `"root"`, and every
 *   `children` reference to it is rewritten to `"root"`. When `/root` is
 *   set or changed, every element is sent again, so elements added before
 *   `/root` render once it arrives. An element added before `/root` is also
 *   sent once under its own id; that copy is not shown.
 * - On a surface from an earlier stream (`exists`), send `/root` again
 *   before you change the root element. Without it, the translator cannot
 *   know which element is the root.
 * - A prop that is a slot of the component holds element ids: one id for a
 *   "single" slot, a list of ids for a "multiple" slot. A reference to the
 *   root element is rewritten to `"root"` there too.
 * - `on.<event>` becomes the event prop of that name. An event that the
 *   component does not declare is rejected.
 * - A `/state` patch becomes an `updateDataModel`.
 *
 * `apply` never throws. A patch that cannot be applied or translated gives
 * `{ rejected: reason }`.
 *
 * @experimental
 * @param options.surfaceId - The surface that the patches build.
 * @param options.manifest - The components and functions of the run.
 * @param options.exists - True when the surface was created before, so no
 *   `createSurface` is sent.
 * @example
 * ```ts
 * const translator = createJsonRenderSurfaceTranslator({
 *   surfaceId: "s1",
 *   manifest,
 *   exists: false,
 * });
 * translator.apply({ op: "add", path: "/root", value: "card-1" });
 * // [{ operation: { version: "1.0", createSurface: { surfaceId: "s1", catalogId } } }]
 * translator.apply({
 *   op: "add",
 *   path: "/elements/card-1",
 *   value: { type: "Card", props: { title: "Hello" }, children: [] },
 * });
 * // [{ operation: { version: "1.0", updateComponents: { surfaceId: "s1",
 * //   components: [{ id: "root", component: "Card", title: "Hello", children: [] }] } } }]
 * ```
 */
export function createJsonRenderSurfaceTranslator(options: {
  surfaceId: string;
  manifest: GenerativeUIManifest;
  exists: boolean;
}) {
  const { surfaceId, manifest } = options;
  let created = options.exists;
  let spec: JsonRenderSpec = { elements: {} };

  function updateElement(id: string) {
    try {
      const node = translateElement(id, spec, manifest);
      const output: GenerativeUIFormatOutput = {
        operation: {
          version: A2UI_VERSION,
          updateComponents: { surfaceId, components: [node] },
        },
      };
      return output;
    } catch (error) {
      const output: GenerativeUIFormatOutput = {
        rejected: `element "${id}": ${toError(error).message}`,
      };
      return output;
    }
  }

  function apply(raw: unknown) {
    const outputs: GenerativeUIFormatOutput[] = [];
    let segments: string[];
    let path: string;
    let value: unknown;
    let removes: boolean;
    try {
      const patch = readJsonRenderPatch(raw);
      segments = parseJsonPointer(patch.path);
      spec = applyJsonRenderPatch(spec, patch);
      path = patch.path;
      value = patch.value;
      removes = patch.op === "remove";
    } catch (error) {
      const hasPath = isRecord(raw) && typeof raw.path === "string";
      const where = hasPath ? `patch "${String(raw.path)}": ` : "";
      return [{ rejected: `${where}${toError(error).message}` }];
    }

    if (!created) {
      created = true;
      outputs.push({
        operation: {
          version: A2UI_VERSION,
          createSurface: { surfaceId, catalogId: manifest.catalogId },
        },
      });
    }

    const [area, elementId] = segments;
    const changesEveryElement =
      area === "root" || (area === "elements" && segments.length === 1);
    if (changesEveryElement) {
      const ids = Object.keys(spec.elements);
      for (const id of ids) outputs.push(updateElement(id));
      return outputs;
    }
    if (area === "elements") {
      if (elementId !== undefined && hasOwnKey(spec.elements, elementId)) {
        outputs.push(updateElement(elementId));
      }
      return outputs;
    }
    // A "/state" patch. The state root is "/" in the data model.
    const dataPath = normalizeJsonPointer(path).slice("/state".length) || "/";
    const isWholeState = dataPath === "/";
    // `null` deletes the key at a path, but at "/" it would replace the
    // whole data model with null, so removing the state empties it.
    const removedValue = isWholeState ? {} : null;
    outputs.push({
      operation: {
        version: A2UI_VERSION,
        updateDataModel: {
          surfaceId,
          path: dataPath,
          value: removes ? removedValue : value,
        },
      },
    });
    return outputs;
  }

  return { apply };
}

/** One element as an A2UI 1.0 component node. Throws with the reason. */
function translateElement(
  id: string,
  spec: JsonRenderSpec,
  manifest: GenerativeUIManifest,
) {
  const { root } = spec;
  const element = spec.elements[id];
  if (!element) throw new Error("the element does not exist");
  const isRootIdTaken =
    id === GENERATIVE_UI_ROOT_ID && root !== undefined && root !== id;
  if (isRootIdTaken) {
    throw new Error(
      'the id "root" is kept for the root element; rename the element, or set /root to "root"',
    );
  }
  const toNodeId = (ref: string) =>
    ref === root ? GENERATIVE_UI_ROOT_ID : ref;
  const node: A2UIComponentNode = {
    id: toNodeId(id),
    component: element.type,
  };
  // An unknown type is still sent: the validator rejects it with its reason.
  const entry = hasOwnKey(manifest.components, element.type)
    ? manifest.components[element.type]
    : undefined;
  const slots = entry?.slots ?? {};
  const props = Object.entries(element.props ?? {});
  for (const [key, value] of props) {
    if (key === "id" || key === "component") {
      throw new Error(`"${key}" cannot be a prop name`);
    }
    node[key] = hasOwnKey(slots, key)
      ? slotValue(value, toNodeId)
      : translateValue(value);
  }
  if (entry) {
    const children = childrenSlot(element, entry, toNodeId);
    if (children) node[children.slot] = children.value;
  }
  const events = Object.entries(element.on ?? {});
  for (const [event, action] of events) {
    if (entry) checkEvent(element.type, entry, event);
    node[event] = translateAction(action, `on.${event}`, manifest);
  }
  const extensions = translateExtensions(element, manifest);
  if (extensions) {
    node.metadata = {
      extensions: { [GENERATIVE_UI_EXTENSION_KEY]: extensions },
    };
  }
  return node;
}

/**
 * A prop that is a slot of the component holds element ids: one id for a
 * "single" slot, a list of ids for a "multiple" slot. The id of the root
 * element becomes `"root"`. A value of another shape is sent as it is, and
 * the validator rejects it with its reason.
 */
function slotValue(value: unknown, toNodeId: (ref: string) => string) {
  if (typeof value === "string") return toNodeId(value);
  if (!Array.isArray(value)) return value;
  return value.map((ref) => (typeof ref === "string" ? toNodeId(ref) : ref));
}

/** Throws when `on` names an event that the component does not have. */
function checkEvent(
  type: string,
  entry: GenerativeUIComponentManifest,
  event: string,
) {
  const events = entry.events ?? {};
  if (hasOwnKey(events, event)) return;
  const names = Object.keys(events);
  const reason =
    names.length > 0
      ? `"${type}" has no event "${event}"; use one of: ${names.join(", ")}`
      : `"${type}" has no events; remove "on"`;
  throw new Error(`on.${event}: ${reason}`);
}

/**
 * The `children` of an element in the single "multiple" slot of its
 * component: a list of ids, or a template when the element has `repeat`.
 * `undefined` when the component has no such slot and no children.
 */
function childrenSlot(
  element: JsonRenderElement,
  entry: GenerativeUIComponentManifest,
  toNodeId: (ref: string) => string,
) {
  const slots = entry.slots ?? {};
  const slotNames = Object.keys(slots).filter(
    (name) => slots[name] === "multiple",
  );
  const children = element.children ?? [];
  const hasChildren = children.length > 0 || element.repeat !== undefined;
  const [slot, ...otherSlots] = slotNames;
  if (slot === undefined) {
    if (!hasChildren) return undefined;
    throw new Error(
      `"${element.type}" takes no children; remove "children" and "repeat"`,
    );
  }
  if (otherSlots.length > 0) {
    if (!hasChildren) return undefined;
    throw new Error(
      `"${element.type}" has more than one children slot (${slotNames.join(", ")}), so its children cannot be placed`,
    );
  }
  const { repeat } = element;
  if (repeat === undefined) {
    return { slot, value: children.map(toNodeId) };
  }
  if (!isRecord(repeat) || typeof repeat.statePath !== "string") {
    throw new Error('"repeat" must be { "statePath": "/items" }');
  }
  const [child, ...otherChildren] = children;
  if (child === undefined || otherChildren.length > 0) {
    throw new Error(
      '"repeat" needs exactly one child; put the repeated content in one element',
    );
  }
  return {
    slot,
    value: {
      componentId: toNodeId(child),
      path: normalizeJsonPointer(repeat.statePath),
    },
  };
}

/** `visible` and `watch` as the CopilotKit extensions of a node. */
function translateExtensions(
  element: JsonRenderElement,
  manifest: GenerativeUIManifest,
) {
  const extensions: GenerativeUIComponentExtensions = {};
  if (element.visible !== undefined) {
    extensions.visible = translateCondition(element.visible);
  }
  const watched = Object.entries(element.watch ?? {});
  if (watched.length > 0) {
    const watch: Record<string, GenerativeUIActionBinding> = {};
    for (const [path, action] of watched) {
      watch[path] = translateAction(action, `watch "${path}"`, manifest);
    }
    extensions.watch = watch;
  }
  const isEmpty =
    extensions.visible === undefined && extensions.watch === undefined;
  return isEmpty ? undefined : extensions;
}

/**
 * A json-render action `{ action, params }` as an action binding: a
 * `functionCall` when the manifest declares the function, else an event to
 * the agent with `params` as its context.
 */
function translateAction(
  action: unknown,
  label: string,
  manifest: GenerativeUIManifest,
) {
  const isAction =
    isRecord(action) &&
    typeof action.action === "string" &&
    action.action !== "";
  if (!isAction) {
    throw new Error(`${label} must be { "action": "name", "params": { ... } }`);
  }
  const name = String(action.action);
  const { params } = action;
  if (params !== undefined && !isRecord(params)) {
    throw new Error(`${label}: "params" must be an object`);
  }
  const args = params === undefined ? undefined : translateRecord(params);
  if (hasOwnKey(manifest.functions, name)) {
    const functionCall: A2UIFunctionCall = args
      ? { "@call": name, args }
      : { "@call": name };
    const binding: GenerativeUIActionBinding = { functionCall };
    return binding;
  }
  const binding: GenerativeUIActionBinding = {
    event: args ? { name, context: args } : { name },
  };
  return binding;
}

function translateRecord(record: Record<string, unknown>) {
  const translated: Record<string, unknown> = {};
  const entries = Object.entries(record);
  for (const [key, value] of entries) translated[key] = translateValue(value);
  return translated;
}

/** A relative data path for `$item` and `$bindItem`: no leading "/". */
function itemPath(field: unknown, key: string) {
  if (typeof field !== "string") {
    throw new Error(`"${key}" takes the name of a field of the item`);
  }
  return { "@path": normalizeJsonPointer(field).slice(1) };
}

function statePath(path: unknown, key: string) {
  if (typeof path !== "string") throw new Error(`"${key}" takes a state path`);
  return { "@path": normalizeJsonPointer(path) };
}

/**
 * A prop value with its json-render expressions translated: `$state`,
 * `$bindState`, `$item`, `$bindItem`, `$index`, `$template`, `$cond` and
 * `$computed`. Other values are copied, and translated inside.
 */
// The return type is written because the function calls itself, and
// TypeScript cannot infer the type of a recursive function.
function translateValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(translateValue);
  if (!isRecord(value)) return value;
  if (hasOwnKey(value, "$state")) return statePath(value.$state, "$state");
  if (hasOwnKey(value, "$bindState")) {
    return statePath(value.$bindState, "$bindState");
  }
  if (hasOwnKey(value, "$item")) return itemPath(value.$item, "$item");
  if (hasOwnKey(value, "$bindItem")) {
    return itemPath(value.$bindItem, "$bindItem");
  }
  if (hasOwnKey(value, "$index")) return { "@call": A2UI_INDEX_FUNCTION };
  if (hasOwnKey(value, "$template")) {
    const template = value.$template;
    if (typeof template !== "string") {
      throw new Error('"$template" takes a string');
    }
    return { "@call": "formatString", args: { value: template } };
  }
  if (hasOwnKey(value, "$cond")) {
    const args: Record<string, unknown> = {};
    const test = conditionExpression(value.$cond, args);
    const whenTrue = bindArg(args, translateValue(value.$then ?? null));
    const whenFalse = bindArg(args, translateValue(value.$else ?? null));
    return calcCall(`${test} ? ${whenTrue} : ${whenFalse}`, args);
  }
  if (hasOwnKey(value, "$computed")) {
    const name = value.$computed;
    if (typeof name !== "string" || name === "") {
      throw new Error('"$computed" takes a function name');
    }
    const { args } = value;
    if (args === undefined) return { "@call": name };
    if (!isRecord(args)) throw new Error('"$computed" args must be an object');
    return { "@call": name, args: translateRecord(args) };
  }
  return translateRecord(value);
}

/** A condition as a `calc` call, or the boolean when it is a literal. */
function translateCondition(condition: unknown) {
  if (typeof condition === "boolean") return condition;
  const args: Record<string, unknown> = {};
  return calcCall(conditionExpression(condition, args), args);
}

function calcCall(expression: string, args: Record<string, unknown>) {
  const call: A2UIFunctionCall = {
    "@call": "calc",
    args: { expression, ...args },
  };
  return call;
}

/** Adds `value` to the `calc` args under a new name, and gives the name. */
function bindArg(args: Record<string, unknown>, value: unknown) {
  const name = `v${Object.keys(args).length}`;
  args[name] = value;
  return name;
}

/**
 * A json-render condition as a `calc` expression. Every value that the
 * expression reads is added to `args`, so no literal is written into the
 * expression text.
 */
// The return type is written because the function calls itself.
function conditionExpression(
  condition: unknown,
  args: Record<string, unknown>,
): string {
  if (typeof condition === "boolean") return String(condition);
  if (Array.isArray(condition)) return joinConditions(condition, "&&", args);
  if (!isRecord(condition)) throw new Error(CONDITION_REASON);
  if (hasOwnKey(condition, "$and")) {
    return joinConditions(listOf(condition.$and, "$and"), "&&", args);
  }
  if (hasOwnKey(condition, "$or")) {
    return joinConditions(listOf(condition.$or, "$or"), "||", args);
  }
  const source = CONDITION_SOURCES.find((key) => hasOwnKey(condition, key));
  if (source === undefined) {
    if (!hasOwnKey(condition, "not")) throw new Error(CONDITION_REASON);
    return `!(${conditionExpression(condition.not, args)})`;
  }
  const operand = bindArg(
    args,
    translateValue({ [source]: condition[source] }),
  );
  const tests: string[] = [];
  for (const [key, operator] of COMPARISONS) {
    if (!hasOwnKey(condition, key)) continue;
    const other = bindArg(args, translateValue(condition[key]));
    tests.push(`${operand} ${operator} ${other}`);
  }
  const test = tests.length === 0 ? operand : tests.join(" && ");
  return condition.not === true ? `!(${test})` : `(${test})`;
}

function listOf(value: unknown, key: string) {
  if (!Array.isArray(value)) throw new Error(`"${key}" takes a list`);
  return value;
}

function joinConditions(
  conditions: unknown[],
  operator: "&&" | "||",
  args: Record<string, unknown>,
) {
  if (conditions.length === 0) return operator === "&&" ? "true" : "false";
  const parts = conditions.map((part) => conditionExpression(part, args));
  return `(${parts.join(` ${operator} `)})`;
}
