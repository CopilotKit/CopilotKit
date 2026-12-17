import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isA2UIBasicFunction } from "@copilotkit/shared";
import type {
  GenerativeUIFunctionManifest,
  GenerativeUIManifest,
} from "@copilotkit/shared";
import { biUI, createGenerativeUI, standardUI } from "./engine";
import type { GenerativeUI } from "./engine";

/**
 * Where the catalog of a run comes from: the standard catalog, the
 * business-intelligence catalog (the standard one plus the BI components),
 * or a catalog manifest in a JSON file. It crosses into the render worker,
 * so it holds data only.
 */
export type CatalogSource =
  | { kind: "standard" }
  | { kind: "bi" }
  | { kind: "manifest"; file: string; manifest: GenerativeUIManifest };

/** The catalog of a run: its id, where it came from, and the UI built from it. */
export interface EvalCatalog {
  id: string;
  source: CatalogSource;
  ui: GenerativeUI;
}

/** The standard catalog, which every run used before catalogs became an input. */
export const STANDARD_SOURCE: CatalogSource = { kind: "standard" };

/** The business-intelligence catalog: `biUI`, rendered with its real components. */
export const BI_SOURCE: CatalogSource = { kind: "bi" };

/** True for the standard catalog. */
export const isStandard = (catalog: Pick<EvalCatalog, "source">) =>
  catalog.source.kind === "standard";

/** A React component, as a manifest catalog gets it. */
export type PlaceholderComponent = (props: Record<string, unknown>) => unknown;

/**
 * The rendered children in the props of a stand-in component, at any
 * depth: a child reference inside an object (`tabs: [{ title, child }]`)
 * arrives as an element there too. An element is not searched further.
 */
export function childElements(
  value: unknown,
  isElement: (value: unknown) => boolean,
  into: unknown[] = [],
): unknown[] {
  if (isElement(value)) into.push(value);
  else if (Array.isArray(value)) {
    for (const item of value) childElements(item, isElement, into);
  } else if (isRecord(value)) {
    for (const item of Object.values(value))
      childElements(item, isElement, into);
  }
  return into;
}

/** A component that the main process never renders: it only names the component. */
const renderNothing: PlaceholderComponent = () => null;

/**
 * A Standard Schema of a JSON Schema from a manifest. It gives the JSON
 * Schema back as is and accepts every value: a manifest has no validator,
 * and `validateOperation` already checks the prop names, the required
 * props and the child references against the manifest.
 */
function jsonSchemaProps(schema: Record<string, unknown>) {
  return {
    "~standard": {
      version: 1 as const,
      vendor: "genui-eval-manifest",
      validate: (value: unknown) => ({
        value: value as Record<string, unknown>,
      }),
      jsonSchema: {
        input: () => schema,
        output: () => schema,
      },
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Checks that a parsed JSON value is a catalog manifest, enough for the
 * harness to use it. Accepts the manifest itself or `{ manifest }`, the
 * form that Compose's `toComposeCatalog` gives.
 */
export function parseManifest(
  json: unknown,
  file = "catalog",
): GenerativeUIManifest {
  const value =
    isRecord(json) && isRecord(json.manifest) ? json.manifest : json;
  if (!isRecord(value)) throw new Error(`${file}: not a JSON object`);
  if (typeof value.catalogId !== "string" || value.catalogId === "") {
    throw new Error(`${file}: catalogId must be a non-empty string`);
  }
  if (
    !isRecord(value.components) ||
    Object.keys(value.components).length === 0
  ) {
    throw new Error(`${file}: components must name at least one component`);
  }
  for (const [name, entry] of Object.entries(value.components)) {
    if (!isRecord(entry) || !isRecord(entry.props)) {
      throw new Error(`${file}: component "${name}" has no props JSON Schema`);
    }
  }
  if (value.functions !== undefined && !isRecord(value.functions)) {
    throw new Error(`${file}: functions must be an object`);
  }
  return value as unknown as GenerativeUIManifest;
}

/** Reads a catalog manifest from a JSON file. */
export function readManifestFile(file: string): GenerativeUIManifest {
  const path = resolve(file);
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`${file}: ${(error as Error).message}`, { cause: error });
  }
  return parseManifest(json, file);
}

/**
 * Builds a `GenerativeUI` from a catalog manifest, so the harness can
 * build the client's envelope and the renderer can render the surfaces of
 * a catalog it has no code for. Each component is `componentFor(name)`:
 * by default one that renders nothing; the render worker passes one that
 * renders its children, so the reachable components still render.
 *
 * Built-in functions (`required`, `formatDate`, …) come with every UI, so
 * only the catalog's own functions are declared.
 */
export function uiFromManifest(
  manifest: GenerativeUIManifest,
  componentFor: (name: string) => PlaceholderComponent = () => renderNothing,
): GenerativeUI {
  const components = Object.fromEntries(
    Object.entries(manifest.components).map(([name, entry]) => [
      name,
      {
        component: componentFor(name),
        ...(entry.description ? { description: entry.description } : {}),
        ...(entry.parameterOrder
          ? { parameterOrder: entry.parameterOrder }
          : {}),
        props: jsonSchemaProps(entry.props as Record<string, unknown>),
        ...(entry.events
          ? {
              events: Object.fromEntries(
                Object.entries(entry.events).map(([event, definition]) => [
                  event,
                  {
                    ...(definition.description
                      ? { description: definition.description }
                      : {}),
                    parameters: jsonSchemaProps(
                      definition.parameters as Record<string, unknown>,
                    ),
                  },
                ]),
              ),
            }
          : {}),
        ...(entry.slots ? { slots: entry.slots } : {}),
      },
    ]),
  );
  const functions = Object.fromEntries(
    Object.entries(manifest.functions ?? {})
      .filter(([name]) => !isA2UIBasicFunction(name))
      .map(([name, fn]) => [
        name,
        {
          ...(fn.description ? { description: fn.description } : {}),
          parameters: jsonSchemaProps(fn.parameters as Record<string, unknown>),
          ...(fn.allowedCallers ? { allowedCallers: fn.allowedCallers } : {}),
          ...(fn.requiresUserActivation
            ? { requiresUserActivation: fn.requiresUserActivation }
            : {}),
          ...(fn.returnType ? { returnType: fn.returnType } : {}),
        },
      ]),
  );
  const build = createGenerativeUI as (config: unknown) => GenerativeUI;
  return build({ id: manifest.catalogId, functions, components });
}

/**
 * The source of a `--catalog` value: "standard" (or nothing) for the
 * standard catalog, "bi" for the business-intelligence catalog, else the
 * path of a catalog manifest JSON file.
 */
export function catalogSource(ref?: string): CatalogSource {
  if (ref === undefined || ref === "standard") return STANDARD_SOURCE;
  if (ref === "bi") return BI_SOURCE;
  return {
    kind: "manifest",
    file: resolve(ref),
    manifest: readManifestFile(ref),
  };
}

/** The UI of a source, with `componentFor(name)` for each component of a manifest. */
export function uiOf(
  source: CatalogSource,
  componentFor?: (name: string) => PlaceholderComponent,
): GenerativeUI {
  if (source.kind === "standard") return standardUI;
  if (source.kind === "bi") return biUI;
  return uiFromManifest(source.manifest, componentFor);
}

/**
 * The app functions the client of a catalog exposes. A manifest lists the
 * functions its app mounted, so they are exposed as the manifest declares
 * them. The standard and BI catalogs mount none here.
 */
export function appFunctions(
  catalog: EvalCatalog,
): Record<string, GenerativeUIFunctionManifest> {
  if (catalog.source.kind !== "manifest") return {};
  return Object.fromEntries(
    Object.entries(catalog.source.manifest.functions ?? {}).filter(([name]) =>
      catalog.ui.functions.has(name),
    ),
  );
}

/** The catalog of a source. */
export function loadCatalog(
  source: CatalogSource = STANDARD_SOURCE,
): EvalCatalog {
  const ui = uiOf(source);
  return { id: ui.id, source, ui };
}
