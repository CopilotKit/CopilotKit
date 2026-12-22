import {
  buildGenerativeUIMarkdownGuidelines,
  generativeUIGuideFeatures,
  COPILOTKIT_UI_ENVELOPE_FORMAT,
  GENERATIVE_UI_CHAT_TARGET,
  GENERATIVE_UI_FUNCTIONS,
  applyDescriptionOverrides,
  defaultGenerativeUIPromptSpec,
} from "@copilotkit/shared";
import type {
  A2UIActionMessage,
  CopilotKitUIEnvelope,
  GenerativeUIFunctionManifest,
  GenerativeUIManifest,
  GenerativeUISurfaceSummary,
  GenerativeUITarget,
} from "@copilotkit/shared";
import type { GenerativeUI } from "@copilotkit/shared/generative-ui";
import {
  generativeUIFromRenderer,
  ɵacceptedCatalogIds,
  ɵrendererCatalogFunctions,
} from "./renderer";
import type { GenerativeUIRenderer } from "./renderer";
import type { GenerativeUIEngine } from "./runtime";

/**
 * The built-in functions (the A2UI basic catalog plus calc and series) as
 * manifest entries. Their args are described by the short signature, not
 * by a full JSON Schema: the renderer checks them when they run. An app
 * function of the same name replaces the entry.
 */
export function builtInFunctionManifests(): Record<
  string,
  GenerativeUIFunctionManifest
> {
  return Object.fromEntries(
    Object.entries(GENERATIVE_UI_FUNCTIONS).map(([name, fn]) => [
      name,
      {
        description: fn.description,
        parameters: { type: "object", description: fn.parameters },
        returnType: fn.returnType,
        allowedCallers: fn.allowedCallers,
        ...(fn.requiresUserActivation ? { requiresUserActivation: true } : {}),
      },
    ]),
  );
}

/** What `buildCatalogManifest` adds to the catalog. */
export interface CatalogManifestOptions {
  /** The app functions with a mounted handler. A built-in of the same name is left out. */
  functions?: Record<string, GenerativeUIFunctionManifest>;
  /** The inline targets, after the chat target. */
  targets?: GenerativeUITarget[];
  /** The surfaces of the thread. */
  surfaces?: Record<string, GenerativeUISurfaceSummary>;
}

/**
 * The manifest of a catalog, with no React runtime: the components of `ui`,
 * the built-in functions (minus the names the app declares) and
 * `options.functions`, the chat target and `options.targets`, and
 * `options.surfaces`. `buildGenerativeUIManifest` builds the per-run
 * manifest with it; tools that run outside React use it directly.
 *
 * @example
 * ```ts
 * const manifest = buildCatalogManifest(standardUI);
 * manifest.targets; // [{ id: "chat", kind: "chat" }]
 * ```
 */
export function buildCatalogManifest(
  ui: Pick<GenerativeUI, "id" | "manifestComponents" | "functions">,
  options: CatalogManifestOptions = {},
): GenerativeUIManifest {
  return {
    catalogId: ui.id,
    catalogIds: ɵacceptedCatalogIds(ui),
    // The description overrides of the default prompt spec (none today), so
    // the client sends the descriptions that evaluations measure.
    components: applyDescriptionOverrides(
      { components: ui.manifestComponents },
      defaultGenerativeUIPromptSpec().descriptions,
    ).manifest.components,
    // A name the app declares is the app's, also while its handler is not
    // mounted: the dispatcher never runs the built-in in its place.
    functions: {
      ...Object.fromEntries(
        Object.entries(builtInFunctionManifests()).filter(
          ([name]) => !ui.functions.has(name),
        ),
      ),
      ...options.functions,
    },
    targets: [
      { id: GENERATIVE_UI_CHAT_TARGET, kind: "chat" },
      ...(options.targets ?? []),
    ],
    surfaces: options.surfaces ?? {},
  };
}

/**
 * Builds the per-run manifest. Never contains handlers or renderers.
 *
 * - `functions`: the built-in functions, then the declared functions with
 *   exactly one mounted handler.
 * - `targets`: the chat first, then each mounted `<GenerativeUISurface>`,
 *   with its `description` and its `components` when it has them.
 *
 * With a `renderer`, the catalog is the renderer's A2UI catalog: its id
 * (the A2UI basic catalog ids are accepted too), its components and its
 * functions.
 *
 * @param runtime - The generative UI runtime of the provider.
 * @param threadId - The thread of the run. Its surfaces go in `surfaces`.
 * @param renderer - The `generativeUI.renderer`, if any.
 */
export function buildGenerativeUIManifest(
  runtime: Pick<GenerativeUIEngine, "ui" | "manager" | "dispatcher">,
  threadId: string | undefined,
  renderer?: GenerativeUIRenderer,
) {
  const { ui, manager, dispatcher } = runtime;
  const inlineTargets = manager
    .getMountedTargets()
    .filter((target) => target.id !== GENERATIVE_UI_CHAT_TARGET)
    .map(({ id, ...rest }) => ({ id, kind: "inline" as const, ...rest }));
  const options = {
    targets: inlineTargets,
    surfaces: threadId ? manager.describeSurfaces(threadId) : {},
  };
  if (!renderer) {
    return buildCatalogManifest(ui, {
      ...options,
      functions: dispatcher.listExposed(),
    });
  }
  return {
    ...buildCatalogManifest(generativeUIFromRenderer(renderer), options),
    functions: ɵrendererCatalogFunctions(renderer),
  };
}

/** How to build the envelope of one run. */
export interface GenerativeUIEnvelopeOptions {
  transport: CopilotKitUIEnvelope["metadata"]["extensions"]["copilotkit_transport"];
  /**
   * Send the component schemas (`components` of the inline catalog). With
   * `false`, the envelope keeps the catalog id, the functions, the targets
   * and the surfaces. On the tool transport, the runtime then needs a format
   * that has its own catalog.
   */
  includeCatalog: boolean;
  /** True when the client also sends the guide as context entries. */
  contextSent: boolean;
  /**
   * The markdown guideline. Left out, the markdown transport builds it from
   * the manifest, with only the rule groups that the manifest uses. The
   * tool transport sends none.
   */
  instructions?: string;
  /** The user action that starts this run, when one does. */
  action?: A2UIActionMessage;
  /**
   * The `generativeUI.renderer`, if any. The envelope then sends its A2UI
   * catalog and `copilotkit_renderer: "a2ui"`.
   */
  renderer?: GenerativeUIRenderer;
}

/** The transport options of a framework's generative UI config. */
export interface GenerativeUITransportConfig {
  transport?: "tool" | "markdown";
  /** Markdown only. Default `true`. */
  sendContext?: boolean;
  /** Both transports. Default `true`. */
  includeCatalog?: boolean;
  /** Draws the surfaces with plain A2UI. See `GenerativeUIRenderer`. */
  renderer?: GenerativeUIRenderer;
}

/** What the envelope of a run says, from the provider config. */
export function envelopeOptionsFor(
  config: GenerativeUITransportConfig,
): GenerativeUIEnvelopeOptions {
  const { renderer } = config;
  const withRenderer = renderer ? { renderer } : {};
  if (config.transport === "markdown") {
    return {
      transport: "markdown",
      includeCatalog: config.includeCatalog !== false,
      contextSent: config.sendContext !== false,
      ...withRenderer,
    };
  }
  return {
    transport: "tool",
    includeCatalog: config.includeCatalog !== false,
    contextSent: false,
    ...withRenderer,
  };
}

/**
 * Builds the envelope that a run sends as `forwardedProps.copilotkit.ui`,
 * from the per-run manifest. It has the A2UI v1.0 renderer capabilities
 * shape: one inline catalog with the id of the UI, and the CopilotKit data
 * in `metadata.extensions`.
 *
 * The inline catalog has no `components` when `includeCatalog` is false, on
 * either transport. The catalog id, the functions, the targets and the
 * surfaces stay. It has `instructions` for the markdown transport, or when
 * given.
 *
 * With `options.renderer`, the inline catalog is the renderer's A2UI
 * catalog, and `metadata.extensions.copilotkit_renderer` is `"a2ui"`. The
 * markdown transport then sends no built guideline: the runtime gives the
 * model the A2UI guide.
 *
 * @param runtime - The generative UI runtime of the provider.
 * @param threadId - The thread of the run. Its surfaces go in `copilotkit_surfaces`.
 * @param options - The transport and what to send.
 *
 * @example
 * ```ts
 * const envelope = buildGenerativeUIEnvelope(runtime, agent.threadId, {
 *   transport: "tool",
 *   includeCatalog: true,
 *   contextSent: false,
 * });
 * envelope["1.0"].supportedCatalogIds; // [runtime.ui.id]
 * ```
 */
export function buildGenerativeUIEnvelope(
  runtime: Pick<GenerativeUIEngine, "ui" | "manager" | "dispatcher">,
  threadId: string | undefined,
  options: GenerativeUIEnvelopeOptions,
) {
  const { transport, includeCatalog, contextSent, action, renderer } = options;
  const manifest = buildGenerativeUIManifest(runtime, threadId, renderer);
  // The markdown guideline has only the rule groups that this manifest uses.
  // It describes Standard UI, so a renderer run gets the runtime's A2UI guide.
  const buildsGuideline = transport === "markdown" && !renderer;
  const instructions =
    options.instructions ??
    (buildsGuideline
      ? buildGenerativeUIMarkdownGuidelines(generativeUIGuideFeatures(manifest))
      : undefined);
  const envelope: CopilotKitUIEnvelope = {
    "1.0": {
      supportedCatalogIds: manifest.catalogIds ?? [manifest.catalogId],
      inlineCatalogs: [
        {
          catalogId: manifest.catalogId,
          protocolVersion: "1.0",
          ...(includeCatalog ? { components: manifest.components } : {}),
          functions: manifest.functions,
          ...(instructions === undefined ? {} : { instructions }),
        },
      ],
    },
    metadata: {
      extensions: {
        copilotkit_format: COPILOTKIT_UI_ENVELOPE_FORMAT,
        copilotkit_transport: transport,
        copilotkit_targets: manifest.targets,
        copilotkit_surfaces: manifest.surfaces,
        copilotkit_contextSent: contextSent,
        ...(action === undefined ? {} : { copilotkit_action: action }),
        ...(renderer ? { copilotkit_renderer: "a2ui" } : {}),
      },
    },
  };
  return envelope;
}
