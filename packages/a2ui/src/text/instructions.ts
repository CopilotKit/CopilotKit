import type { Catalog } from "../catalog/catalog";
import { basicCatalog } from "../catalogs/basic/catalog";
import type { ProtocolVersion } from "../types";
import { A2UI_FENCE_LANGUAGE } from "./fences";

/** Options for {@link a2uiInstructions}. */
export interface A2uiInstructionsOptions {
  /** The A2UI version the agent writes. Defaults to `"v1.0"`. */
  version?: ProtocolVersion;
}

const WIRE_VERSION: Record<ProtocolVersion, string> = {
  "v0.9": "v0.9",
  "v1.0": "1.0",
};

/**
 * Instructions that teach an agent to answer with A2UI for this client: the
 * fence format, the message order, data binding, actions, and the JSON
 * Schema of every component of the catalog. Send the string to the agent as
 * context, or add it to its system prompt.
 *
 * @param catalog - The catalog the agent may use. Defaults to the basic
 *   catalog (v1.0).
 * @param options - The A2UI version the agent writes.
 *
 * @example
 * ```ts
 * const context = { description: "A2UI", value: a2uiInstructions() };
 * ```
 */
export function a2uiInstructions(
  catalog: Catalog = basicCatalog,
  options: A2uiInstructionsOptions = {},
) {
  const version = options.version ?? "v1.0";
  const wire = WIRE_VERSION[version];
  const path = version === "v1.0" ? "@path" : "path";
  const bind = (pointer: string) => `{"${path}":"${pointer}"}`;
  const message = (body: string) => `{"version":"${wire}",${body}}`;
  const components = Object.fromEntries(
    [...catalog.components.values()].map(({ name, schema }) => [name, schema]),
  );
  const example = [
    message(
      `"createSurface":{"surfaceId":"greet","catalogId":"${catalog.id}"}`,
    ),
    message(
      `"updateComponents":{"surfaceId":"greet","components":[` +
        `{"id":"root","component":"Column","children":["name","go"]},` +
        `{"id":"name","component":"TextField","label":"Your name","value":${bind("/name")}},` +
        `{"id":"go","component":"Button","child":"go-label","action":{"event":{"name":"greet","context":{"name":${bind("/name")}}}}},` +
        `{"id":"go-label","component":"Text","text":"Greet me"}]}`,
    ),
    message(
      `"updateDataModel":{"surfaceId":"greet","path":"/","value":{"name":""}}`,
    ),
  ];
  return [
    `Answer with a user interface written in A2UI ${version} when a UI helps.`,
    `- Write one short sentence of prose, then a fenced block that starts with \`\`\`${A2UI_FENCE_LANGUAGE} and ends with \`\`\`. Inside it, put exactly one A2UI JSON message on each line and nothing else.`,
    `- Every message has "version":"${wire}". For a new surface, send createSurface with "catalogId":"${catalog.id}", then updateComponents, then updateDataModel.`,
    "- Keep each line short. Split a large UI into several updateComponents messages for the same surface, with a few components in each. A line that is not valid JSON is dropped whole.",
    `- Use only the components below, with exactly the props their JSON Schemas allow. The root component has the id "root". Children are lists of component ids.`,
    `- Bind values to the data model with ${bind("/pointer")}. Bind the value of every input so the person's input is kept.`,
    ...(version === "v1.0" && catalog.hasComponent("Text")
      ? [
          '- Text supports Markdown. Write a heading as a Text with "## Heading".',
        ]
      : []),
    `- A user action reaches you as a JSON message with "version" and "action". Answer it: update the same surface (updateComponents or updateDataModel with its surfaceId), or create a new surface with a new surfaceId.`,
    "",
    "Example:",
    `\`\`\`${A2UI_FENCE_LANGUAGE}`,
    ...example,
    "```",
    "(The example uses Column, TextField, Button and Text. Use them only if they are in the catalog.)",
    "",
    `Components of catalog ${catalog.id} (name to props JSON Schema):`,
    JSON.stringify(components),
  ].join("\n");
}
