import { ToolCallStatus } from "@copilotkit/react-core/v2";
import { useAgentIsRunning } from "@/components/tool-outcome";

/**
 * The status a review card shows.
 *
 * A call whose arguments were still streaming when the run ended (the person
 * pressed Stop, say) never reaches the person, and nothing will finish it, so
 * its card is over: Complete with no result, which the card shows as "Not
 * completed" with no buttons. A call that is Executing while the agent is idle
 * is different: the run ends on a review call by design, and the card waits
 * for an answer.
 */
export function useReviewStatus(status: ToolCallStatus): ToolCallStatus {
  const agentRunning = useAgentIsRunning("travel");
  return status === ToolCallStatus.InProgress && !agentRunning
    ? ToolCallStatus.Complete
    : status;
}
