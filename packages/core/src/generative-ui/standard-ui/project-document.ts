import { GENERATIVE_UI_EXTENSION_KEY } from "@copilotkit/shared";
import type { A2UIComponentNode } from "@copilotkit/shared";
import { hasOwnKey, isRecord } from "@copilotkit/shared/generative-ui";
import type { GenerativeUI } from "@copilotkit/shared/generative-ui";
import type { CoreDocument } from "@standard_ui/client";

type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
  return isRecord(value) ? value : {};
}

/** A single action can run only when it preserves the whole step. */
function actionStep(steps: unknown): Fields | undefined {
  if (!Array.isArray(steps) || steps.length !== 1) return;
  const step: unknown = steps[0];
  if (
    !isRecord(step) ||
    step.confirm !== undefined ||
    step.onSuccess !== undefined ||
    step.onError !== undefined ||
    step.preventDefault === true
  )
    return;
  switch (step.do) {
    case "set":
      return {
        do: "call",
        function: "setData",
        args: { path: step.path, value: step.value },
      };
    case "call":
      return step.into === undefined ? step : undefined;
    case "open":
      return step.target === undefined ? step : undefined;
    case "emit":
      return step.delivery === undefined || step.delivery === "message"
        ? step
        : undefined;
    default:
      return;
  }
}

// Watch bindings live inside metadata, so the adapter reads them as values.
// Keep $call and $bind here for the adapter to translate with the catalog.
function watchBinding(step: Fields) {
  if (step.do === "emit") {
    return {
      event: {
        name: step.name,
        ...(step.params === undefined ? {} : { context: step.params }),
        ...(step.userMessage === undefined
          ? {}
          : { userMessage: step.userMessage }),
      },
    };
  }
  if (step.do === "open") {
    return { functionCall: { $call: "openUrl", args: { url: step.url } } };
  }
  return {
    functionCall: {
      $call: step.function,
      args: step.args,
      catalog: step.catalog,
    },
  };
}

function actions(value: Fields, path: string, errors: string[], watch = false) {
  return Object.fromEntries(
    Object.entries(value).flatMap(([name, steps]) => {
      const step = actionStep(steps);
      if (!step) {
        errors.push(
          `UNSUPPORTED_FEATURE: ${path}.${name} cannot run as a single A2UI action.`,
        );
        return [];
      }
      return [[name, watch ? watchBinding(step) : [step]]];
    }),
  );
}

/** Project only features that need CopilotKit's A2UI extensions. The
 * Standard UI client retains the original document and its patch paths. */
export function projectDocument(
  document: CoreDocument | undefined,
  ui: GenerativeUI,
): { document: Fields | undefined; errors: string[]; projected: boolean } {
  const errors: string[] = [];
  const components = fields(document?.components);
  let projected: Fields | undefined;
  let root = document?.root;
  if (
    Array.isArray(root) &&
    root.length > 1 &&
    ui.manifestComponents.Column?.slots?.children === "multiple"
  ) {
    let id = "fragment";
    while (hasOwnKey(components, id)) id += "_";
    projected = { [id]: { type: "Column", children: root }, ...components };
    root = id;
  }
  for (const [id, node] of Object.entries(components)) {
    if (!isRecord(node)) continue;
    const { visible, watch, handlers, ...rest } = node;
    if (visible === undefined && watch === undefined && handlers === undefined)
      continue;
    const path = `components.${id}`;
    if (isRecord(handlers))
      rest.handlers = actions(handlers, path + ".handlers", errors);
    if (visible !== undefined || isRecord(watch)) {
      const props = fields(node.props);
      const metadata = fields(props.metadata);
      const extensions = fields(metadata.extensions);
      const features = { ...fields(extensions[GENERATIVE_UI_EXTENSION_KEY]) };
      if (visible !== undefined) features.visible = visible;
      if (isRecord(watch))
        features.watch = actions(watch, path + ".watch", errors, true);
      rest.props = {
        ...props,
        metadata: {
          ...metadata,
          extensions: {
            ...extensions,
            [GENERATIVE_UI_EXTENSION_KEY]: features,
          },
        },
      };
    }
    projected ??= { ...components };
    projected[id] = rest;
  }
  return {
    document: projected
      ? { ...document, root, components: projected }
      : document,
    errors,
    projected: !!projected,
  };
}

/** The adapter prefixes envelope keys with @. The manager reads bare keys. */
export function managerComponent(node: A2UIComponentNode): A2UIComponentNode {
  const {
    "@accessibility": accessibility,
    "@catalogId": catalogId,
    "@checks": checks,
    "@metadata": metadata,
    ...component
  } = node;
  if (accessibility !== undefined) component.accessibility = accessibility;
  if (catalogId !== undefined) component.catalogId = catalogId;
  if (checks !== undefined) component.checks = checks;
  if (isRecord(metadata)) {
    const local = fields(component.metadata);
    const extensions = fields(metadata.extensions);
    const extra = fields(local.extensions);
    component.metadata = {
      ...metadata,
      ...local,
      extensions: {
        ...extensions,
        ...extra,
        [GENERATIVE_UI_EXTENSION_KEY]: {
          ...fields(extensions[GENERATIVE_UI_EXTENSION_KEY]),
          ...fields(extra[GENERATIVE_UI_EXTENSION_KEY]),
        },
      },
    };
  }
  return component;
}
