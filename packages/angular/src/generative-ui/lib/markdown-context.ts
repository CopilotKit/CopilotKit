import type { CopilotKitCore } from "@copilotkit/core";
import {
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
import type { GenerativeUIFormat } from "@copilotkit/shared/generative-ui";

/**
 * Registers the context entries of the markdown transport: the fence
 * guideline and the compact component schema. Both go only to `agentIds`.
 * With a format that is not A2UI 1.0, the guideline is the prompt of the
 * format, which has the components in its own terms, so the compact schema
 * is not sent.
 *
 * The entries are built again at each run start and when a
 * `<copilot-generative-ui-surface>` registers, unregisters, or changes its
 * description or its components, so its targets, functions, and surfaces
 * stay current. The surfaces are those of the running thread.
 *
 * @returns Removes the entries and the subscriptions.
 */
export function registerGenerativeUIMarkdownContext(
  core: CopilotKitCore,
  runtime: Pick<GenerativeUIEngine, "ui" | "manager" | "dispatcher">,
  options: { agentIds: string[] | undefined; format: GenerativeUIFormat },
): () => void {
  const { agentIds, format } = options;
  const isA2UI = format.id === A2UI_FORMAT_ID;
  const scope = agentIds ? { agentIds } : {};
  // The A2UI guideline has only the rule groups that the manifest uses, and
  // the prompt of another format has the components. The mounted functions
  // can change, so the guideline is built again with the schema.
  let guidelineId: string | undefined;
  let guidelineValue: string | undefined;
  let schemaId: string | undefined;
  let schemaValue: string | undefined;
  const refreshSchema = (threadId: string | undefined) => {
    const manifest = buildGenerativeUIManifest(runtime, threadId);
    const guideline = isA2UI
      ? buildGenerativeUIMarkdownGuidelines(generativeUIGuideFeatures(manifest))
      : format.prompt(manifest, "markdown");
    if (guideline !== guidelineValue) {
      if (guidelineId !== undefined) core.removeContext(guidelineId);
      guidelineValue = guideline;
      guidelineId = core.addContext({
        description: markdownGuideDescriptionOf(format),
        value: guideline,
        ...scope,
      });
    }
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
  refreshSchema(runtime.manager.getActiveThread());

  // The manager notifies on every operation. Build the schema again only
  // when the mounted targets, their descriptions, or their component lists
  // change.
  let targetsKey = JSON.stringify(runtime.manager.getMountedTargets());
  const unsubscribeManager = runtime.manager.subscribe(() => {
    const nextKey = JSON.stringify(runtime.manager.getMountedTargets());
    if (nextKey === targetsKey) return;
    targetsKey = nextKey;
    refreshSchema(runtime.manager.getActiveThread());
  });
  // Function handlers can mount at any time. Core reads the context after
  // this callback, so the run gets the current functions and the surfaces
  // of its thread.
  const subscription = core.subscribe({
    onAgentRunStarted: ({ agent }) => refreshSchema(agent.threadId),
  });

  return () => {
    subscription.unsubscribe();
    unsubscribeManager();
    if (guidelineId !== undefined) core.removeContext(guidelineId);
    if (schemaId !== undefined) core.removeContext(schemaId);
  };
}
