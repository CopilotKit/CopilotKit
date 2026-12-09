/**
 * Plan status shown when the Runtime answers 404 for the Learning snapshot.
 * No current plan includes the `learning` entitlement, so that answer does not
 * change on retry.
 */
export const LEARNING_NOT_OFFERED_STATUS =
  "Automatic Learning is not offered on current CopilotKit Intelligence plans.";

/** Published Skills stay delivered after Learning stops being offered. */
export const LEARNING_PUBLISHED_SKILLS_NOTE =
  "Skills you already published keep reaching your agent.";

/** What running the copied `add-learning` setup prompt does today. */
export const LEARNING_SETUP_PROMPT_RESULT =
  "The setup prompt reports that Automatic Learning is not offered right now. Nothing in your project changes.";
