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
