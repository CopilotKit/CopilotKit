/** Test fixtures for D5/D6 evidence. Not used by production code. */
import { FRONTEND_TOOLS_CANONICAL, evidenceRevision } from "./evidence.js";
import type { EvidenceBinding } from "./evidence.js";

export const TEST_DIGEST = `sha256:${"a".repeat(64)}`;
export const TEST_RUN_ID = "run-1";

/** The proof one clean `frontend-tools` run through the preview records. */
export function frontendToolsProof(
  key: string,
  observedAt: string,
  binding: Partial<EvidenceBinding> = {},
) {
  const observedMs = Date.parse(observedAt);
  const { actions, id, assertionId, requiredActionIds } =
    FRONTEND_TOOLS_CANONICAL;
  const at = (secondsBefore: number): string =>
    new Date(observedMs - secondsBefore * 1000).toISOString();
  return {
    surface: "preview" as const,
    disposition: "completed" as const,
    canonicalId: id as string,
    assertionId: assertionId as string,
    attempts: 1,
    requiredActionIds: [...requiredActionIds] as string[],
    attemptedActionIds: [...requiredActionIds] as string[],
    successfulActionIds: [...requiredActionIds] as string[],
    actions: actions.map((action, index) => ({
      actionId: action.id as string,
      label: action.label as string,
      prompt: action.prompt as string,
      dispatch: true,
      terminal: true,
      result: true,
      startedAt: at(30 - index * 10),
      completedAt: at(22 - index * 10),
      runId: `agent-run-${index}`,
      threadId: "thread-1",
      emittedMessageId: `message-${index}`,
      terminalMessageId: `message-${index}`,
    })),
    binding: {
      key,
      observedAt,
      runId: TEST_RUN_ID,
      deployedDigest: TEST_DIGEST,
      frontend: "react",
      revision: evidenceRevision(FRONTEND_TOOLS_CANONICAL),
      ...binding,
    },
  };
}
