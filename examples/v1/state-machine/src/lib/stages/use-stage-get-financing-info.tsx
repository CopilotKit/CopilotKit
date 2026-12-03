import { FinancingForm } from "@/components/generative-ui/financing-form";
import { useGlobalState } from "@/lib/stages";
import { handoffs } from "@/lib/stages/handoffs";
import type { FinancingInfo } from "@/lib/types";
import { useHumanInTheLoop } from "@copilotkit/react-core/v2";
import { useRef } from "react";
import { z } from "zod";

/**
  useStateGetFinancingInfo is a hook that will add this stage to the state machine. It is responsible for:
  - Getting the financing information of the user.
  - Storing the financing information in the global state.
  - Moving to the next stage, confirmOrder.
*/
export function useStageGetFinancingInfo() {
  const { setFinancingInfo, stage, setStage } = useGlobalState();
  // What each form sent, by tool call, so a remounted card keeps its values.
  const submissions = useRef(new Map<string, FinancingInfo>());

  // Render the FinancingForm component and wait for the user's response.
  useHumanInTheLoop(
    {
      name: "getFinancingInformation",
      description: "Get the financing information of the user",
      available: stage === "getFinancingInfo",
      parameters: z.object({}),
      render: ({ status, respond, toolCallId }) => {
        return (
          <FinancingForm
            status={status}
            submitted={submissions.current.get(toolCallId)}
            onSubmit={async (creditScore, loanTerm) => {
              if (!respond) return;

              // Store the financing information in the global state.
              submissions.current.set(toolCallId, { creditScore, loanTerm });
              setFinancingInfo({ creditScore, loanTerm });

              // Move to the next stage, confirmOrder.
              setStage("confirmOrder");

              // Let the agent know that the user has submitted their financing information.
              await respond(handoffs.financingInfoSubmitted);
            }}
          />
        );
      },
    },
    [stage],
  );
}
