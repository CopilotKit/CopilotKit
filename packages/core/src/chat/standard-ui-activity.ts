// The activity of a Standard UI surface, and the renderer rule that the
// frameworks use for it. The runtime sends one `standard-ui` activity per
// surface. The surface itself lives in the generative UI surface manager, so
// the renderer only reads the surface id from the content.
//
// This file must not import `@standard_ui/*` or
// `@copilotkit/shared/generative-ui`: it stays usable from any entry.
import { z } from "zod";

/** The `activityType` of a Standard UI surface activity. */
export const STANDARD_UI_ACTIVITY_TYPE = "standard-ui";

/**
 * The part of a Standard UI activity content that a chat renderer reads:
 * the surface id, and the status when the content has one. Other keys stay
 * in the result.
 */
export const StandardUIActivityContentSchema = z
  .object({
    surfaceId: z.string(),
    status: z.string().optional(),
  })
  .passthrough();

/** The content that {@link StandardUIActivityContentSchema} gives. */
export type StandardUIActivityContent = z.infer<
  typeof StandardUIActivityContentSchema
>;

/**
 * The framework-free part of the activity renderer for Standard UI
 * surfaces: the activity type and the content schema. A framework adds its
 * `render`, which draws the surface of `(threadId, content.surfaceId)` from
 * the surface manager.
 *
 * @example
 * ```ts
 * const renderer = {
 *   ...ɵstandardUIActivityRenderer,
 *   render: StandardUIActivity,
 * };
 * ```
 */
export const ɵstandardUIActivityRenderer = {
  activityType: STANDARD_UI_ACTIVITY_TYPE,
  content: StandardUIActivityContentSchema,
};

/**
 * The `activityType` of the activity of a plain A2UI agent: its content holds
 * A2UI operations in `a2ui_operations` (or `operations`).
 */
export const A2UI_SURFACE_ACTIVITY_TYPE = "a2ui-surface";

/**
 * The framework-free part of the built-in renderer of `a2ui-surface`
 * activities. The renderer draws nothing.
 *
 * `StandardUIMiddleware` keeps the `a2ui-surface` activity of a plain A2UI
 * agent, and adds a `standard-ui` activity that draws the same surface. The
 * runtime's A2UI bridge replaces it with a `generative-ui-surface` activity.
 * So with generative UI on, the chat never draws the A2UI operations
 * themselves, and a wildcard (`"*"`) activity renderer must not show them
 * either. The message stays in the agent's messages: the agent reads its
 * earlier UI from them.
 *
 * It is a built-in renderer, so an app renderer for `a2ui-surface` wins.
 *
 * @example
 * ```ts
 * const renderer = { ...ɵa2uiSurfaceActivityRenderer, render: () => null };
 * ```
 */
export const ɵa2uiSurfaceActivityRenderer = {
  activityType: A2UI_SURFACE_ACTIVITY_TYPE,
  content: z.unknown(),
};
