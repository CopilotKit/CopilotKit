import { generativeUIGuideFeatures } from "../../../a2ui-prompts";
import { compactType } from "../../compact-schema";
import type { GenerativeUIFormatTransport } from "../../format";
import { hasOwnKey, isRecord } from "../../is-record";
import {
  GENERATIVE_UI_WHEN_TO_SHOW,
  generativeUIPromptFeatures,
  selectPromptItems,
} from "../../prompt-spec";
import type { GenerativeUIPromptItem } from "../../prompt-spec";
import { GENERATIVE_UI_RENDER_TOOL } from "../../types";
import type {
  GenerativeUIComponentManifest,
  GenerativeUIManifest,
} from "../../types";

/** The language of a json-render code fence. */
const FENCE_LANGUAGE = "json-render";

/** Most characters of the user values of one surface in the guide. */
const MAX_USER_VALUES_LENGTH = 500;

/** The type that `compactType` writes for a list of child ids. */
const CHILD_LIST_TYPE = "componentId[] | { componentId: string; path: string }";

/**
 * The tool part of a guide: how to call `render_ui`. Shared by the formats.
 *
 * @param payload - The last key of the args with its value, for example
 *   `"patches":[<patch>, ...]`.
 * @param rules - The rules of the format, one line each.
 */
export function toolSendRules(payload: string, rules: readonly string[]) {
  return `### How to send UI
Call \`${GENERATIVE_UI_RENDER_TOOL}\` with:
{"target":"<target id>","surfaceId":"<surface id>",${payload}}
- target: a target id from the list below.
- surfaceId: a new id makes a new surface. The id of an existing surface changes that surface.
${rules.map((rule) => `- ${rule}`).join("\n")}`;
}

/**
 * The markdown part of a guide: how to write a code fence. Shared by the
 * formats.
 *
 * @param language - The language of the fence.
 * @param bodyRule - What to write in the fence.
 */
export function markdownSendRules(language: string, bodyRule: string) {
  return `### How to send UI
Write the UI in a \`\`\`${language} code fence, between normal markdown prose.
- One fence is one surface. It shows in the chat, at the place of the fence.
- To show it in a target, put target=<id> after the language: \`\`\`${language} target=sidebar
- ${bodyRule}
- Write explanations as prose outside the fences. Never wrap the whole reply in a fence.
- A fence cannot change after you write it. To change the UI, write a new fence with the whole surface.`;
}

/** How the model sends a surface, for each transport. */
const SEND_RULES: Record<GenerativeUIFormatTransport, string> = {
  tool: toolSendRules('"patches":[<patch>, ...]', [
    "patches: the JSON patches (RFC 6902) that build the spec. They apply in order.",
    "To change a surface, use its surfaceId and its target. Send only the patches that change it.",
    'Replace whole elements with "add" or "replace" at /elements/<id>. A path inside an element, such as /elements/<id>/props/title, works only for an element that you add in the same call.',
    'When you replace the root element of an existing surface, send "/root" again in the same call.',
    "For a different view, make a new surface with a new surfaceId. Never use a surfaceId again after the surface is deleted.",
  ]),
  markdown: markdownSendRules(
    FENCE_LANGUAGE,
    "In the fence, write one patch per line (JSONL) and nothing else. Keep each patch whole on its line.",
  ),
};

const SPEC_RULES = `### The spec
A surface is a spec:
{"root":"<element id>","elements":{"<element id>":{"type":"<Name>","props":{...},"children":["<element id>"]}},"state":{...}}
- elements: every element, by id. "type" is a component name from the list below.
- root: the id of the element that the surface shows. Every other element must be a child of the root, or a child of a child.
- state: the data of the surface. Props read it, and inputs write to it.

Build the spec with JSON patches (RFC 6902). A patch has "op" ("add", "replace" or "remove"), a "path", and a "value" (not for "remove"):
{"op":"add","path":"/root","value":"main"}
{"op":"add","path":"/elements/main","value":{"type":"<Name>","props":{"title":"Hello"},"children":["note"]}}
{"op":"add","path":"/elements/note","value":{"type":"<Name>","props":{"text":"Hi"}}}
{"op":"add","path":"/state/user","value":{"name":"Ada"}}
- Add whole elements. "/root" can come first or last.
- A parent can list a child that you add later. The child shows when it arrives.
- To change data, add or replace a value under "/state".
- Use only the components, props and events in the list below. Put props in "props", never next to "type".
- A prop of type elementId holds the id of one element, and a prop of type elementId[] holds a list of ids: "props":{"header":"title-1"}. Add those elements too.
- Use unique ids. An element cannot be its own child.`;

const VALUE_RULES: GenerativeUIPromptItem[] = [
  '{"$state":"/path"}: the value in state at /path.',
  '{"$bindState":"/path"}: the value at /path, and the input writes what the user enters to /path. Use it for the value of an input.',
  '{"$template":"Hi ${/user/name}"}: a string with state values in ${/path}.',
  '{"$cond":<condition>,"$then":<value>,"$else":<value>}: "$then" when the condition is true, else "$else".',
  {
    when: ["functions"],
    items: [
      '{"$computed":"<function>","args":{...}}: the result of a function from the list below. "args" can hold expressions. Use only the listed functions.',
    ],
  },
];

const CONDITION_RULES = `### Conditions
- {"$state":"/plan","eq":"pro"}: compares the value at /plan. Also "neq", "gt", "gte", "lt" and "lte".
- {"not":<condition>}: true when the condition is false.
- {"$and":[<condition>, ...]}: true when every condition is true.
- {"$or":[<condition>, ...]}: true when one condition is true.
- Set a starting value in "state" for every path that a condition reads, also in "visible" and "$cond". A condition on a path with no value fails.`;

const ELEMENT_RULES: GenerativeUIPromptItem[] = [
  '"visible": a condition. When it is false, the element is hidden: "visible":{"$state":"/plan","eq":"pro"}.',
  '"watch": {"/path":{"action":"<name>","params":{...}}}. The action runs when the value at /path changes, not on the first render.',
  {
    when: ["templates"],
    items: [
      '"repeat": {"statePath":"/items"} shows the children of the element once for each item of the list at /items. Only a component that takes children can repeat.',
      'In the repeated children, {"$item":"name"} reads a field of the item, {"$bindItem":"name"} binds an input to it, and {"$index":true} gives the position of the item, from 0.',
    ],
  },
  {
    when: ["events"],
    items: [
      '"on": {"<event>":{"action":"<name>","params":{...}}}. "<event>" is an event name from the "on:" line of the component in the list below. "params" can hold expressions, for example {"$state":"/form/email"}.',
    ],
  },
  {
    when: ["functions"],
    items: [
      'An action with the name of a function from the list below runs that function in the browser, with "params" as its args. You are not told about it.',
    ],
  },
  'An action with any other name sends the event back to you as a user message, with its "params".',
];

/**
 * Catalog text in json-render terms. Catalog descriptions are written for
 * the internal format, so their bindings and calls are rewritten to the
 * json-render expressions that translate to them.
 */
function inJsonRenderTerms(text: string) {
  const rewritten = text
    .replace(/(\bBind\b[^.]*?)"@path"/g, '$1"$bindState"')
    .replace(/"@path"/g, '"$state"')
    .replace(/"@call"/g, '"$computed"');
  return catalogText(rewritten);
}

/**
 * Catalog text for any format: without the word "A2UI", on one line.
 *
 * @param text - A description from the catalog.
 */
export function catalogText(text: string) {
  return text.replace(/\bA2UI /g, "").replace(/\s*\n\s*/g, " ");
}

/** A compact prop type, with element ids in place of component ids. */
function propType(schema: Record<string, unknown>) {
  return compactType(schema, 1)
    .split(CHILD_LIST_TYPE)
    .join("elementId[]")
    .replace(/\bcomponentId\b/g, "elementId");
}

/** Cuts long text and marks the cut with "...". */
function shorten(text: string) {
  return text.length > MAX_USER_VALUES_LENGTH
    ? `${text.slice(0, MAX_USER_VALUES_LENGTH)}...`
    : text;
}

/** One component: a header line, then its props, children and events. */
function componentLines(
  name: string,
  component: GenerativeUIComponentManifest,
) {
  const slots = component.slots ?? {};
  const multipleSlots = Object.keys(slots).filter(
    (slot) => slots[slot] === "multiple",
  );
  const properties = isRecord(component.props.properties)
    ? component.props.properties
    : {};
  const required = Array.isArray(component.props.required)
    ? component.props.required
    : [];
  const lines = [
    `- ${name}${component.description ? `: ${inJsonRenderTerms(component.description)}` : ""}`,
  ];
  for (const [prop, schema] of Object.entries(properties)) {
    const isPlainProp = isRecord(schema) && !hasOwnKey(slots, prop);
    if (!isPlainProp) continue;
    const optional = required.includes(prop) ? "" : "?";
    const description =
      typeof schema.description === "string"
        ? ` - ${inJsonRenderTerms(schema.description)}`
        : "";
    lines.push(
      `  ${prop}${optional}: ${inJsonRenderTerms(propType(schema))}${description}`,
    );
  }
  for (const [slot, kind] of Object.entries(slots)) {
    const takesChildren = kind === "multiple" && multipleSlots.length === 1;
    if (takesChildren) {
      lines.push('  takes "children": element ids');
      continue;
    }
    lines.push(
      `  ${slot}?: ${kind === "single" ? "elementId - a prop with the id of one element" : "elementId[] - a prop with a list of element ids"}`,
    );
  }
  const events = Object.entries(component.events ?? {}).map(
    ([event, definition]) =>
      `${event} (${inJsonRenderTerms(definition.description ?? compactType(definition.parameters, 0))})`,
  );
  if (events.length > 0) lines.push(`  on: ${events.join(", ")}`);
  return lines;
}

/**
 * The targets, one line each. Shared by the formats.
 *
 * @param manifest - The manifest of the run.
 * @param terms - Rewrites a target description into the terms of the format.
 */
export function targetLines(
  manifest: GenerativeUIManifest,
  terms: (text: string) => string,
) {
  return manifest.targets.map((target) => {
    const place =
      target.kind === "chat" ? "in the chat transcript" : "an area of the app";
    const limit = target.components
      ? `; only ${target.components.join(", ") || "no components"}`
      : "";
    const description = target.description
      ? `: ${terms(target.description)}`
      : "";
    return `- "${target.id}" (${place}${limit})${description}`;
  });
}

/** The functions, one line each: name, args, description. */
function functionLines(manifest: GenerativeUIManifest) {
  return Object.entries(manifest.functions).map(([name, fn]) => {
    // A built-in function carries its short signature in the description of
    // its parameters; an app function has a JSON Schema.
    const signature = fn.parameters.description;
    const hasSignature =
      typeof signature === "string" &&
      signature.startsWith("{") &&
      Object.keys(fn.parameters).length === 2;
    const args = hasSignature ? signature : compactType(fn.parameters, 0);
    const description = fn.description
      ? `: ${inJsonRenderTerms(fn.description)}`
      : "";
    return `- ${name}(${inJsonRenderTerms(args)})${description}`;
  });
}

/**
 * The surfaces of the thread, with what the user entered and what was
 * dropped. Shared by the formats.
 *
 * @param manifest - The manifest of the run.
 */
export function surfaceLines(manifest: GenerativeUIManifest) {
  return Object.entries(manifest.surfaces).flatMap(([id, surface]) => {
    const state =
      surface.status === "deleted"
        ? ", deleted: never use this id again"
        : surface.status === "failed"
          ? ", not created: send the whole surface again with this id"
          : "";
    const lines = [`- "${id}" (target "${surface.target}"${state})`];
    if (surface.dataModel) {
      lines.push(
        `  user values: ${shorten(JSON.stringify(surface.dataModel))}`,
      );
    }
    for (const rejection of surface.rejected ?? []) {
      lines.push(`  rejected: ${rejection}`);
    }
    return lines;
  });
}

/**
 * True when a surface of the thread has user values or rejected items, so
 * the guide must explain them.
 *
 * @param manifest - The manifest of the run.
 */
export function hasSurfaceNotes(manifest: GenerativeUIManifest) {
  return Object.values(manifest.surfaces).some(
    (surface) =>
      surface.dataModel !== undefined || (surface.rejected?.length ?? 0) > 0,
  );
}

/**
 * Builds the guide that teaches the model to write generative UI in the
 * json-render format: a spec of elements built with JSON patches, the
 * expressions, conditions, `visible`, `watch`, `repeat` and `on`, and the
 * targets, components, functions and surfaces of the manifest. The guide is
 * all in json-render terms.
 *
 * The rules for `$computed` and function actions are in the guide only when
 * the manifest has functions. The rules for `on` are in it only when a
 * component has events, and the rules for `repeat` only when a component has
 * a `"multiple"` slot.
 *
 * @param manifest - The components, functions, targets and surfaces of the run.
 * @param transport - `"tool"`: the model calls `render_ui` with a list of
 *   patches. `"markdown"`: the model writes a `json-render` code fence with
 *   one patch per line.
 * @returns The guide text.
 *
 * @experimental
 * @example
 * ```ts
 * const guide = buildJsonRenderPrompt(manifest, "markdown");
 * ```
 */
export function buildJsonRenderPrompt(
  manifest: GenerativeUIManifest,
  transport: GenerativeUIFormatTransport,
) {
  const components = Object.values(manifest.components);
  const features = generativeUIPromptFeatures({
    ...generativeUIGuideFeatures(manifest),
    functions: Object.keys(manifest.functions).length > 0,
    templates: components.some((component) =>
      Object.values(component.slots ?? {}).includes("multiple"),
    ),
  });
  const valueRules = selectPromptItems(VALUE_RULES, features);
  const elementRules = selectPromptItems(ELEMENT_RULES, features);
  const componentList = Object.entries(manifest.components).flatMap(
    ([name, component]) => componentLines(name, component),
  );
  const surfaces = surfaceLines(manifest);
  const surfaceNotes = hasSurfaceNotes(manifest)
    ? "User values are what the user entered, by state path. Read them. Your writes to those paths are ignored. Rejected patches were dropped: send them again, fixed.\n"
    : "";

  return [
    `## Generative UI
You can show UI to the user. Write each UI as a json-render spec.

${GENERATIVE_UI_WHEN_TO_SHOW}`,
    SEND_RULES[transport],
    SPEC_RULES,
    `### Values\nA prop takes a literal value or an expression:\n${valueRules.map((rule) => `- ${rule}`).join("\n")}`,
    CONDITION_RULES,
    `### Element keys\nPut these keys on the element, next to "type" and "props":\n${elementRules.map((rule) => `- ${rule}`).join("\n")}`,
    `### Targets\n${targetLines(manifest, inJsonRenderTerms).join("\n") || "- none"}`,
    `### Components\nA prop with ? is optional.\n${componentList.join("\n") || "- none"}`,
    ...(features.functions
      ? [`### Functions\n${functionLines(manifest).join("\n")}`]
      : []),
    `### Existing surfaces\n${surfaceNotes}${surfaces.join("\n") || "- none"}`,
  ].join("\n\n");
}
