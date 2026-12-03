import { PaymentCards } from "@/components/generative-ui/payment-cards";
import type { CardInfo } from "@/lib/types";
import { useGlobalState } from "@/lib/stages";
import { handoffs } from "@/lib/stages/handoffs";
import { useHumanInTheLoop } from "@copilotkit/react-core/v2";
import { useRef } from "react";
import { z } from "zod";

/**
  useStateGetPaymentInfo is a hook that will add this stage to the state machine. It is responsible for:
  - Getting the payment information of the user.
  - Storing the payment information in the global state.
  - Moving to the next stage, confirmOrder.
*/
export function useStageGetPaymentInfo() {
  const { setCardInfo, stage, setStage } = useGlobalState();
  // The card chosen for each tool call, so a remounted list keeps the choice.
  const choices = useRef(new Map<string, string>());

  // Render the PaymentCards component and wait for the user's response.
  useHumanInTheLoop(
    {
      name: "getPaymentInformation",
      description: "Get the payment information of the user",
      available: stage === "getPaymentInfo",
      parameters: z.object({}),
      render: ({ status, respond, toolCallId }) => {
        return (
          <PaymentCards
            status={status}
            selected={choices.current.get(toolCallId)}
            onSubmit={async (cardInfo: CardInfo) => {
              if (!respond) return;

              // Store the payment information in the global state.
              choices.current.set(toolCallId, cardInfo.name);
              setCardInfo(cardInfo);

              // Move to the next stage, confirmOrder.
              setStage("confirmOrder");

              // Let the agent know that the user has submitted their payment information.
              await respond(handoffs.paymentInfoSubmitted);
            }}
          />
        );
      },
    },
    [stage],
  );
}
