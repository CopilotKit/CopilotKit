import type { GenerativeUIFormatOutput } from "../../format";
import { hasOwnKey } from "../../is-record";
import { toError } from "../../thrown";
import { A2UI_VERSION, GENERATIVE_UI_ROOT_ID } from "../../types";
import type {
  A2UIComponentNode,
  A2UIFunctionCall,
  A2UIOperation,
  GenerativeUIActionBinding,
  GenerativeUIComponentManifest,
  GenerativeUIManifest,
} from "../../types";
import { argumentOrder, functionArgumentOrder } from "./args";
import { parseStatement } from "./parse";
import type { OpenUILangStatement, OpenUILangValue } from "./parse";

type CallValue = Extract<OpenUILangValue, { kind: "call" }>;
type ActionValue = Extract<OpenUILangValue, { kind: "action" }>;
type BindingValue = Extract<OpenUILangValue, { kind: "ref" | "variable" }>;

/** What a statement is translated with: the catalog, and the `$variable` defaults. */
type Scope = {
  manifest: GenerativeUIManifest;
  defaults: Map<string, unknown>;
};

/** The calls of OpenUI Lang that read or write a backend. Not supported. */
const DATA_CALLS = new Set(["Query", "Mutation"]);
const DATA_CALLS_REASON =
  "Query and Mutation are not supported; write the data as a literal statement, like items = [...]";

/** The built-in `@` actions and functions of OpenUI Lang that are not supported. */
/** The `@` actions that OpenUI Lang defines. They take positional args only. */
const BUILT_IN_ACTIONS = new Set(["ToAssistant", "OpenUrl", "Set", "Reset"]);

const UNSUPPORTED_ACTIONS = new Set([
  "Run",
  "Each",
  "Filter",
  "Sort",
  "Count",
  "Sum",
  "Avg",
  "Min",
  "Max",
  "Round",
  "Abs",
  "Floor",
  "Ceil",
  "First",
  "Last",
]);

/** The longest start of a line that a parse reason quotes. */
const MAX_LINE_QUOTE = 20;
/** The most component names that an "unknown component" reason lists. */
const MAX_LISTED_COMPONENTS = 10;

const LEFT_SIDE = /^\s*(\$?[A-Za-z_][A-Za-z0-9_]*)\s*=/;

/**
 * Translates the statements of one OpenUI Lang program into A2UI 1.0
 * operations for one surface. Give it one complete line at a time. The
 * translator keeps state across lines: whether `createSurface` was sent,
 * and the default value of each `$variable`.
 *
 * - The first operation also gives a `createSurface`, unless `exists` is
 *   true.
 * - `name = Component(...)` becomes one `updateComponents`. The node id is
 *   the statement name, and `root` is the root id. Positional args map to
 *   the names of `argumentOrder`; a `null` arg is left out.
 * - An inline component call in a slot gets the id
 *   `<parent>__<slot>__<index>` ("multiple" slot) or `<parent>__<slot>`
 *   ("single" slot). It is sent before its parent, in the same operation.
 * - `name = <literal>` and `$name = <literal>` become an `updateDataModel`
 *   at `/name`. A `null` value deletes the key.
 * - `root = null` deletes the surface.
 * - `$name` and a ref in a data prop become `{ "@path": "/name" }`.
 * - Actions in an event arg: `@ToAssistant`, `@OpenUrl`, `@Set`, `@Reset`,
 *   the functions of the manifest, and any other `@Name({...})` as an
 *   event to the agent.
 *
 * `apply` never throws. A line that cannot be parsed or translated gives
 * one `{ rejected: reason }`, and the reason names the statement.
 *
 * @experimental
 * @param options.surfaceId - The surface that the program builds.
 * @param options.manifest - The components and functions of the run.
 * @param options.exists - True when the surface was created before, so no
 *   `createSurface` is sent.
 * @example
 * ```ts
 * const translator = createOpenUILangSurfaceTranslator({
 *   surfaceId: "s1",
 *   manifest,
 *   exists: false,
 * });
 * translator.apply('root = Card("Hello", [title])');
 * // [
 * //   { operation: { version: "1.0", createSurface: { surfaceId: "s1", catalogId } } },
 * //   { operation: { version: "1.0", updateComponents: { surfaceId: "s1",
 * //     components: [{ id: "root", component: "Card", title: "Hello", children: ["title"] }] } } },
 * // ]
 * ```
 */
export function createOpenUILangSurfaceTranslator(options: {
  surfaceId: string;
  manifest: GenerativeUIManifest;
  exists: boolean;
}) {
  const { surfaceId, manifest } = options;
  let created = options.exists;
  const defaults = new Map<string, unknown>();
  const scope: Scope = { manifest, defaults };

  /** The outputs of one operation, with the `createSurface` before the first one. */
  function emit(operation: A2UIOperation) {
    const outputs: GenerativeUIFormatOutput[] = [];
    if (!created) {
      created = true;
      outputs.push({
        operation: {
          version: A2UI_VERSION,
          createSurface: { surfaceId, catalogId: manifest.catalogId },
        },
      });
    }
    outputs.push({ operation });
    return outputs;
  }

  /** The operation of one statement. Throws with the reason. */
  function translateStatement(statement: OpenUILangStatement) {
    const { name, isVariable, value } = statement;
    let operation: A2UIOperation;
    switch (value.kind) {
      case "call": {
        if (isVariable) {
          throw new Error(
            "a variable holds data, not a component; drop the $ to define a component",
          );
        }
        const nodes: A2UIComponentNode[] = [];
        collectComponent(toNodeId(name), value, nodes, scope);
        operation = {
          version: A2UI_VERSION,
          updateComponents: { surfaceId, components: nodes },
        };
        return operation;
      }
      case "action":
        throw new Error(
          "an action can only go in an event argument of a component",
        );
      case "ref":
      case "variable":
        throw new Error(
          "a statement cannot be another name; write the value itself",
        );
      default:
        break;
    }
    const isRootDelete =
      !isVariable && name === "root" && value.kind === "null";
    if (isRootDelete) {
      if (!created) {
        throw new Error(
          "root = null deletes the surface, and the surface does not exist yet",
        );
      }
      operation = { version: A2UI_VERSION, deleteSurface: { surfaceId } };
      return operation;
    }
    const data = toData(value, "the value", rejectBinding);
    if (isVariable) defaults.set(name, data);
    operation = {
      version: A2UI_VERSION,
      updateDataModel: { surfaceId, path: `/${name}`, value: data },
    };
    return operation;
  }

  function apply(line: string) {
    const parsed = parseStatement(line);
    if (!parsed.ok) {
      const rejected: GenerativeUIFormatOutput[] = [
        { rejected: `${lineLabel(line)}: ${parsed.reason}` },
      ];
      return rejected;
    }
    const { statement } = parsed;
    if (statement === null) return [];
    const label = statement.isVariable ? `$${statement.name}` : statement.name;
    try {
      return emit(translateStatement(statement));
    } catch (error) {
      const rejected: GenerativeUIFormatOutput[] = [
        { rejected: `statement "${label}": ${toError(error).message}` },
      ];
      return rejected;
    }
  }

  return { apply };
}

/** Names the statement of a line that does not parse, or quotes its start. */
function lineLabel(line: string) {
  const left = LEFT_SIDE.exec(line);
  if (left?.[1] !== undefined) return `statement "${left[1]}"`;
  const trimmed = line.trim();
  const start =
    trimmed.length > MAX_LINE_QUOTE
      ? `${trimmed.slice(0, MAX_LINE_QUOTE)}...`
      : trimmed;
  return `line "${start}"`;
}

function toNodeId(name: string) {
  return name === "root" ? GENERATIVE_UI_ROOT_ID : name;
}

/** The catalog entry of a component call. Throws when the name is not a component. */
function componentEntry(name: string, manifest: GenerativeUIManifest) {
  if (hasOwnKey(manifest.components, name)) {
    const entry = manifest.components[name];
    if (entry !== undefined) return entry;
  }
  if (DATA_CALLS.has(name)) throw new Error(DATA_CALLS_REASON);
  if (name === "Action") {
    throw new Error("Action([...]) can only go in an event argument");
  }
  const names = Object.keys(manifest.components);
  const listed = names.slice(0, MAX_LISTED_COMPONENTS).join(", ");
  const more = names.length > MAX_LISTED_COMPONENTS ? ", ..." : "";
  throw new Error(`unknown component "${name}"; use one of: ${listed}${more}`);
}

/**
 * Adds the node of a component call to `nodes`, after the nodes of its
 * inline children. Throws with the reason.
 */
function collectComponent(
  id: string,
  call: CallValue,
  nodes: A2UIComponentNode[],
  scope: Scope,
) {
  const entry = componentEntry(call.name, scope.manifest);
  const keys = argumentOrder(entry);
  if (call.args.length > keys.length) {
    throw new Error(
      `"${call.name}" ${takesText(keys)}; got ${call.args.length}`,
    );
  }
  const node: A2UIComponentNode = { id, component: call.name };
  const assign = (key: string, arg: OpenUILangValue) => {
    if (arg.kind === "null") return;
    const where = `${call.name}.${key}`;
    const slot = entry.slots?.[key];
    if (slot === "multiple") {
      if (arg.kind !== "array") {
        throw new Error(
          `${where}: takes a list of components, like [a, b] or [Text("Hi")]`,
        );
      }
      node[key] = arg.items.map((item, itemIndex) =>
        slotChild(item, `${id}__${key}__${itemIndex}`, where, nodes, scope),
      );
      return;
    }
    if (slot === "single") {
      node[key] = slotChild(arg, `${id}__${key}`, where, nodes, scope);
      return;
    }
    const isEvent = entry.events !== undefined && hasOwnKey(entry.events, key);
    if (isEvent) {
      node[key] = eventBinding(arg, where, scope);
      return;
    }
    if (arg.kind === "action") {
      throw new Error(`${where}: ${notAnEventReason(call.name, entry)}`);
    }
    node[key] = toData(arg, where, toPathBinding);
  };
  call.args.forEach((arg, index) => {
    const key = keys[index];
    if (key !== undefined) assign(key, arg);
  });
  for (const [key, arg] of call.named ?? []) {
    if (!keys.includes(key)) {
      throw new Error(
        `"${call.name}" has no arg "${key}"; its args are: ${keys.join(", ")}`,
      );
    }
    if (keys.indexOf(key) < call.args.length) {
      throw new Error(
        `"${call.name}" gets "${key}" two times: by position and by name`,
      );
    }
    assign(key, arg);
  }
  nodes.push(node);
}

/** Why an action cannot go in a data prop, with the events of the component. */
function notAnEventReason(
  component: string,
  entry: GenerativeUIComponentManifest,
) {
  const events = Object.keys(entry.events ?? {});
  const use =
    events.length > 0
      ? `the events of "${component}" are: ${events.join(", ")}`
      : `"${component}" has no events`;
  return `an action can only go in an event; ${use}`;
}

/**
 * One child of a slot: the id of a ref, or the made-up id of an inline
 * call, whose nodes are added to `nodes`. Throws with the reason.
 */
function slotChild(
  value: OpenUILangValue,
  childId: string,
  where: string,
  nodes: A2UIComponentNode[],
  scope: Scope,
) {
  if (value.kind === "call") {
    collectComponent(childId, value, nodes, scope);
    return childId;
  }
  const [name, ...member] = value.kind === "ref" ? value.path : [];
  const isName = name !== undefined && member.length === 0;
  if (!isName) {
    throw new Error(
      `${where}: a slot takes a component name or a component call, like title or Text("Hi")`,
    );
  }
  return toNodeId(name);
}

/** The action binding of an event arg. Throws with the reason. */
function eventBinding(value: OpenUILangValue, where: string, scope: Scope) {
  if (value.kind === "action") return actionBinding(value, where, scope);
  const isActionList =
    value.kind === "call" && value.name === "Action" && value.args.length === 1;
  const list = isActionList ? value.args[0] : undefined;
  if (list?.kind !== "array") {
    throw new Error(
      `${where}: an event takes an action, like @ToAssistant("Hi")`,
    );
  }
  const [action, ...rest] = list.items;
  if (rest.length > 0) {
    throw new Error(
      `${where}: one action per event; Action([...]) can hold only one`,
    );
  }
  if (action?.kind !== "action") {
    throw new Error(
      `${where}: Action([...]) must hold one action, like Action([@ToAssistant("Hi")])`,
    );
  }
  return actionBinding(action, where, scope);
}

/** An `@Name(...)` action as an action binding. Throws with the reason. */
function actionBinding(action: ActionValue, where: string, scope: Scope) {
  const { manifest, defaults } = scope;
  const { name, args, named = [] } = action;
  const label = `${where}: @${name}`;
  let binding: GenerativeUIActionBinding;
  const isAppFunction =
    hasOwnKey(manifest.functions, name) && !BUILT_IN_ACTIONS.has(name);
  if (named.length > 0 && !isAppFunction && !UNSUPPORTED_ACTIONS.has(name)) {
    throw new Error(
      `${label} takes no named args; only an app function takes them, like @addToCart(productId="p-1")`,
    );
  }
  switch (name) {
    case "ToAssistant": {
      const [message, context, ...rest] = args;
      const hasShape =
        message !== undefined &&
        rest.length === 0 &&
        (context === undefined || context.kind === "object");
      if (!hasShape) {
        throw new Error(
          `${label} takes a message and an optional context object, like @ToAssistant("Buy", {id: 1})`,
        );
      }
      const extra =
        context === undefined ? {} : toRecord(context, label, toPathBinding);
      binding = {
        event: {
          name,
          context: {
            message: toData(message, label, toPathBinding),
            ...extra,
          },
        },
      };
      return binding;
    }
    case "OpenUrl": {
      const [url, ...rest] = args;
      if (url === undefined || rest.length > 0) {
        throw new Error(`${label} takes one URL, like @OpenUrl("https://...")`);
      }
      binding = {
        functionCall: {
          "@call": "openUrl",
          args: { url: toData(url, label, toPathBinding) },
        },
      };
      return binding;
    }
    case "Set": {
      const [target, value, ...rest] = args;
      if (
        target?.kind !== "variable" ||
        value === undefined ||
        rest.length > 0
      ) {
        throw new Error(
          `${label} takes a variable and a value, like @Set($count, 1)`,
        );
      }
      return setDataBinding(target.name, toData(value, label, toPathBinding));
    }
    case "Reset": {
      const [target, ...rest] = args;
      if (target?.kind !== "variable" || rest.length > 0) {
        throw new Error(`${label} takes one variable, like @Reset($count)`);
      }
      if (!defaults.has(target.name)) {
        throw new Error(
          `${label}: $${target.name} has no default; define $${target.name} = <value> before this line`,
        );
      }
      return setDataBinding(target.name, defaults.get(target.name));
    }
    default:
      break;
  }
  if (hasOwnKey(manifest.functions, name)) {
    const fn = manifest.functions[name];
    if (fn !== undefined) {
      const order = functionArgumentOrder(fn);
      binding = {
        functionCall: functionCall(name, args, named, order, label),
      };
      return binding;
    }
  }
  if (UNSUPPORTED_ACTIONS.has(name)) {
    throw new Error(`${label} is not supported`);
  }
  const [context, ...rest] = args;
  const isEventShape =
    rest.length === 0 && (context === undefined || context.kind === "object");
  if (!isEventShape) {
    throw new Error(
      `${label} is not a function of the app, so it is sent to the agent as an event; it takes one optional object, like @${name}({id: 1})`,
    );
  }
  binding = {
    event:
      context === undefined
        ? { name }
        : { name, context: toRecord(context, label, toPathBinding) },
  };
  return binding;
}

function setDataBinding(variable: string, value: unknown) {
  const binding: GenerativeUIActionBinding = {
    functionCall: {
      "@call": "setData",
      args: { path: `/${variable}`, value },
    },
  };
  return binding;
}

/**
 * The call of an app function. One object arg is the args. Other args are
 * positional, by the order of the function parameters; a `null` arg is
 * left out. Throws with the reason.
 */
function functionCall(
  name: string,
  args: OpenUILangValue[],
  named: Array<[string, OpenUILangValue]>,
  order: string[],
  label: string,
) {
  const [first, ...rest] = args;
  const isArgsObject =
    first?.kind === "object" && rest.length === 0 && named.length === 0;
  if (isArgsObject) {
    const call: A2UIFunctionCall = {
      "@call": name,
      args: toRecord(first, label, toPathBinding),
    };
    return call;
  }
  if (args.length > order.length) {
    throw new Error(`${label} ${takesText(order)}; got ${args.length}`);
  }
  const record: Record<string, unknown> = {};
  args.forEach((arg, index) => {
    const key = order[index];
    if (key === undefined || arg.kind === "null") return;
    record[key] = toData(arg, label, toPathBinding);
  });
  for (const [key, arg] of named) {
    if (!order.includes(key)) {
      throw new Error(
        `${label} has no arg "${key}"; its args are: ${order.join(", ")}`,
      );
    }
    if (order.indexOf(key) < args.length) {
      throw new Error(
        `${label} gets "${key}" two times: by position and by name`,
      );
    }
    if (arg.kind !== "null") record[key] = toData(arg, label, toPathBinding);
  }
  const call: A2UIFunctionCall =
    Object.keys(record).length > 0
      ? { "@call": name, args: record }
      : { "@call": name };
  return call;
}

/** How many positional arguments a component or a function takes, for a reason. */
function takesText(keys: string[]) {
  if (keys.length === 0) return "takes no arguments";
  const plural = keys.length === 1 ? "" : "s";
  return `takes at most ${keys.length} argument${plural} (${keys.join(", ")})`;
}

/** `$name` and a ref in a data prop: a data binding. */
function toPathBinding(value: BindingValue) {
  const path = value.kind === "variable" ? [value.name] : value.path;
  return { "@path": `/${path.join("/")}` };
}

/** A data statement holds literals only. */
function rejectBinding(value: BindingValue): never {
  const name =
    value.kind === "variable" ? `$${value.name}` : value.path.join(".");
  throw new Error(
    `data must be a literal; ${name} is a name, write its value instead`,
  );
}

/**
 * A value as JSON data. `binding` gives the value of a `$name` or a ref.
 * A component call or an action throws, with the reason.
 */
// The return type is written because the function calls itself, and
// TypeScript cannot infer the type of a recursive function.
function toData(
  value: OpenUILangValue,
  where: string,
  binding: (value: BindingValue) => unknown,
): unknown {
  switch (value.kind) {
    case "string":
    case "number":
    case "boolean":
    case "null":
      return value.value;
    case "array":
      return value.items.map((item) => toData(item, where, binding));
    case "object":
      return toRecord(value, where, binding);
    case "ref":
    case "variable":
      return binding(value);
    case "call":
      throw new Error(`${where}: ${callInDataReason(value.name)}`);
    case "action":
      throw new Error(`${where}: ${actionInDataReason(value.name)}`);
  }
}

function callInDataReason(name: string) {
  if (DATA_CALLS.has(name)) return DATA_CALLS_REASON;
  return `${name}(...) is a component, and a component can only go in a slot`;
}

function actionInDataReason(name: string) {
  if (UNSUPPORTED_ACTIONS.has(name)) return `@${name} is not supported`;
  return `@${name} is an action, and an action can only go in an event`;
}

function toRecord(
  value: Extract<OpenUILangValue, { kind: "object" }>,
  where: string,
  binding: (value: BindingValue) => unknown,
) {
  const record: Record<string, unknown> = {};
  const entries = value.entries;
  for (const [key, item] of entries) {
    if (key === "__proto__") {
      throw new Error(`${where}: the key "__proto__" is not allowed`);
    }
    record[key] = toData(item, where, binding);
  }
  return record;
}
