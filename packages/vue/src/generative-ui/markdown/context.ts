import { computed, toValue, watch } from "vue";
import type { MaybeRefOrGetter } from "vue";
import {
  buildCompactGenerativeUISchema,
  buildGenerativeUIMarkdownGuidelines,
  generativeUIGuideFeatures,
  GENERATIVE_UI_MARKDOWN_SCHEMA_CONTEXT_DESCRIPTION,
  defaultGenerativeUIPromptSpec,
  renderGenerativeUISchema,
} from "@copilotkit/shared";
import {
  buildGenerativeUIManifest,
  markdownGuideDescriptionOf,
} from "@copilotkit/core/generative-ui";
import type { GenerativeUIEngine } from "@copilotkit/core/generative-ui";
import { A2UI_FORMAT_ID } from "@copilotkit/shared/generative-ui";
import type {
  GenerativeUIFormat,
  GenerativeUIManifest,
} from "@copilotkit/shared/generative-ui";
import type { CopilotKitCoreVue } from "../../lib/vue-core";

/** The compact schema lives in shared, so tools outside Vue build the same text. */
export { buildCompactGenerativeUISchema };

/** What the markdown context of the generative UI needs. */
export interface GenerativeUIMarkdownContextOptions {
  /** Register the entries. False for the tool transport or `sendContext: false`. */
  enabled: MaybeRefOrGetter<boolean>;
  /** The agents that get the entries. All agents when left out. */
  agentIds: MaybeRefOrGetter<string[] | undefined>;
  /**
   * Experimental. The format of the fences. Left out or `undefined`: A2UI
   * 1.0, the default. Another format sends its own guide as the only entry.
   */
  format?: MaybeRefOrGetter<GenerativeUIFormat | undefined>;
}

/**
 * Registers the context entries of the markdown transport. They go only to
 * `agentIds`.
 *
 * - A2UI 1.0 (the default format): two entries, the compact component
 *   schema and the fence guideline.
 * - Another format: one entry, the guide of `format.prompt(manifest,
 *   "markdown")`. The guide has the components of the manifest in the terms
 *   of the format, so no A2UI schema is sent.
 *
 * The schema is built again at each run start and when a
 * `<GenerativeUISurface>` mounts, unmounts, or changes its description or
 * its components, so its targets, functions, and surfaces stay current. The
 * surfaces are those of the running thread. The entries are removed when
 * `enabled` turns false, and when the effect scope is disposed.
 *
 * @param copilotkit - The CopilotKit core of the provider.
 * @param runtime - The generative UI runtime parts, or null without one.
 * @param options - `enabled`, `agentIds` and `format`. Each can be a ref
 *   or a getter.
 *
 * @example
 * ```ts
 * useGenerativeUIMarkdownContext(copilotkit, core, {
 *   enabled: () => config()?.transport === "markdown" && config()?.sendContext !== false,
 *   agentIds: () => config()?.agentIds,
 *   format: () => jsonRender(),
 * });
 * ```
 */
export function useGenerativeUIMarkdownContext(
  copilotkit: MaybeRefOrGetter<CopilotKitCoreVue>,
  runtime: MaybeRefOrGetter<Pick<
    GenerativeUIEngine,
    "ui" | "manager" | "dispatcher"
  > | null>,
  options: GenerativeUIMarkdownContextOptions,
) {
  // A new array with the same ids must not register the entries again.
  const agentIdsKey = computed(() => {
    const agentIds = toValue(options.agentIds);
    return agentIds === undefined ? "" : JSON.stringify(agentIds);
  });
  // The id, not the object: an inline `format: jsonRender()` in a template
  // is a new object on each render of the parent.
  const formatId = computed(
    () => toValue(options.format)?.id ?? A2UI_FORMAT_ID,
  );

  watch(
    [
      () => toValue(copilotkit),
      () => toValue(runtime),
      () => toValue(options.enabled),
      agentIdsKey,
      formatId,
    ],
    ([core, parts, enabled, idsKey, id], _previous, onCleanup) => {
      if (!parts || !enabled) return;
      const scopedAgentIds: string[] | undefined = idsKey
        ? JSON.parse(idsKey)
        : undefined;
      const scope = scopedAgentIds ? { agentIds: scopedAgentIds } : {};
      // The guideline has only the rule groups that the manifest uses, and
      // the mounted functions can change, so it is built again with the
      // schema.
      let guidelineId: string | undefined;
      let guidelineValue: string | undefined;
      let schemaId: string | undefined;
      let schemaValue: string | undefined;
      const isA2UI = id === A2UI_FORMAT_ID;
      /** The guide of the format. The A2UI guide is the fence guideline. */
      const guideOf = (manifest: GenerativeUIManifest) => {
        const format = toValue(options.format);
        if (isA2UI || !format) {
          return buildGenerativeUIMarkdownGuidelines(
            generativeUIGuideFeatures(manifest),
          );
        }
        return format.prompt(manifest, "markdown");
      };
      const refreshSchema = (threadId: string | undefined) => {
        const manifest = buildGenerativeUIManifest(parts, threadId);
        const guideline = guideOf(manifest);
        if (guideline !== guidelineValue) {
          if (guidelineId !== undefined) core.removeContext(guidelineId);
          guidelineValue = guideline;
          guidelineId = core.addContext({
            description: markdownGuideDescriptionOf(
              isA2UI ? undefined : toValue(options.format),
            ),
            value: guideline,
            ...scope,
          });
        }
        // Another format writes the components into its own guide.
        if (!isA2UI) return;
        const value = renderGenerativeUISchema(
          manifest,
          defaultGenerativeUIPromptSpec().schema.markdown,
        );
        if (value === schemaValue) return;
        if (schemaId !== undefined) core.removeContext(schemaId);
        schemaValue = value;
        schemaId = core.addContext({
          description: GENERATIVE_UI_MARKDOWN_SCHEMA_CONTEXT_DESCRIPTION,
          value,
          ...scope,
        });
      };
      refreshSchema(parts.manager.getActiveThread());

      // The manager notifies on every operation. Build the schema again only
      // when the mounted targets, their descriptions, or their component
      // lists change.
      let targetsKey = JSON.stringify(parts.manager.getMountedTargets());
      const unsubscribeManager = parts.manager.subscribe(() => {
        const nextKey = JSON.stringify(parts.manager.getMountedTargets());
        if (nextKey === targetsKey) return;
        targetsKey = nextKey;
        refreshSchema(parts.manager.getActiveThread());
      });
      // Function handlers can mount at any time. Core reads the context after
      // this callback, so the run gets the current functions and the surfaces
      // of its thread.
      const subscription = core.subscribe({
        onAgentRunStarted: ({ agent }) => refreshSchema(agent.threadId),
      });

      onCleanup(() => {
        subscription.unsubscribe();
        unsubscribeManager();
        if (guidelineId !== undefined) core.removeContext(guidelineId);
        if (schemaId !== undefined) core.removeContext(schemaId);
      });
    },
    { immediate: true },
  );
}
