import { functionCallers, isA2UIBasicFunction } from "../../basic-functions";
import { compactType } from "../../compact-schema";
import type { GenerativeUIFormatTransport } from "../../format";
import { hasOwnKey, isRecord } from "../../is-record";
import { GENERATIVE_UI_WHEN_TO_SHOW } from "../../prompt-spec";
import type {
  GenerativeUIComponentManifest,
  GenerativeUIJSONSchema,
  GenerativeUIManifest,
} from "../../types";
import {
  catalogText,
  hasSurfaceNotes,
  markdownSendRules,
  surfaceLines,
  targetLines,
  toolSendRules,
} from "../json-render/prompt";
import { argumentOrder, functionArgumentOrder } from "./args";

/** The language of an OpenUI Lang code fence. */
export const FENCE_LANGUAGE = "openui";

/** Objects in a signature show as `object`, not with their fields. */
const SIGNATURE_OBJECT_DEPTH = 2;

/** How many child components the example program shows at most. */
const EXAMPLE_CHILDREN = 2;

/** How the model sends a surface, for each transport. */
const SEND_RULES: Record<GenerativeUIFormatTransport, string> = {
  tool: toolSendRules('"program":"<statements>"', [
    "program: the statements in one JSON string, one statement per line. Separate the lines with \\n.",
    "To change a surface that already exists, use its surfaceId and its target. Send only the statements that change, with the same names.",
    "To remove a part, write its parent again without it.",
    "`root = null` deletes the surface. Never use a surfaceId again after the surface is deleted.",
  ]),
  markdown: markdownSendRules(
    FENCE_LANGUAGE,
    "In the fence, write one statement per line and nothing else.",
  ),
};

const PROGRAM_RULES = `### The program
Write one statement per line: name = Expression.
- Write \`root = ...\` first. root is the component that the surface shows.
- A name is unique in a surface. Use the name of a statement to put it in a parent. You can use a name before its line.
- A component is a call: Name(arg, arg, ...). Use only the components in the list below.
- Give the args in the order of the signature. To skip an optional arg, give the args after it by name: Name(a, b, key=value). The named args come last. Use only the arg names of the signature. Never write null to skip an arg.
- A Component arg takes the name of a statement, or a call: [title, Name(...)].
- Values: "strings" in double quotes, numbers, true, false, null, [lists] and {key: value} objects.
- \`$name = "default"\` declares a state variable. Use $name in an arg to read it. An input writes what the user enters to it.
- \`name = [...]\` or \`name = {...}\` declares data. Use name or name.field in an arg.
- Not supported, never write them: Query, Mutation, @Run, @Filter, @Sort, @Count, @Sum, @Each and other built-in functions, a ? b : c, +, more than one action in one event.`;

/**
 * Catalog text in OpenUI Lang terms. A binding `{ "@path": "/x" }` in a
 * catalog description becomes the state variable `$x`.
 */
function inOpenUILangTerms(text: string) {
  return catalogText(
    text.replace(
      /\{\s*"@path"\s*:\s*"\/([A-Za-z_][A-Za-z0-9_]*)"\s*\}/g,
      "$$$1",
    ),
  );
}

/** The names in `schema.required`. None when it is not a list. */
function requiredNames(schema: GenerativeUIJSONSchema) {
  return Array.isArray(schema.required) ? schema.required : [];
}

/** The JSON Schema of each property of `schema`. */
function propertySchemas(schema: GenerativeUIJSONSchema) {
  return isRecord(schema.properties) ? schema.properties : {};
}

/** The type of a JSON Schema in a signature: `string`, `"a" | "b"`, `object[]`. */
function schemaType(schema: unknown) {
  return isRecord(schema)
    ? compactType(schema, SIGNATURE_OBJECT_DEPTH)
    : "unknown";
}

/** The kind of the slot `name` of a component. None when it is not a slot. */
function slotKind(component: GenerativeUIComponentManifest, name: string) {
  const slots = component.slots ?? {};
  return hasOwnKey(slots, name) ? slots[name] : undefined;
}

/** True when `name` is an event of the component. */
function isEvent(component: GenerativeUIComponentManifest, name: string) {
  return hasOwnKey(component.events ?? {}, name);
}

/** The type of one positional arg of a component. */
function argType(component: GenerativeUIComponentManifest, name: string) {
  const slot = slotKind(component, name);
  if (slot) return slot === "multiple" ? "Component[]" : "Component";
  if (isEvent(component, name)) return "Action";
  return schemaType(propertySchemas(component.props)[name]);
}

/** One component: `Name(arg: type, other?: type) - description`. */
function componentLine(name: string, component: GenerativeUIComponentManifest) {
  const required = requiredNames(component.props);
  const args = argumentOrder(component).map((arg) => {
    const optional =
      required.includes(arg) && !isEvent(component, arg) ? "" : "?";
    return `${arg}${optional}: ${argType(component, arg)}`;
  });
  const description = component.description
    ? ` - ${inOpenUILangTerms(component.description)}`
    : "";
  return `- ${name}(${args.join(", ")})${description}`;
}

/** The app functions that an event can run: `@name(arg: type) - description`. */
function functionLines(manifest: GenerativeUIManifest) {
  return Object.entries(manifest.functions)
    .filter(
      ([name, fn]) =>
        !isA2UIBasicFunction(name) && functionCallers(fn).renderer,
    )
    .map(([name, fn]) => {
      const properties = propertySchemas(fn.parameters);
      const required = requiredNames(fn.parameters);
      const args = functionArgumentOrder(fn).map(
        (arg) =>
          `${arg}${required.includes(arg) ? "" : "?"}: ${schemaType(properties[arg])}`,
      );
      const description = fn.description
        ? ` - ${inOpenUILangTerms(fn.description)}`
        : "";
      return `- @${name}(${args.join(", ")})${description}`;
    });
}

/** A value of the type of a JSON Schema, for the example program. */
function exampleValue(name: string, schema: unknown) {
  if (!isRecord(schema)) return "null";
  if ("const" in schema) return JSON.stringify(schema.const);
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return JSON.stringify(schema.enum[0]);
  }
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  switch (type) {
    case "string":
      return JSON.stringify(`${name.charAt(0).toUpperCase()}${name.slice(1)}`);
    case "number":
    case "integer":
      return "1";
    case "boolean":
      return "true";
    case "array":
      return "[]";
    case "object":
      return "{}";
    default:
      return "null";
  }
}

/**
 * A call of a component for the example program. The first "multiple" slot
 * gets `children`, the first event gets `@ToAssistant`, and the required
 * props and the first string prop get a value. The args up to the first
 * arg without a value go by position; the args with a value after it go
 * by name.
 */
function exampleCall(
  name: string,
  component: GenerativeUIComponentManifest,
  children: readonly string[],
) {
  const properties = propertySchemas(component.props);
  const required = requiredNames(component.props);
  const used = { children: false, event: false, text: false };
  const order = argumentOrder(component);
  const values = order.map((arg) => {
    const slot = slotKind(component, arg);
    const takesChildren = slot === "multiple" && !used.children;
    if (takesChildren) {
      used.children = true;
      return `[${children.join(", ")}]`;
    }
    if (slot) {
      return required.includes(arg) && slot === "multiple" ? "[]" : undefined;
    }
    if (isEvent(component, arg)) {
      if (used.event) return undefined;
      used.event = true;
      return `@ToAssistant(${JSON.stringify(arg)})`;
    }
    const schema = properties[arg];
    const isFirstText =
      !used.text && isRecord(schema) && schema.type === "string";
    if (isFirstText) used.text = true;
    const hasValue = required.includes(arg) || isFirstText;
    return hasValue ? exampleValue(arg, schema) : undefined;
  });
  const skipped = values.indexOf(undefined);
  const positional = skipped === -1 ? values : values.slice(0, skipped);
  const named = skipped === -1 ? [] : values.slice(skipped);
  const args = [
    ...positional,
    ...named.flatMap((value, index) =>
      value === undefined ? [] : [`${order[skipped + index]}=${value}`],
    ),
  ];
  return `${name}(${args.join(", ")})`;
}

/**
 * A short example program with components of the manifest only: a component
 * with a "multiple" slot as the root, with up to two other components as its
 * children. Without such a component, the root is the first component.
 */
function exampleProgram(manifest: GenerativeUIManifest) {
  const components = Object.entries(manifest.components);
  const container = components.find(([, component]) =>
    Object.values(component.slots ?? {}).includes("multiple"),
  );
  if (!container) {
    const [first] = components;
    return first ? [`root = ${exampleCall(first[0], first[1], [])}`] : [];
  }
  const children = components
    .filter(([name]) => name !== container[0])
    .slice(0, EXAMPLE_CHILDREN)
    .map(([name, component]) => {
      const id = `${name.charAt(0).toLowerCase()}${name.slice(1)}`;
      // A child must not take the name of the root statement.
      return {
        id: id === "root" ? "rootChild" : id,
        call: exampleCall(name, component, []),
      };
    });
  return [
    `root = ${exampleCall(
      container[0],
      container[1],
      children.map((child) => child.id),
    )}`,
    ...children.map((child) => `${child.id} = ${child.call}`),
  ];
}

/**
 * Builds the guide that teaches the model to write generative UI in
 * OpenUI Lang: one statement per line, components called with positional
 * args, state variables, data and actions. The guide has one signature per
 * component, the app functions that an event can run, an example program
 * made of components of the manifest, and the targets and surfaces.
 *
 * @param manifest - The components, functions, targets and surfaces of the run.
 * @param transport - `"tool"`: the model calls `render_ui` with the program
 *   in `program`, and can change an existing surface with only the changed
 *   statements. `"markdown"`: the model writes an `openui` code fence with
 *   one statement per line.
 * @returns The guide text.
 *
 * @experimental
 * @example
 * ```ts
 * const guide = buildOpenUILangPrompt(manifest, "tool");
 * ```
 */
export function buildOpenUILangPrompt(
  manifest: GenerativeUIManifest,
  transport: GenerativeUIFormatTransport,
) {
  const example = exampleProgram(manifest);
  const functions = functionLines(manifest);
  const components = Object.entries(manifest.components).map(
    ([name, component]) => componentLine(name, component),
  );
  const surfaceNotes = hasSurfaceNotes(manifest)
    ? "User values are what the user entered, by variable name. Read them. Your writes to those variables are ignored. Rejected statements were dropped: send them again, fixed.\n"
    : "";

  return [
    `## Generative UI
You can show UI to the user. Write each UI as an OpenUI Lang program.

${GENERATIVE_UI_WHEN_TO_SHOW}`,
    SEND_RULES[transport],
    PROGRAM_RULES,
    ...(example.length > 0 ? [`Example:\n${example.join("\n")}`] : []),
    `### Actions
An Action arg takes one action:
- @ToAssistant("message", {key: value}): sends the event back to you as a user message, with the values.
- @OpenUrl("https://example.com"): opens the URL in a new tab.
- @Set($name, value): sets the state variable $name to the value.
- @Reset($name): sets $name back to its default.${
      functions.length > 0
        ? "\n- @function(arg, ...): runs an app function from the list below in the browser. You are not told about it."
        : ""
    }
- @Name({key: value}): any other name sends the event Name back to you as a user message, with the values.`,
    `### Targets\n${targetLines(manifest, inOpenUILangTerms).join("\n") || "- none"}`,
    `### Components\nAn arg with ? is optional.\n${components.join("\n") || "- none"}`,
    ...(functions.length > 0 ? [`### Functions\n${functions.join("\n")}`] : []),
    `### Existing surfaces\n${surfaceNotes}${surfaceLines(manifest).join("\n") || "- none"}`,
  ].join("\n\n");
}
