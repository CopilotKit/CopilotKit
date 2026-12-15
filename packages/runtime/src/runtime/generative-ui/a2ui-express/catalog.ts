import { collectChildRefs } from "@copilotkit/shared";
import { isRecord } from "@copilotkit/shared/generative-ui";
import type { exportA2UICatalogFromManifest } from "@copilotkit/shared/generative-ui";

export type Catalog = ReturnType<typeof exportA2UICatalogFromManifest>;
type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
  return isRecord(value) ? value : {};
}

// The order in the exported catalog is the positional order, including slots
// and events. Use the same list for instructions and parsing.
function signature(name: string, schema: Fields, isComponent = false) {
  const properties = fields(schema.properties);
  const names = Object.keys(properties).filter(
    (key) => !isComponent || key !== "component",
  );
  const required = new Set(
    Array.isArray(schema.required) ? schema.required : [],
  );
  const parameters = names.map((key) => (required.has(key) ? key : key + "?"));
  const notes = names.flatMap((key) => {
    const prop = fields(properties[key]);
    const detail =
      prop.description ??
      (typeof prop.$ref === "string" ? prop.$ref.split("/").pop() : undefined);
    return typeof detail === "string" ? ["  " + key + " — " + detail] : [];
  });
  const text = [
    name + "(" + parameters.join(", ") + ")",
    typeof schema.description === "string" ? schema.description : "",
    ...notes,
  ]
    .filter(Boolean)
    .join("\n");
  return {
    names,
    properties,
    text,
    extra: Boolean(schema.additionalProperties),
    refs: collectChildRefs(schema),
  };
}

export function signatures(catalog: Catalog) {
  const components = new Map(
    Object.entries(catalog.components).map(([name, schema]) => [
      name,
      signature(name, schema, true),
    ]),
  );
  const functions = new Map(
    Object.entries(catalog.functions).map(([name, definition]) => {
      const args = fields(fields(definition.properties).args);
      return [
        name,
        signature(name, { ...args, description: definition.description }),
      ];
    }),
  );
  return { components, functions };
}

export type Signatures = ReturnType<typeof signatures>;
