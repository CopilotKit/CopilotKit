import type { Edit, SgNode } from "codemod:ast-grep";
import type TSX from "codemod:ast-grep/langs/tsx";
import {
  applyEdits,
  argumentNodes,
  indentOf,
  keyOf,
  removeEntry,
  removeSpecifier,
  valueOf,
} from "./ast-helpers.ts";
import type { Node } from "./ast-helpers.ts";
import { byteIndex, charIndex } from "./offsets.ts";

/**
 * Moves the 1.x A2UI client (the `a2ui` provider option and
 * `@copilotkit/a2ui-renderer`) to the A2UI renderer of 2.0
 * (`generativeUI.renderer` with `@copilotkit/a2ui`), and moves the runtime
 * `a2ui` option under `generativeUI`. See `migrateA2UI`.
 */

const TODO = "TODO(copilotkit-2.0):";
const GUIDE =
  "https://docs.copilotkit.ai/migrate/generative-ui-2.0#keep-rendering-a2ui";
/** The runtime notes keep pointing at the v0.9 agent guide. */
const RUNTIME_GUIDE =
  "https://docs.copilotkit.ai/generative-ui/components/from-a2ui";

const A2UI_RENDERER = "@copilotkit/a2ui-renderer";
const ANGULAR_A2UI = "@copilotkit/angular/a2ui";
const A2UI_REACT = "@copilotkit/a2ui/react-catalog";
const A2UI_DOM = "@copilotkit/a2ui/dom";
const ANGULAR_GENERATIVE_UI = "@copilotkit/angular/generative-ui";

const RENDERER_CALL =
  "generativeUI={{ renderer: a2uiRenderer({ catalog, theme }) }}";

const PROVIDER_NOTE = `The \`a2ui\` option is deprecated in 2.0. Pass its catalog and theme to the A2UI renderer: \`${RENDERER_CALL}\`, with \`a2uiRenderer\` from "${A2UI_DOM}". If the provider already has \`generativeUI\`, add \`renderer\` to it. \`renderer\` does not go with \`ui\` or \`map\`, so keep one of them. Then delete \`a2ui\`. See ${GUIDE}`;
const PROVIDER_OPTIONS_NOTE = `These \`a2ui\` options have no 2.0 equivalent: actions go to the agent (\`onAction\`), and \`loadingComponent\`, \`recovery\` and \`includeSchema\` are gone (the renderer always sends its catalog). Delete them, then delete \`a2ui\`. See ${GUIDE}`;
const ANGULAR_PROVIDER_NOTE = `The \`a2ui\` option is deprecated in 2.0. Add \`provideGenerativeUI({ renderer: a2uiRenderer({ catalog, theme }) })\` next to \`provideCopilotKit\`, with \`provideGenerativeUI\` from "${ANGULAR_GENERATIVE_UI}" and \`a2uiRenderer\` from "${A2UI_DOM}", and delete \`a2ui\`. See ${GUIDE}`;
const ANGULAR_CATALOG_NOTE = `Angular custom A2UI components are not supported yet in 2.0. \`a2uiRenderer\` draws the basic A2UI components. Take this catalog out of \`a2uiRenderer({ catalog })\` until custom components are supported. See ${GUIDE}`;
const VUE_CATALOG_NOTE = `Vue custom A2UI components are not supported yet in 2.0. \`a2uiRenderer\` draws the basic A2UI components. Take a Vue catalog out of \`a2uiRenderer({ catalog })\` until custom components are supported. See ${GUIDE}`;
const ANGULAR_PACKAGE_NOTE = `\`${ANGULAR_A2UI}\` was removed in 2.0. \`provideGenerativeUI({ renderer: a2uiRenderer() })\` draws the basic A2UI components, and Angular custom A2UI components are not supported yet. Delete this import when nothing needs it. See ${GUIDE}`;
const REACT_PACKAGE_NOTE = `\`${A2UI_RENDERER}\` was replaced by \`@copilotkit/a2ui\` in 2.0. \`createCatalog\` and the schema helpers are in "${A2UI_REACT}", and \`a2uiRenderer\` from "${A2UI_DOM}" draws the surfaces in the chat. Import those names from there, and delete the rest. See ${GUIDE}`;
const CHAT_RENDERER_NOTE = `The 1.x chat renderer (\`createA2UIMessageRenderer\`, its option and action types, \`A2UITheme\`, \`a2uiDefaultTheme\`) was removed in 2.0. Pass \`${RENDERER_CALL}\`, with \`a2uiRenderer\` from "${A2UI_DOM}", to the provider instead: the chat draws the A2UI surfaces itself. Delete the renderer and its \`renderActivityMessages\` entry. See ${GUIDE}`;
const ACTIVITY_NOTE = `2.0 sends A2UI surfaces as \`generative-ui-surface\` activities, with the A2UI 1.0 operations in \`content.operations\` (not \`a2ui_operations\`), and \`generativeUI.renderer\` draws them. When the runtime has generative UI on, \`a2ui-surface\` activities no longer reach the client, so this code never runs. See ${GUIDE}`;
const A2UI_PACKAGES_NOTE = `CopilotKit 2.0 draws A2UI with \`@copilotkit/a2ui\` and does not use the \`@a2ui/*\` renderers or their themes. Delete this import if it served the 1.x client, and pass colors as \`theme\` to \`a2uiRenderer\`. See ${GUIDE}`;
const MIDDLEWARE_NOTE = `2.0's runtime runs the A2UI middleware itself for \`generativeUI: { a2uiVersion: "0.9" }\`. Delete this one, or the agent gets two, and move its options (\`injectA2UITool\`, ...) to \`generativeUI\`. See ${RUNTIME_GUIDE}#keep-a-v09-agent`;
const RUNTIME_NOTE = `The runtime \`a2ui\` option moved to \`generativeUI: { a2uiVersion: "0.9", ...options }\` in 2.0. The codemod could not move this one: its value is not an object literal, its \`enabled\` is not \`true\` or \`false\`, or \`generativeUI\` already sets one of its keys. Move it by hand, or delete it if it was off. See ${RUNTIME_GUIDE}#before-and-after`;

/**
 * The names of `@copilotkit/a2ui-renderer` that `@copilotkit/a2ui/react-catalog`
 * exports with the same API. Their imports move there.
 */
const KEPT_NAMES = new Set([
  "createCatalog",
  "CatalogDefinitions",
  "CatalogRenderers",
  "CatalogComponentDefinition",
  "RendererProps",
  "ComponentRenderer",
  "PropsOf",
  "DynamicStringSchema",
  "DynamicNumberSchema",
  "DynamicBooleanSchema",
  "DynamicStringListSchema",
  "DataBindingSchema",
  "DynamicStringSchemaV1",
  "DynamicNumberSchemaV1",
  "DynamicBooleanSchemaV1",
  "DynamicStringListSchemaV1",
  "DataBindingSchemaV1",
  "ChildListSchemaV1",
  "ActionSchemaV1",
]);

const STYLE_ADVICE = `\`a2uiRenderer\` from "${A2UI_DOM}" adds its own styles. Pass colors as \`theme\`, with \`--a2ui-*\` CSS variables, to \`a2uiRenderer({ catalog, theme })\`. Then delete this code.`;
const CATALOG_ADVICE = `Use \`createCatalog(definitions, renderers, { catalogId, includeBasicCatalog })\` from "${A2UI_REACT}".`;
const BASIC_ADVICE = `\`a2uiRenderer()\` from "${A2UI_DOM}" draws the basic components, and \`createCatalog(..., { includeBasicCatalog: true })\` adds them to your catalog. Delete this code.`;
const SCHEMA_ADVICE = `"${A2UI_REACT}" has \`DynamicStringSchema\`, \`DynamicNumberSchema\`, \`DynamicBooleanSchema\`, \`DynamicStringListSchema\`, \`DataBindingSchema\`, their \`V1\` variants, \`ChildListSchemaV1\` and \`ActionSchemaV1\`. Use one of them, or write the schema with zod.`;
const SCHEMA_EXPORT_ADVICE =
  "The renderer sends its catalog with each run. Delete this code.";
const STATE_ADVICE = `A renderer from \`createCatalog\` gets resolved props with \`set<Prop>\` setters, and sends actions with \`dispatch\`. Pass \`onError\` to \`a2uiRenderer\` from "${A2UI_DOM}" to see errors.`;
const RENDER_ADVICE = `The chat draws A2UI surfaces with \`${RENDERER_CALL}\`, with \`a2uiRenderer\` from "${A2UI_DOM}". Delete the code that rendered them.`;

/** What to do instead of a name that `@copilotkit/a2ui/react-catalog` does not export. */
const ADVICE_GROUPS: [string, string[]][] = [
  [
    STYLE_ADVICE,
    [
      "viewerTheme",
      "defaultTheme",
      "litTheme",
      "injectStyles",
      "removeStyles",
      "Theme",
      "ThemeProvider",
      "useTheme",
      "useThemeOptional",
    ],
  ],
  [
    CATALOG_ADVICE,
    [
      "Catalog",
      "createA2UICatalog",
      "A2UIComponentDefinition",
      "A2UIComponentMap",
      "A2UIComponentProps",
      "ComponentLoader",
      "ComponentRegistration",
      "createReactComponent",
      "ReactComponentImplementation",
    ],
  ],
  [
    `Pass \`createCatalog\` from "${A2UI_REACT}" only the components you want. \`includeBasicCatalog: true\` adds the basic components.`,
    ["filterCatalog"],
  ],
  [
    BASIC_ADVICE,
    [
      "basicCatalog",
      "basicCatalogV1",
      "registerDefaultCatalog",
      "initializeDefaultCatalog",
    ],
  ],
  [
    SCHEMA_ADVICE,
    [
      "ChildListSchema",
      "ActionSchema",
      "CheckRuleSchemaV1",
      "CreateSurfaceMessageSchemaV1",
      "DynamicString",
      "DynamicNumber",
      "DynamicBoolean",
      "DynamicStringList",
      "DataBinding",
    ],
  ],
  [
    SCHEMA_EXPORT_ADVICE,
    [
      "extractSchema",
      "extractA2UISchema",
      "A2UI_SCHEMA_CONTEXT_DESCRIPTION",
      "buildCatalogContextValue",
      "extractCatalogComponentSchemas",
    ],
  ],
  [
    STATE_ADVICE,
    [
      "useA2UI",
      "useA2UIContext",
      "useA2UIState",
      "useA2UIActions",
      "useA2UIError",
      "useA2UIStore",
      "useA2UIStoreSelector",
    ],
  ],
];
const DROPPED_ADVICE = new Map(
  ADVICE_GROUPS.flatMap(([advice, names]) =>
    names.map((name) => [name, advice] as const),
  ),
);

/** One TODO note for the dropped `names` that share an advice. */
function droppedNote(names: string[], advice: string) {
  const quoted = names.map((name) => `\`${name}\``);
  const list =
    quoted.length === 1
      ? quoted[0]
      : `${quoted.slice(0, -1).join(", ")} and ${quoted.at(-1)}`;
  const verb = quoted.length === 1 ? "was" : "were";
  return `${list} ${verb} removed with \`${A2UI_RENDERER}\` in 2.0. ${advice} See ${GUIDE}`;
}

/** The client providers that took `a2ui`, by package. */
const PROVIDER_SOURCES = [
  "@copilotkit/react-core",
  "@copilotkit/react-core/v2",
];
const VUE_SOURCES = ["@copilotkit/vue", "@copilotkit/vue/v2"];
const PROVIDER_NAMES = ["CopilotKitProvider", "CopilotKit"];
/** The basic 1.x catalogs: `a2uiRenderer()` draws them without a catalog. */
const BASIC_CATALOGS: [string[], string][] = [
  [[A2UI_RENDERER], "basicCatalog"],
  [[ANGULAR_A2UI], "basicCatalog"],
  [VUE_SOURCES, "vueBasicCatalog"],
];
/** The 1.x Vue APIs that built custom A2UI components. */
const VUE_CATALOG_APIS = [
  "createVueComponent",
  "createBinderlessVueComponent",
  "VueComponentImplementation",
  "VueA2uiComponentProps",
];
/** The `a2ui` options that `a2uiRenderer` takes. */
const RENDERER_OPTIONS = new Set(["catalog", "theme"]);
const RUNTIME_SOURCES = ["@copilotkit/runtime", "@copilotkit/runtime/v2"];
const RUNTIME_CLASSES = [
  "CopilotRuntime",
  "CopilotSseRuntime",
  "CopilotIntelligenceRuntime",
  "CopilotKitRuntime",
  "CopilotKitSseRuntime",
  "CopilotKitIntelligenceRuntime",
];
const ZOD_SOURCES = new Set(["zod", "zod/v4", "zod-v3"]);

/**
 * Migrates the 1.x A2UI client to the A2UI renderer of 2.0:
 *
 * - imports of `createCatalog`, its types and the schema helpers move from
 *   `@copilotkit/a2ui-renderer` to `@copilotkit/a2ui/react-catalog`; the other names
 *   go, with a TODO where they were used;
 * - the `a2ui` provider prop becomes `generativeUI={{ renderer:
 *   a2uiRenderer({ catalog, theme }) }}`, merged into an existing
 *   `generativeUI`; Angular gets `provideGenerativeUI({ renderer })`;
 * - Angular and Vue custom catalogs get a TODO;
 * - `zod-v3` becomes `zod`, and a one-argument `z.record` gets its key;
 * - the runtime `a2ui` option moves to `generativeUI: { a2uiVersion: "0.9" }`.
 *
 * `reparse` parses the source after each step. Returns `null` when the file
 * does not change.
 */
export function migrateA2UI(
  rootNode: Node,
  reparse: (text: string) => Node,
): string | null {
  // A file that names A2UI, or that has a v0.9 binding or template shape.
  if (!/a2ui|\bpath\s*:|componentId/i.test(rootNode.text())) return null;
  const z = zodName(rootNode);
  const state: State = {
    imports: new Map(),
    changed: false,
    // Decided on the original file: the import step removes the imports it looks for.
    v09Schemas: z !== undefined && isV09SchemaFile(rootNode, z),
  };
  let current = rootNode;
  for (const step of [
    zodImportEdits,
    zodRecordEdits,
    configEdits,
    rendererImportEdits,
  ]) {
    const edits = step(current, state);
    if (edits.length === 0) continue;
    state.changed = true;
    current = reparse(current.commitEdits(edits));
  }
  if (state.changed) {
    const edits = importEdits(current, state);
    if (edits.length > 0) current = reparse(current.commitEdits(edits));
  }
  const todos = [...packageEdits(current), ...leftoverEdits(current)];
  if (todos.length > 0) return current.commitEdits(todos);
  return state.changed ? current.text() : null;
}

/** A TODO above each import or re-export of a removed 1.x package that is left. */
function packageEdits(rootNode: Node): Edit[] {
  const source = rootNode.text();
  const edits: Edit[] = [];
  const statements = rootNode.findAll({
    rule: {
      any: [
        { kind: "import_statement" },
        { kind: "export_statement", has: { field: "source", kind: "string" } },
      ],
    },
  });
  for (const statement of statements) {
    const from = statement.field("source")?.text().slice(1, -1);
    const note =
      from === ANGULAR_A2UI
        ? ANGULAR_PACKAGE_NOTE
        : from === A2UI_RENDERER
          ? REACT_PACKAGE_NOTE
          : undefined;
    if (note === undefined) continue;
    const todo = todoAbove(statement, source, [note]);
    if (todo) edits.push(todo);
  }
  return edits;
}

/** The A2UI exports of the 1.x \`react-core/v2\` entry that 2.0 removed. */
const REMOVED_CHAT_RENDERER = new Set([
  "createA2UIMessageRenderer",
  "A2UIMessageRendererOptions",
  "A2UIUserAction",
  "A2UIActionInterceptor",
  "A2UIRecoveryRendererOptions",
  "A2UITheme",
  "a2uiDefaultTheme",
]);

/**
 * TODOs for 1.x code that the other steps do not convert: the removed chat
 * renderer, readers of the \`a2ui-surface\` activity, an app's own
 * \`A2UIMiddleware\`, \`@a2ui/*\` renderer imports, and Angular and Vue
 * custom catalogs. Only in files that use CopilotKit.
 */
function leftoverEdits(rootNode: Node): Edit[] {
  const imported = importsOf(rootNode);
  if (!imported.some((entry) => entry.source.startsWith("@copilotkit/")))
    return [];
  const source = rootNode.text();
  const edits: Edit[] = [];
  const done = new Set<number>();
  const add = (node: Node, note: string) => {
    const start = node.range().start.index;
    if (done.has(start)) return;
    done.add(start);
    const todo = todoAbove(node, source, [note]);
    if (todo) edits.push(todo);
  };
  for (const entry of imported) {
    const isChatRenderer =
      REMOVED_CHAT_RENDERER.has(entry.name) &&
      PROVIDER_SOURCES.includes(entry.source);
    const isVueCatalog =
      VUE_CATALOG_APIS.includes(entry.name) &&
      VUE_SOURCES.includes(entry.source);
    if (isChatRenderer) add(entry.statement, CHAT_RENDERER_NOTE);
    else if (isVueCatalog) add(entry.statement, VUE_CATALOG_NOTE);
    else if (entry.source.startsWith("@a2ui/"))
      add(entry.statement, A2UI_PACKAGES_NOTE);
  }
  const statements = rootNode.findAll({ rule: { kind: "import_statement" } });
  for (const statement of statements) {
    const from = statement.field("source")?.text().slice(1, -1) ?? "";
    // A namespace or default import of an @a2ui package has no specifier.
    if (from.startsWith("@a2ui/")) add(statement, A2UI_PACKAGES_NOTE);
  }
  const surfaceTypes = rootNode.findAll({
    rule: { kind: "string", regex: "^[\"'`]a2ui-surface[\"'`]$" },
  });
  for (const literal of surfaceTypes)
    add(enclosingStatement(literal), ACTIVITY_NOTE);
  const middlewares = localsOf(
    rootNode,
    ["@ag-ui/a2ui-middleware"],
    ["A2UIMiddleware"],
  );
  for (const local of middlewares.keys()) {
    const constructions = rootNode.findAll({
      rule: {
        kind: "new_expression",
        has: { field: "constructor", regex: `^${local}$` },
      },
    });
    for (const construction of constructions)
      add(enclosingStatement(construction), MIDDLEWARE_NOTE);
  }
  const angularCatalogs = localsOf(
    rootNode,
    [ANGULAR_A2UI],
    ["createAngularCatalog"],
  );
  for (const local of angularCatalogs.keys()) {
    const calls = rootNode.findAll({
      rule: {
        kind: "call_expression",
        has: { field: "function", regex: `^${local}$` },
      },
    });
    for (const call of calls)
      add(enclosingStatement(call), ANGULAR_CATALOG_NOTE);
  }
  return edits;
}

interface State {
  /** Imports to add: names by source. */
  imports: Map<string, Set<string>>;
  changed: boolean;
  /** Whether the file has v0.9 prop schemas (see `isV09SchemaFile`). */
  v09Schemas: boolean;
}

function need(state: State, source: string, name: string) {
  const names = state.imports.get(source) ?? new Set<string>();
  names.add(name);
  state.imports.set(source, names);
}

// ---- Imports ----

interface ImportedName {
  local: string;
  name: string;
  source: string;
  specifier: Node;
  statement: Node;
}

function importsOf(rootNode: Node): ImportedName[] {
  const result: ImportedName[] = [];
  for (const statement of rootNode.findAll({
    rule: { kind: "import_statement" },
  })) {
    const source = statement.field("source")?.text().slice(1, -1);
    if (source === undefined) continue;
    for (const specifier of statement.findAll({
      rule: { kind: "import_specifier" },
    })) {
      const name = specifier.field("name")?.text();
      if (name === undefined) continue;
      const local = specifier.field("alias")?.text() ?? name;
      result.push({ local, name, source, specifier, statement });
    }
  }
  return result;
}

/** Local names imported from one of `sources`, by their exported name. */
function localsOf(
  rootNode: Node,
  sources: readonly string[],
  names: readonly string[],
): Map<string, string> {
  const locals = new Map<string, string>();
  for (const imported of importsOf(rootNode)) {
    if (sources.includes(imported.source) && names.includes(imported.name))
      locals.set(imported.local, imported.name);
  }
  return locals;
}

/** The name `zod` is bound to, if the file imports it. */
function zodName(rootNode: Node): string | undefined {
  for (const statement of rootNode.findAll({
    rule: { kind: "import_statement" },
  })) {
    const source = statement.field("source")?.text().slice(1, -1);
    if (source === undefined || !ZOD_SOURCES.has(source)) continue;
    if (/^import\s+type\b/.test(statement.text())) continue;
    const namespace = statement.find({ rule: { kind: "namespace_import" } });
    if (namespace)
      return namespace.find({ rule: { kind: "identifier" } })?.text();
    const clause = statement.find({ rule: { kind: "import_clause" } });
    const fallback = clause
      ?.children()
      .find((child) => child.kind() === "identifier");
    if (fallback) return fallback.text();
    for (const specifier of statement.findAll({
      rule: { kind: "import_specifier" },
    })) {
      if (specifier.field("name")?.text() === "z")
        return (specifier.field("alias") ?? specifier.field("name"))?.text();
    }
  }
  return undefined;
}

/** References to `name` outside import statements. */
function references(rootNode: Node, name: string): Node[] {
  return rootNode.findAll({
    rule: {
      any: [
        { kind: "identifier" },
        { kind: "type_identifier" },
        { kind: "shorthand_property_identifier" },
      ],
      regex: `^${name.replace(/\$/g, "\\$")}$`,
      not: { inside: { kind: "import_statement", stopBy: "end" } },
    },
  });
}

/**
 * Adds the imports the other steps need, and deletes the imports of
 * `@copilotkit/angular/a2ui` and `vueBasicCatalog` that nothing uses any more.
 */

function importEdits(rootNode: Node, state: State): Edit[] {
  const source = rootNode.text();
  const edits: Edit[] = [];
  const imported = importsOf(rootNode);
  const statements = rootNode.findAll({ rule: { kind: "import_statement" } });

  /** Start offsets of the specifiers to delete. */
  const removed = new Set<number>();
  const at = (node: Node) => node.range().start.index;
  const removable = (entry: ImportedName) =>
    entry.source === ANGULAR_A2UI ||
    (entry.name === "vueBasicCatalog" && VUE_SOURCES.includes(entry.source));
  for (const entry of imported) {
    if (!removable(entry)) continue;
    if (references(rootNode, entry.local).length > 0) continue;
    removed.add(at(entry.specifier));
  }
  /** Import statements that lose every specifier. */
  const deleted: Node[] = [];
  for (const statement of statements) {
    const specifiers = statement.findAll({
      rule: { kind: "import_specifier" },
    });
    const gone = specifiers.filter((specifier) => removed.has(at(specifier)));
    if (gone.length === 0) continue;
    const clause = statement.find({ rule: { kind: "import_clause" } });
    const onlyNamed = clause
      ?.children()
      .every((child) => child.kind() === "named_imports");
    if (onlyNamed && gone.length === specifiers.length) {
      deleted.push(statement);
    } else {
      for (const specifier of gone)
        edits.push(dropSpecifier(specifier, source));
    }
  }

  const added: string[] = [];
  for (const [from, names] of state.imports) {
    const missing = [...names].filter(
      (name) =>
        !imported.some(
          (entry) =>
            entry.source === from &&
            entry.name === name &&
            !removed.has(at(entry.specifier)),
        ),
    );
    if (missing.length === 0) continue;
    const target = statements.find((statement) => {
      if (statement.field("source")?.text().slice(1, -1) !== from) return false;
      if (/^import\s+type\b/.test(statement.text())) return false;
      const clause = statement.find({ rule: { kind: "import_clause" } });
      return (
        clause?.children().every((child) => child.kind() === "named_imports") ??
        false
      );
    });
    const list = target?.find({ rule: { kind: "named_imports" } });
    const last = list
      ?.findAll({ rule: { kind: "import_specifier" } })
      .filter((specifier) => !removed.has(at(specifier)))
      .at(-1);
    if (target && last) {
      const multiline = list!.text().includes("\n");
      const indent = indentOf(last, source);
      const text = missing
        .map((name) => (multiline ? `,\n${indent}${name}` : `, ${name}`))
        .join("");
      const end = last.range().end.index;
      edits.push({ startPos: end, endPos: end, insertedText: text });
      continue;
    }
    added.push(`import { ${missing.join(", ")} } from "${from}";`);
  }
  const lastImport = statements.at(-1);
  // The new imports take the place of the last deleted import, or go after
  // the last import, so they never touch the edit of a deleted one.
  const replaced =
    added.length > 0 &&
    lastImport !== undefined &&
    deleted.some((statement) => at(statement) === at(lastImport))
      ? lastImport
      : undefined;
  for (const statement of deleted) {
    if (statement === replaced) continue;
    edits.push(deleteLines(statement, source));
  }
  if (added.length === 0) return edits;
  if (replaced) {
    edits.push(replaced.replace(added.join("\n")));
    return edits;
  }
  if (lastImport) {
    const end = lastImport.range().end.index;
    edits.push({
      startPos: end,
      endPos: end,
      insertedText: `\n${added.join("\n")}`,
    });
    return edits;
  }
  // No import yet: after the directives ("use client"), else at the top.
  const first = rootNode
    .children()
    .find(
      (child) =>
        child.kind() !== "comment" &&
        !(
          child.kind() === "expression_statement" &&
          child.child(0)?.kind() === "string"
        ),
    );
  const directive = rootNode
    .children()
    .filter(
      (child) =>
        child.kind() === "expression_statement" &&
        child.child(0)?.kind() === "string",
    )
    .at(-1);
  if (directive) {
    const end = directive.range().end.index;
    edits.push({
      startPos: end,
      endPos: end,
      insertedText: `\n${added.join("\n")}`,
    });
  } else {
    const start = first?.range().start.index ?? 0;
    edits.push({
      startPos: start,
      endPos: start,
      insertedText: `${added.join("\n")}\n\n`,
    });
  }
  return edits;
}

// ---- Text helpers ----

/**
 * Deletes an import specifier. Unlike `removeSpecifier`, the last specifier
 * on a line takes the comma before it: `{ a, b }` without `b` is `{ a }`.
 */
function dropSpecifier(specifier: Node, source: string): Edit {
  const startChar = charIndex(source, specifier.range().start.index);
  const endChar = charIndex(source, specifier.range().end.index);
  const lineStart = source.lastIndexOf("\n", startChar - 1) + 1;
  const inline = source.slice(lineStart, startChar).trim() !== "";
  const hasCommaAfter = /^\s*,/.test(source.slice(endChar));
  const before = /,\s*$/.exec(source.slice(0, startChar));
  if (inline && !hasCommaAfter && before) {
    return {
      startPos: byteIndex(source, startChar - before[0].length),
      endPos: specifier.range().end.index,
      insertedText: "",
    };
  }
  if (inline && hasCommaAfter) {
    const after = /^\s*,[ \t]*/.exec(source.slice(endChar))!;
    return {
      startPos: specifier.range().start.index,
      endPos: byteIndex(source, endChar + after[0].length),
      insertedText: "",
    };
  }
  return removeSpecifier(specifier, source);
}

/** Deletes `node` with its indentation and the line break after it. */
function deleteLines(node: Node, source: string): Edit {
  let start = charIndex(source, node.range().start.index);
  let end = charIndex(source, node.range().end.index);
  while (start > 0 && /[ \t]/.test(source[start - 1]!)) start--;
  if (source[end] === "\n") end++;
  // Do not leave two blank lines where the node was.
  if (
    source[end] === "\n" &&
    (start === 0 || source.slice(0, start).endsWith("\n\n"))
  )
    end++;
  return {
    startPos: byteIndex(source, start),
    endPos: byteIndex(source, end),
    insertedText: "",
  };
}

/** Deletes a JSX attribute with the whitespace before it. */
function deleteAttribute(attribute: Node, source: string): Edit {
  const startChar = charIndex(source, attribute.range().start.index);
  const endChar = charIndex(source, attribute.range().end.index);
  const lineStart = source.lastIndexOf("\n", startChar - 1) + 1;
  const ownLine =
    source.slice(lineStart, startChar).trim() === "" &&
    /^[ \t]*\n/.test(source.slice(endChar));
  if (ownLine) return deleteLines(attribute, source);
  let start = startChar;
  while (start > 0 && /\s/.test(source[start - 1]!)) start--;
  return {
    startPos: byteIndex(source, start),
    endPos: attribute.range().end.index,
    insertedText: "",
  };
}

/** `text` with each line after the first moved from `from` to `to`. */
function reindent(text: string, from: string, to: string) {
  if (from === to) return text;
  return text
    .split("\n")
    .map((line, index) =>
      index > 0 && line.startsWith(from) ? to + line.slice(from.length) : line,
    )
    .join("\n");
}

/** Whether the lines right above `node` are comments that include `line`. */
function hasCommentAbove(node: Node, source: string, line: string) {
  const start = charIndex(source, node.range().start.index);
  const lines = source.slice(0, start).split("\n");
  lines.pop();
  for (let i = lines.length - 1; i >= 0; i--) {
    const text = lines[i]!.trim();
    if (!text.startsWith("//") && !text.startsWith("/*")) return false;
    if (text === line) return true;
  }
  return false;
}

/**
 * `// TODO` lines above `node`, one for each note it does not have yet. A
 * node with code before it on its line gets a `/* TODO *\/` comment right
 * before it instead.
 */
function todoAbove(node: Node, source: string, notes: string[]): Edit | null {
  const startChar = charIndex(source, node.range().start.index);
  const lineStart = source.lastIndexOf("\n", startChar - 1) + 1;
  if (source.slice(lineStart, startChar).trim() !== "")
    return todoBefore(node, source, notes.join(" "));
  const lines = notes
    .map((note) => `// ${TODO} ${note}`)
    .filter((line) => !hasCommentAbove(node, source, line));
  if (lines.length === 0) return null;
  const start = node.range().start.index;
  const indent = indentOf(node, source);
  return {
    startPos: start,
    endPos: start,
    insertedText: lines.map((line) => `${line}\n${indent}`).join(""),
  };
}

/** A `/* TODO *\/` comment right before `node`, on the same line. */
function todoBefore(node: Node, source: string, note: string): Edit | null {
  const comment = `/* ${TODO} ${note} */`;
  const start = node.range().start.index;
  if (source.slice(0, charIndex(source, start)).trimEnd().endsWith(comment))
    return null;
  return { startPos: start, endPos: start, insertedText: `${comment} ` };
}

/** The statement `node` is in: the ancestor whose parent holds statements. */
function enclosingStatement(node: Node) {
  let current: Node = node;
  for (;;) {
    const parent = current.parent();
    if (
      parent === null ||
      ["program", "statement_block", "class_body", "switch_case"].includes(
        parent.kind(),
      )
    )
      return current;
    current = parent;
  }
}

/** The entries of an object literal, or `null` when one has no static key. */
function entriesOf(object: Node): Node[] | null {
  const entries = object
    .children()
    .filter((child) => child.isNamed() && child.kind() !== "comment");
  for (const entry of entries) {
    if (
      entry.kind() === "pair" &&
      entry.field("key")?.kind() === "computed_property_name"
    )
      return null;
    if (
      entry.kind() !== "pair" &&
      entry.kind() !== "shorthand_property_identifier"
    )
      return null;
  }
  return entries;
}

function entryNamed(entries: Node[], name: string) {
  return entries.find((entry) => keyOf(entry) === name);
}

/** The object literal under `as const`, `satisfies T` and parentheses. */
function unwrap(node: Node | null | undefined): Node | null {
  let current = node ?? null;
  while (
    current &&
    [
      "satisfies_expression",
      "as_expression",
      "parenthesized_expression",
    ].includes(current.kind())
  ) {
    current = current.child(
      current.kind() === "parenthesized_expression" ? 1 : 0,
    );
  }
  return current;
}

// ---- @copilotkit/a2ui-renderer imports ----

/**
 * Imports from `@copilotkit/a2ui-renderer` keep the names that
 * `@copilotkit/a2ui/react-catalog` exports and move there. The other names go, with
 * a TODO above each statement that used one. A re-export moves when it has
 * only kept names; `packageEdits` marks the rest.
 */
function rendererImportEdits(rootNode: Node): Edit[] {
  const source = rootNode.text();
  const edits: Edit[] = [];
  /** Dropped names by advice, by the start of the statement that uses them. */
  const todos = new Map<
    number,
    { statement: Node; names: Map<string, string[]> }
  >();
  const statements = rootNode.findAll({
    rule: {
      any: [
        { kind: "import_statement" },
        { kind: "export_statement", has: { field: "source", kind: "string" } },
      ],
    },
  });
  for (const statement of statements) {
    const sourceNode = statement.field("source");
    if (sourceNode?.text().slice(1, -1) !== A2UI_RENDERER) continue;
    const quote = sourceNode.text()[0];
    const moved = `${quote}${A2UI_REACT}${quote}`;
    if (statement.kind() === "export_statement") {
      const names = statement
        .findAll({ rule: { kind: "export_specifier" } })
        .map((specifier) => specifier.field("name")?.text() ?? "");
      const allKept =
        names.length > 0 && names.every((name) => KEPT_NAMES.has(name));
      if (allKept) edits.push(sourceNode.replace(moved));
      continue;
    }
    const clause = statement.find({ rule: { kind: "import_clause" } });
    const onlyNamed =
      clause?.children().every((child) => child.kind() === "named_imports") ??
      false;
    if (!onlyNamed) continue;
    const specifiers = statement.findAll({
      rule: { kind: "import_specifier" },
    });
    const kept = specifiers.filter((specifier) =>
      KEPT_NAMES.has(specifier.field("name")?.text() ?? ""),
    );
    const dropped = specifiers.filter((specifier) => !kept.includes(specifier));
    for (const specifier of dropped) {
      const name = specifier.field("name")?.text() ?? "";
      const local = specifier.field("alias")?.text() ?? name;
      const uses = references(rootNode, local);
      const advice = DROPPED_ADVICE.get(name) ?? RENDER_ADVICE;
      for (const use of uses) {
        const target = enclosingStatement(use);
        const at = target.range().start.index;
        const entry = todos.get(at) ?? { statement: target, names: new Map() };
        const sameAdvice = entry.names.get(advice) ?? [];
        if (!sameAdvice.includes(name)) sameAdvice.push(name);
        entry.names.set(advice, sameAdvice);
        todos.set(at, entry);
      }
    }
    if (kept.length === 0) {
      edits.push(deleteLines(statement, source));
      continue;
    }
    if (dropped.length === 0) {
      edits.push(sourceNode.replace(moved));
      continue;
    }
    const list = statement.find({ rule: { kind: "named_imports" } })!;
    const specifierList = list.text().includes("\n")
      ? `{\n${kept.map((specifier) => `${indentOf(specifier, source)}${specifier.text()},`).join("\n")}\n}`
      : `{ ${kept.map((specifier) => specifier.text()).join(", ")} }`;
    const isType = /^import\s+type\b/.test(statement.text());
    const semicolon = statement.text().endsWith(";") ? ";" : "";
    edits.push(
      statement.replace(
        `import ${isType ? "type " : ""}${specifierList} from ${moved}${semicolon}`,
      ),
    );
  }
  for (const { statement, names } of todos.values()) {
    const notes = [...names].map(([advice, dropped]) =>
      droppedNote(dropped, advice),
    );
    const todo = todoAbove(statement, source, notes);
    if (todo) edits.push(todo);
  }
  return edits;
}

// ---- zod ----

/** Whether the file imports a name from the 1.x A2UI client. */
function importsA2UIClient(rootNode: Node) {
  return importsOf(rootNode).some(
    (entry) => entry.source === A2UI_RENDERER || entry.source === ANGULAR_A2UI,
  );
}

/** `zod-v3` becomes `zod`, in files of the 1.x A2UI client. */
function zodImportEdits(rootNode: Node): Edit[] {
  if (!importsA2UIClient(rootNode)) return [];
  const edits: Edit[] = [];
  const statements = rootNode.findAll({ rule: { kind: "import_statement" } });
  for (const statement of statements) {
    const sourceNode = statement.field("source");
    if (sourceNode?.text().slice(1, -1) !== "zod-v3") continue;
    const quote = sourceNode.text()[0];
    edits.push(sourceNode.replace(`${quote}zod${quote}`));
  }
  return edits;
}

/** One-argument `z.record` in v0.9 schema files. */
function zodRecordEdits(rootNode: Node, state: State): Edit[] {
  const z = zodName(rootNode);
  if (z === undefined || !state.v09Schemas) return [];
  return recordEdits(rootNode, z);
}

/**
 * The callee of a call without whitespace: `z\n  .union` is `z.union`.
 * `undefined` for a node that is not a call.
 */
function calleeOf(node: Node | null | undefined): string | undefined {
  if (node?.kind() !== "call_expression") return undefined;
  return node.field("function")?.text().replace(/\s/g, "");
}

/**
 * A file of v0.9 prop schemas: it imports the 1.x client, or it uses a
 * shape that only the v0.9 binder read (a union with a `{ path }` binding,
 * or the `{ componentId, path }` template of a child list).
 */
function isV09SchemaFile(rootNode: Node, z: string) {
  if (importsA2UIClient(rootNode)) return true;
  return rootNode
    .findAll({ rule: { kind: "call_expression" } })
    .some((call) => isBindingUnion(call, z) || isTemplateObject(call, z));
}

/** `z.union([T, { path }])` or `T.or({ path })`: a v0.9 bound prop. */
function isBindingUnion(call: Node, z: string) {
  const callee = call.field("function");
  const args = argumentNodes(call);
  if (calleeOf(call) === `${z}.union` && args[0]?.kind() === "array") {
    return args[0]
      .children()
      .some((item) => item.isNamed() && isPathBinding(item, z));
  }
  return (
    callee?.kind() === "member_expression" &&
    callee.field("property")?.text() === "or" &&
    args.length === 1 &&
    isPathBinding(args[0]!, z)
  );
}

/** `z.object({ componentId: z.string(), path: z.string() })`: a v0.9 template. */
function isTemplateObject(node: Node, z: string) {
  const text = node.text().replace(/\s|,(?=\s*[})])/g, "");
  return (
    text === `${z}.object({componentId:${z}.string(),path:${z}.string()})` ||
    text === `${z}.object({path:${z}.string(),componentId:${z}.string()})`
  );
}

/** `{ path: z.string() }` as v0.9 wrote a data binding. */
function isPathBinding(node: Node, z: string) {
  return (
    node.text().replace(/\s|,(?=\s*[})])/g, "") ===
    `${z}.object({path:${z}.string()})`
  );
}

/**
 * `z.record(value)` with one argument is Zod 3. `createCatalog` reads the
 * schemas with Zod 4, which needs the key schema: `z.record(z.string(), value)`.
 */
function recordEdits(rootNode: Node, z: string): Edit[] {
  const edits: Edit[] = [];
  for (const call of rootNode.findAll({ rule: { kind: "call_expression" } })) {
    if (calleeOf(call) !== `${z}.record`) continue;
    const args = argumentNodes(call);
    if (args.length !== 1) continue;
    const start = args[0]!.range().start.index;
    edits.push({
      startPos: start,
      endPos: start,
      insertedText: `${z}.string(), `,
    });
  }
  return edits;
}

// ---- Provider and runtime options ----

function configEdits(rootNode: Node, state: State): Edit[] {
  const source = rootNode.text();
  const basics = new Set<string>();
  for (const [sources, name] of BASIC_CATALOGS) {
    for (const local of localsOf(rootNode, sources, [name]).keys())
      basics.add(local);
  }
  return [
    ...providerEdits(rootNode, source, basics, state),
    ...angularEdits(rootNode, source, basics, state),
    ...runtimeEdits(rootNode, source),
  ];
}

/**
 * The entries of an `a2ui` object that `a2uiRenderer` takes (`catalog`
 * without a basic catalog, `theme`), and the entries it does not take.
 */
function splitA2UIConfig(entries: Node[], basics: Set<string>) {
  const isOption = (entry: Node) => RENDERER_OPTIONS.has(keyOf(entry) ?? "");
  const isBasic = (entry: Node) =>
    keyOf(entry) === "catalog" && basics.has(valueOf(entry)?.text() ?? "");
  return {
    options: entries.filter((entry) => isOption(entry) && !isBasic(entry)),
    others: entries.filter((entry) => !isOption(entry)),
  };
}

/** `a2uiRenderer({ ... })` with `options`. */
function rendererCall(options: Node[]) {
  if (options.length === 0) return "a2uiRenderer()";
  return `a2uiRenderer({ ${options.map((entry) => entry.text()).join(", ")} })`;
}

function objectOf(entries: Node[]) {
  return `{ ${entries.map((entry) => entry.text()).join(", ")} }`;
}

/** The object literal of a JSX attribute `name={{ ... }}`, or `null`. */
function attributeObject(attribute: Node) {
  const value = attribute
    .children()
    .find((child) => child.kind() === "jsx_expression");
  const object = unwrap(
    value
      ?.children()
      .find((child) => child.isNamed() && child.kind() !== "comment"),
  );
  return object?.kind() === "object" ? object : null;
}

/** Inserts `text` as the first entry of the object literal `object`. */
function insertFirst(object: Node, text: string, source: string): Edit {
  const first = (entriesOf(object) ?? [])[0];
  if (first === undefined) return object.replace(`{ ${text} }`);
  const open = object.range().start.index + 1;
  const insertedText = object.text().includes("\n")
    ? `\n${indentOf(first, source)}${text},`
    : ` ${text},`;
  return { startPos: open, endPos: open, insertedText };
}

/**
 * `<CopilotKitProvider a2ui={{ catalog, theme }}>` to
 * `generativeUI={{ renderer: a2uiRenderer({ catalog, theme }) }}`, merged
 * into an existing `generativeUI`. Options that `a2uiRenderer` does not take
 * stay in `a2ui`, under a TODO, so the type check points at them and a
 * second run leaves them.
 */
function providerEdits(
  rootNode: Node,
  source: string,
  basics: Set<string>,
  state: State,
): Edit[] {
  const reactProviders = localsOf(rootNode, PROVIDER_SOURCES, PROVIDER_NAMES);
  const vueProviders = localsOf(rootNode, VUE_SOURCES, PROVIDER_NAMES);
  if (reactProviders.size === 0 && vueProviders.size === 0) return [];
  const edits: Edit[] = [];
  // JSX kinds exist only in the tsx grammar; this finds nothing in a .ts file.
  const elements = (rootNode as unknown as SgNode<TSX>).findAll({
    rule: {
      any: [
        { kind: "jsx_opening_element" },
        { kind: "jsx_self_closing_element" },
      ],
    },
  }) as unknown as Node[];
  for (const element of elements) {
    const name = element.field("name")?.text() ?? "";
    const isVue = vueProviders.has(name);
    if (!isVue && !reactProviders.has(name)) continue;
    const attributes = element
      .children()
      .filter((child) => child.kind() === "jsx_attribute");
    const attribute = attributes.find(
      (child) => child.child(0)?.text() === "a2ui",
    );
    if (!attribute) continue;
    const object = attributeObject(attribute);
    const entries = object ? entriesOf(object) : null;
    if (!entries) {
      const todo = todoBefore(attribute, source, PROVIDER_NOTE);
      if (todo) edits.push(todo);
      continue;
    }
    const { options, others } = splitA2UIConfig(entries, basics);
    const existing = attributes.find(
      (child) => child.child(0)?.text() === "generativeUI",
    );
    const target = existing ? attributeObject(existing) : null;
    const targetEntries = target ? entriesOf(target) : null;
    const targetKeys = (targetEntries ?? []).map((entry) => keyOf(entry));
    // A second run: the renderer is there, and `a2ui` keeps the other options.
    if (targetKeys.includes("renderer") && options.length === 0) {
      const done =
        others.length === 0
          ? deleteAttribute(attribute, source)
          : todoBefore(attribute, source, PROVIDER_OPTIONS_NOTE);
      if (done) edits.push(done);
      continue;
    }
    const cannotMerge =
      existing !== undefined &&
      (target === null ||
        targetEntries === null ||
        ["renderer", "ui", "map"].some((key) => targetKeys.includes(key)));
    if (cannotMerge) {
      const todo = todoBefore(attribute, source, PROVIDER_NOTE);
      if (todo) edits.push(todo);
      continue;
    }
    need(state, A2UI_DOM, "a2uiRenderer");
    const renderer = `renderer: ${rendererCall(options)}`;
    const hasVueCatalog =
      isVue && options.some((entry) => keyOf(entry) === "catalog");
    const vueTodo = hasVueCatalog ? `/* ${TODO} ${VUE_CATALOG_NOTE} */ ` : "";
    const rest =
      others.length === 0
        ? ""
        : `/* ${TODO} ${PROVIDER_OPTIONS_NOTE} */ a2ui={${objectOf(others)}}`;
    if (!existing || !target) {
      const merged = [`${vueTodo}generativeUI={{ ${renderer} }}`, rest];
      edits.push(attribute.replace(merged.filter(Boolean).join(" ")));
      continue;
    }
    edits.push(insertFirst(target, renderer, source));
    if (vueTodo) {
      const start = existing.range().start.index;
      edits.push({ startPos: start, endPos: start, insertedText: vueTodo });
    }
    edits.push(
      rest === ""
        ? deleteAttribute(attribute, source)
        : attribute.replace(rest),
    );
  }
  return edits;
}

/**
 * `provideCopilotKit({ a2ui: { catalog, theme } })` to
 * `provideGenerativeUI({ renderer: a2uiRenderer({ catalog, theme }) })`
 * next to it.
 */
function angularEdits(
  rootNode: Node,
  source: string,
  basics: Set<string>,
  state: State,
): Edit[] {
  const locals = localsOf(
    rootNode,
    ["@copilotkit/angular"],
    ["provideCopilotKit"],
  );
  const generativeUIProviders = localsOf(
    rootNode,
    [ANGULAR_GENERATIVE_UI],
    ["provideGenerativeUI"],
  );
  const edits: Edit[] = [];
  const todo = (node: Node, note: string) => {
    const edit = todoAbove(node, source, [note]);
    if (edit) edits.push(edit);
  };
  for (const local of locals.keys()) {
    const calls = rootNode.findAll({
      rule: {
        kind: "call_expression",
        has: { field: "function", regex: `^${local}$` },
      },
    });
    for (const call of calls) {
      const config = unwrap(argumentNodes(call)[0]);
      if (config?.kind() !== "object") continue;
      const configEntries = config
        .children()
        .filter((child) => child.isNamed() && child.kind() !== "comment");
      const entry = configEntries.find((child) => keyOf(child) === "a2ui");
      if (!entry) continue;
      const value = unwrap(valueOf(entry));
      const entries = value?.kind() === "object" ? entriesOf(value) : null;
      const array = call.parent();
      if (!value || !entries || array?.kind() !== "array") {
        todo(entry, ANGULAR_PROVIDER_NOTE);
        continue;
      }
      const { options, others } = splitA2UIConfig(entries, basics);
      const hasProvider = array
        .children()
        .some((child) => generativeUIProviders.has(calleeOf(child) ?? ""));
      // A second run: `provideGenerativeUI` is there, and `a2ui` keeps the other options.
      if (hasProvider && options.length === 0) {
        if (others.length === 0) edits.push(dropEntry(entry, source));
        else todo(entry, PROVIDER_OPTIONS_NOTE);
        continue;
      }
      if (hasProvider) {
        todo(entry, ANGULAR_PROVIDER_NOTE);
        continue;
      }
      if (others.length === 0) {
        edits.push(dropEntry(entry, source));
      } else {
        todo(entry, PROVIDER_OPTIONS_NOTE);
        edits.push(value.replace(objectOf(others)));
      }
      need(state, ANGULAR_GENERATIVE_UI, "provideGenerativeUI");
      need(state, A2UI_DOM, "a2uiRenderer");
      const end = call.range().end.index;
      const separator = array.text().includes("\n")
        ? `,\n${indentOf(call, source)}`
        : ", ";
      edits.push({
        startPos: end,
        endPos: end,
        insertedText: `${separator}provideGenerativeUI({ renderer: ${rendererCall(options)} })`,
      });
    }
  }
  return edits;
}

/** `new CopilotRuntime({ a2ui: {...} })` to `generativeUI: { a2uiVersion: "0.9", ... }`. */
function runtimeEdits(rootNode: Node, source: string): Edit[] {
  const locals = localsOf(rootNode, RUNTIME_SOURCES, RUNTIME_CLASSES);
  const edits: Edit[] = [];
  for (const local of locals.keys()) {
    const constructions = rootNode.findAll({
      rule: {
        kind: "new_expression",
        has: { field: "constructor", regex: `^${local}$` },
      },
    });
    for (const construction of constructions) {
      const options = unwrap(argumentNodes(construction)[0]);
      if (options?.kind() !== "object") continue;
      const entries = options
        .children()
        .filter((child) => child.isNamed() && child.kind() !== "comment");
      const entry = entries.find((child) => keyOf(child) === "a2ui");
      if (!entry) continue;
      const generativeUI = entries.find(
        (child) => keyOf(child) === "generativeUI",
      );
      const moved = moveRuntimeOption(entry, generativeUI, source);
      if (moved) {
        edits.push(...moved);
        continue;
      }
      const todo = todoAbove(entry, source, [RUNTIME_NOTE]);
      if (todo) edits.push(todo);
    }
  }
  return edits;
}

function moveRuntimeOption(
  entry: Node,
  generativeUI: Node | undefined,
  source: string,
): Edit[] | null {
  const value = unwrap(entry.kind() === "pair" ? entry.field("value") : null);
  const members = value?.kind() === "object" ? entriesOf(value) : null;
  if (!value || !members) return null;
  const enabled = entryNamed(members, "enabled");
  const enabledValue =
    enabled?.kind() === "pair" ? enabled.field("value")?.text() : undefined;
  if (enabled && enabledValue !== "true" && enabledValue !== "false")
    return null;
  if (enabledValue === "false") return [dropEntry(entry, source)];
  const kept = members.filter((member) => member !== enabled);
  const version = 'a2uiVersion: "0.9"';

  if (generativeUI === undefined) {
    return [
      entry.field("key")!.replace("generativeUI"),
      value.replace(withFirst(value, version, kept, enabled, source)),
    ];
  }

  const target = unwrap(
    generativeUI.kind() === "pair" ? generativeUI.field("value") : null,
  );
  if (target?.text() === "true") {
    const merged = withFirst(value, version, kept, enabled, source);
    return [
      target.replace(
        reindent(
          merged,
          indentOf(entry, source),
          indentOf(generativeUI, source),
        ),
      ),
      dropEntry(entry, source),
    ];
  }
  if (target?.kind() !== "object") return null;
  const targetEntries = entriesOf(target);
  if (!targetEntries) return null;
  const taken = new Set(targetEntries.map((child) => keyOf(child)));
  if (
    taken.has("a2uiVersion") ||
    kept.some((member) => taken.has(keyOf(member)))
  )
    return null;
  const first = targetEntries[0];
  if (first === undefined || !target.text().includes("\n")) {
    const texts = [
      version,
      ...[...kept, ...targetEntries].map((m) => m.text()),
    ];
    return [
      target.replace(`{ ${texts.join(", ")} }`),
      dropEntry(entry, source),
    ];
  }
  const indent = indentOf(first, source);
  const texts = [
    version,
    ...kept.map((member) =>
      reindent(member.text(), indentOf(member, source), indent),
    ),
  ];
  const open = target.range().start.index + 1;
  return [
    {
      startPos: open,
      endPos: open,
      insertedText: texts.map((text) => `\n${indent}${text},`).join(""),
    },
    dropEntry(entry, source),
  ];
}

/**
 * The text of `object` with `text` as its first entry, keeping only the
 * entries in `kept` (`dropped`, if any, is deleted).
 */
function withFirst(
  object: Node,
  text: string,
  kept: Node[],
  dropped: Node | undefined,
  source: string,
): string {
  const first = kept[0];
  if (first === undefined || !object.text().includes("\n"))
    return `{ ${[text, ...kept.map((entry) => entry.text())].join(", ")} }`;
  const open = object.range().start.index + 1;
  return applyEdits(object, [
    ...(dropped ? [dropEntry(dropped, source)] : []),
    {
      startPos: open,
      endPos: open,
      insertedText: `\n${indentOf(first, source)}${text},`,
    },
  ]);
}

/**
 * Deletes an object entry with its comma. Unlike `removeEntry`, an entry
 * with code before it on its line keeps the space before it: `{ a, b }`
 * without `a` is `{ b }`.
 */
function dropEntry(entry: Node, source: string): Edit {
  const startChar = charIndex(source, entry.range().start.index);
  const endChar = charIndex(source, entry.range().end.index);
  const lineStart = source.lastIndexOf("\n", startChar - 1) + 1;
  const inline = source.slice(lineStart, startChar).trim() !== "";
  const after = /^\s*,[ \t]*/.exec(source.slice(endChar));
  if (inline && after && !after[0].includes("\n")) {
    return {
      startPos: entry.range().start.index,
      endPos: byteIndex(source, endChar + after[0].length),
      insertedText: "",
    };
  }
  return removeEntry(entry, source);
}
